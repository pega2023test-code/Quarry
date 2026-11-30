"""The queue consumer. Two queues (same BullMQ protocol as the Node API enqueues with):

  quarry-understand   understand -> profile -> clarify -> plan          (job status: understanding / planning)
  quarry-run          discover -> fetch -> extract -> verify -> deliver (job status: queued)

The payload is {"job_id": ...} and nothing else. Everything else (org, project, settings, what to do) is read from the database,
so a forged or stale payload can only ever name a job, never widen what the engine does.
"""

from __future__ import annotations

import logging
from collections.abc import Awaitable, Callable
from typing import Any

import httpx
from bullmq import Queue, Worker

from quarry_engine.config import Config
from quarry_engine.costs import CostRecorder
from quarry_engine.credentials import CredentialClient
from quarry_engine.db import DbError, JobDb, NotYourJob, Rest
from quarry_engine.events import EventWriter
from quarry_engine.guard.ratelimit import Slots
from quarry_engine.jobctl import GENERIC_FAILURE, JobContext, finalize_job
from quarry_engine.settings import resolve_settings

log = logging.getLogger("quarry.worker")

UNDERSTAND_QUEUE = "quarry-understand"
RUN_QUEUE = "quarry-run"

Handler = Callable[[JobContext], Awaitable[None]]

# Which job statuses each queue may act on. A job in any other state is ignored (a duplicate or stale delivery).
ACTIONABLE: dict[str, frozenset[str]] = {
    UNDERSTAND_QUEUE: frozenset({"understanding", "planning"}),
    RUN_QUEUE: frozenset({"queued"}),
}
REQUEUE_DELAY_MS = 15_000


async def _not_built(ctx: JobContext) -> None:  # pragma: no cover - replaced by the real handlers
    raise NotImplementedError


class Engine:
    def __init__(
        self, cfg: Config, rest: Rest, redis: Any, handlers: dict[str, Handler] | None = None, http: httpx.AsyncClient | None = None
    ) -> None:
        self.cfg = cfg
        self.rest = rest
        self.redis = redis
        self.handlers: dict[str, Handler] = {UNDERSTAND_QUEUE: _not_built, RUN_QUEUE: _not_built, **(handlers or {})}
        self.slots = Slots(redis)
        self._http = http
        self._queues: dict[str, Queue] = {}
        self._workers: list[Worker] = []
        self.ready = False

    # ---- one delivery ----
    async def process(self, queue_name: str, payload: Any) -> dict[str, Any]:
        job_id = payload.get("job_id") if isinstance(payload, dict) else None
        try:
            db, row = await JobDb.load(self.rest, job_id if isinstance(job_id, str) else "")
        except NotYourJob:
            log.warning("ignoring a delivery for an unknown job")
            return {"ignored": "unknown job"}
        if row["status"] not in ACTIONABLE[queue_name]:
            return {"ignored": f"job is {row['status']}"}

        settings = resolve_settings(await db.settings_levels())
        org_key = f"org:{db.scope.org_id}"
        token = await self.slots.try_acquire(org_key, int(settings["maxConcurrentJobs"]))
        if token is None:
            await self._requeue(queue_name, row["id"])
            return {"deferred": "organization is at its concurrent job limit"}

        events = EventWriter(db)
        creds = CredentialClient(self.cfg.api_internal_url, self.cfg.engine_internal_token, row["id"], self._http)
        ctx = JobContext(
            cfg=self.cfg, db=db, job=row, settings=settings, events=events, costs=CostRecorder(db, settings["unitCosts"]), creds=creds
        )
        try:
            await self.handlers[queue_name](ctx)
            return {"ok": True}
        except Exception as exc:  # noqa: BLE001 - the last line of defence: log it, tell the person in plain words, end the job cleanly
            log.exception("job %s failed in %s: %s", row["id"], queue_name, type(exc).__name__)
            await self._fail(ctx, queue_name)
            return {"failed": True}
        finally:
            creds.clear()
            await self.slots.release(org_key, token)

    async def _fail(self, ctx: JobContext, queue_name: str) -> None:
        try:
            if queue_name == RUN_QUEUE:
                await finalize_job(ctx, "failed", stop_reason="error", error_message=GENERIC_FAILURE)
            else:
                await ctx.db.update_job({"status": "failed", "stop_reason": "error", "error_message": GENERIC_FAILURE})
                await ctx.events.emit("error", GENERIC_FAILURE, level="error", force=True)
        except DbError:
            log.error("could not record the failure of job %s", ctx.job_id)

    async def _requeue(self, queue_name: str, job_id: str) -> None:
        q = self._queues.setdefault(queue_name, Queue(queue_name, {"connection": self.cfg.redis_url}))
        await q.add(queue_name, {"job_id": job_id}, {"delay": REQUEUE_DELAY_MS, "removeOnComplete": True, "removeOnFail": 100})

    # ---- lifecycle ----
    def _processor(self, queue_name: str) -> Callable[[Any, str], Awaitable[dict[str, Any]]]:
        async def run(job: Any, _token: str) -> dict[str, Any]:
            return await self.process(queue_name, job.data)

        return run

    async def start(self) -> None:
        for name in (UNDERSTAND_QUEUE, RUN_QUEUE):
            self._workers.append(
                Worker(
                    name,
                    self._processor(name),
                    {"connection": self.cfg.redis_url, "concurrency": self.cfg.concurrency, "lockDuration": 60_000},
                )
            )
        self.ready = True

    async def stop(self) -> None:
        self.ready = False
        for w in self._workers:
            await w.close()
        for q in self._queues.values():
            await q.close()
        await self.rest.aclose()
