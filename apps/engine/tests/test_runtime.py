"""Events, costs, credentials, health server, job ending and the queue delivery flow."""

import asyncio
import json

import httpx
import pytest
from fakeredis import FakeAsyncRedis

from quarry_engine.config import Config, ConfigError
from quarry_engine.costs import CostRecorder
from quarry_engine.credentials import CredentialClient, CredentialError
from quarry_engine.db import JobDb
from quarry_engine.events import EventWriter, sanitize
from quarry_engine.health import HealthServer
from quarry_engine.jobctl import GENERIC_FAILURE, JobContext, credits_to_bill, finalize_job
from quarry_engine.settings import DEFAULTS
from quarry_engine.worker import RUN_QUEUE, UNDERSTAND_QUEUE, Engine

from .fakes import JOB_A, ORG_A, PROJ_A, FakeDb, job_row

ENV = {
    "SUPABASE_URL": "https://x.supabase.co/",
    "SUPABASE_SERVICE_ROLE_KEY": "k",
    "REDIS_URL": "redis://r",
    "API_INTERNAL_URL": "https://api.test/",
    "ENGINE_INTERNAL_TOKEN": "t",
    "WEB_PUBLIC_URL": "https://quarry.test/",
}


# ---------- config ----------
def test_config_reads_the_environment_and_names_what_is_missing() -> None:
    cfg = Config.from_env(ENV)
    assert cfg.supabase_url == "https://x.supabase.co" and cfg.concurrency == 2
    assert cfg.user_agent == "QuarryBot/1.0 (+https://quarry.test/bot)"
    with pytest.raises(ConfigError, match="REDIS_URL"):
        Config.from_env({k: v for k, v in ENV.items() if k != "REDIS_URL"})
    with pytest.raises(ConfigError, match="ENGINE_CONCURRENCY"):
        Config.from_env({**ENV, "ENGINE_CONCURRENCY": "lots"})
    assert "k" not in str(ConfigError("SUPABASE_SERVICE_ROLE_KEY is not set")).split()[0:1]


# ---------- events ----------
async def ctx_for(fake: FakeDb, **job_over: object) -> JobContext:
    fake.add("quarry_jobs", job_row(JOB_A, ORG_A, PROJ_A, **job_over))
    db, row = await JobDb.load(fake.rest(), JOB_A)
    creds = CredentialClient(
        "https://api.test", "t", JOB_A, httpx.AsyncClient(transport=httpx.MockTransport(lambda r: httpx.Response(404)))
    )
    return JobContext(
        cfg=Config.from_env(ENV),
        db=db,
        job=row,
        settings=dict(DEFAULTS),
        events=EventWriter(db),
        costs=CostRecorder(db, DEFAULTS["unitCosts"]),
        creds=creds,
    )


def test_sanitize_hides_secrets_and_cuts_long_values() -> None:
    out = sanitize({"apiKey": "sk-123", "nested": {"Authorization": "Bearer x", "ok": 1}, "text": "x" * 1000, "n": 3})
    assert out["apiKey"] == "[hidden]" and out["nested"]["Authorization"] == "[hidden]"
    assert out["nested"]["ok"] == 1 and len(out["text"]) < 400 and out["n"] == 3


async def test_info_events_are_throttled_but_warnings_and_forced_ones_are_not() -> None:
    fake = FakeDb()
    fake.add("quarry_jobs", job_row(JOB_A, ORG_A, PROJ_A))
    db, _ = await JobDb.load(fake.rest(), JOB_A)
    now = [0.0]
    w = EventWriter(db, max_info_per_window=3, window_seconds=5.0, clock=lambda: now[0])
    for i in range(10):
        await w.emit("fetch", f"page {i}")
    await w.emit("fetch", "blocked", level="warn")
    await w.emit("fetch", "milestone", force=True)
    assert len(fake.tables["quarry_job_events"]) == 3 + 2
    now[0] = 6.0
    await w.emit("fetch", "next window")
    events = fake.tables["quarry_job_events"]
    # The count of dropped lines rides on the next line written (here the warning), once.
    assert [e["data"] for e in events if e["data"]] == [{"suppressed": 7}]
    assert events[-1]["message"] == "next window"


async def test_a_failed_event_write_does_not_stop_the_job() -> None:
    fake = FakeDb()
    fake.add("quarry_jobs", job_row(JOB_A, ORG_A, PROJ_A))
    fake.fail_inserts_into.add("quarry_job_events")
    db, _ = await JobDb.load(fake.rest(), JOB_A)
    await EventWriter(db).emit("x", "still fine", level="error")


# ---------- costs ----------
async def test_costs_are_priced_from_the_settings_and_batched() -> None:
    fake = FakeDb()
    fake.add("quarry_jobs", job_row(JOB_A, ORG_A, PROJ_A))
    db, _ = await JobDb.load(fake.rest(), JOB_A)
    rec = CostRecorder(db, DEFAULTS["unitCosts"])
    await rec.record("page_fetch", 10, "http")
    await rec.record_llm("anthropic", 2000, 500)
    await rec.record("search_call", 0)  # nothing to record
    assert rec.total == pytest.approx(10 * 0.02 + 2 * 0.02 + 0.5 * 0.08)
    assert "quarry_cost_ledger" not in fake.tables
    await rec.flush()
    kinds = [r["kind"] for r in fake.tables["quarry_cost_ledger"]]
    assert kinds == ["page_fetch", "llm_input_tokens", "llm_output_tokens"]
    with pytest.raises(ValueError):
        await rec.record("mystery", 1)


async def test_a_failed_ledger_write_keeps_the_rows_for_next_time() -> None:
    fake = FakeDb()
    fake.add("quarry_jobs", job_row(JOB_A, ORG_A, PROJ_A))
    db, _ = await JobDb.load(fake.rest(), JOB_A)
    rec = CostRecorder(db, DEFAULTS["unitCosts"])
    await rec.record("page_fetch", 1)
    fake.fail_inserts_into.add("quarry_cost_ledger")
    await rec.flush()
    fake.fail_inserts_into.clear()
    await rec.flush()
    assert len(fake.tables["quarry_cost_ledger"]) == 1


# ---------- credentials ----------
async def test_credentials_are_fetched_once_cached_in_memory_and_never_printed() -> None:
    calls: list[httpx.Request] = []

    def handler(req: httpx.Request) -> httpx.Response:
        calls.append(req)
        return httpx.Response(
            200, json={"provider": "anthropic", "source": "org", "credentials": {"apiKey": "sk-ant-secret"}, "model": "claude-x"}
        )

    c = CredentialClient("https://api.test/", "engine-token", JOB_A, httpx.AsyncClient(transport=httpx.MockTransport(handler)))
    cred = await c.get("llm", role="strong")
    assert cred.secret["apiKey"] == "sk-ant-secret" and cred.model == "claude-x"
    await c.get("llm", role="strong")
    assert len(calls) == 1
    assert calls[0].headers["authorization"] == "Bearer engine-token"
    assert json.loads(calls[0].content) == {"job_id": JOB_A, "kind": "llm", "role": "strong"}
    assert "sk-ant-secret" not in repr(cred) and "sk-ant-secret" not in repr(c)
    c.clear()
    await c.get("llm", role="strong")
    assert len(calls) == 2


async def test_credential_failures_are_plain_words() -> None:
    c404 = CredentialClient("https://api.test", "t", JOB_A, httpx.AsyncClient(transport=httpx.MockTransport(lambda r: httpx.Response(404))))
    with pytest.raises(CredentialError, match="No AI key"):
        await c404.get("llm")
    with pytest.raises(CredentialError, match="search key"):
        await c404.get("search")
    c500 = CredentialClient(
        "https://api.test",
        "t",
        JOB_A,
        httpx.AsyncClient(transport=httpx.MockTransport(lambda r: httpx.Response(500, text="stack trace here"))),
    )
    with pytest.raises(CredentialError) as err:
        await c500.get("llm")
    assert "stack trace" not in str(err.value)

    def down(req: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("refused 10.0.0.1")

    with pytest.raises(CredentialError) as err2:
        await CredentialClient("https://api.test", "t", JOB_A, httpx.AsyncClient(transport=httpx.MockTransport(down))).get("llm")
    assert "10.0.0.1" not in str(err2.value)


# ---------- health ----------
async def test_health_server_answers_root_and_health() -> None:
    ready = [True]
    srv = HealthServer(0, lambda: ready[0], host="127.0.0.1")
    await srv.start()
    try:

        async def get(path: str) -> tuple[int, dict]:
            r, w = await asyncio.open_connection("127.0.0.1", srv.port)
            w.write(f"GET {path} HTTP/1.1\r\nHost: x\r\n\r\n".encode())
            await w.drain()
            raw = await r.read()
            w.close()
            head, _, body = raw.partition(b"\r\n\r\n")
            return int(head.split()[1]), json.loads(body)

        assert (await get("/"))[0] == 200
        assert (await get("/health"))[1]["ok"] is True
        ready[0] = False
        assert (await get("/health"))[0] == 503
        assert (await get("/nope"))[0] == 404
    finally:
        await srv.stop()


# ---------- ending a job ----------
def test_billing_is_per_qualified_lead_with_a_minimum_once_work_was_done() -> None:
    s = {**DEFAULTS, "creditsPerQualifiedLead": 2, "minCreditsPerJob": 10}
    assert credits_to_bill(s, 3, True) == 10
    assert credits_to_bill(s, 8, True) == 16
    assert credits_to_bill(s, 0, False) == 0
    assert credits_to_bill(s, 0, True) == 10


async def test_finalize_settles_credits_and_sets_the_final_status() -> None:
    fake = FakeDb()
    ctx = await ctx_for(fake, status="running", credits_reserved=50, pages_fetched=12, leads_qualified=8)
    fake.rpc_result = 34
    await finalize_job(ctx, "completed", stop_reason="page_budget")
    assert fake.rpcs == [("settle_quarry_credits", {"p_job": JOB_A, "p_used": 8})]
    job = fake.tables["quarry_jobs"][0]
    assert job["status"] == "completed" and job["stop_reason"] == "page_budget" and job["finished_at"]
    done = fake.tables["quarry_job_events"][-1]
    assert done["stage"] == "done" and done["data"]["creditsRefunded"] == 34


async def test_finalize_does_not_settle_when_nothing_was_reserved() -> None:
    fake = FakeDb()
    ctx = await ctx_for(fake, status="running", credits_reserved=0)
    await finalize_job(ctx, "cancelled")
    assert fake.rpcs == []


# ---------- queue delivery ----------
async def make_engine(fake: FakeDb, handlers: dict | None = None) -> Engine:
    eng = Engine(Config.from_env(ENV), fake.rest(), FakeAsyncRedis(), handlers)
    return eng


async def test_a_delivery_runs_the_handler_for_a_job_in_the_right_state() -> None:
    fake = FakeDb()
    fake.add("quarry_jobs", job_row(JOB_A, ORG_A, PROJ_A, status="queued"))
    seen: list[str] = []

    async def handler(ctx: JobContext) -> None:
        seen.append(ctx.db.scope.org_id)

    eng = await make_engine(fake, {RUN_QUEUE: handler})
    # The payload names the job and nothing else; a forged org in it is ignored.
    assert await eng.process(RUN_QUEUE, {"job_id": JOB_A, "org_id": "evil", "apiKey": "x"}) == {"ok": True}
    assert seen == [ORG_A]


async def test_stale_unknown_and_malformed_deliveries_are_ignored() -> None:
    fake = FakeDb()
    fake.add("quarry_jobs", job_row(JOB_A, ORG_A, PROJ_A, status="completed"))

    async def handler(ctx: JobContext) -> None:  # pragma: no cover - must not run
        raise AssertionError("ran")

    eng = await make_engine(fake, {RUN_QUEUE: handler, UNDERSTAND_QUEUE: handler})
    assert "ignored" in await eng.process(RUN_QUEUE, {"job_id": JOB_A})
    assert "ignored" in await eng.process(UNDERSTAND_QUEUE, {"job_id": JOB_A})  # a run-state job on the wrong queue
    assert "ignored" in await eng.process(RUN_QUEUE, {"job_id": "not-a-job"})
    assert "ignored" in await eng.process(RUN_QUEUE, "garbage")
    assert "ignored" in await eng.process(RUN_QUEUE, None)


async def test_a_crash_ends_the_job_in_plain_words_and_releases_the_slot() -> None:
    fake = FakeDb()
    fake.add("quarry_jobs", job_row(JOB_A, ORG_A, PROJ_A, status="queued", credits_reserved=20, pages_fetched=3))

    async def boom(ctx: JobContext) -> None:
        raise RuntimeError("psycopg2 password=hunter2 refused")

    eng = await make_engine(fake, {RUN_QUEUE: boom})
    assert await eng.process(RUN_QUEUE, {"job_id": JOB_A}) == {"failed": True}
    job = fake.tables["quarry_jobs"][0]
    assert job["status"] == "failed" and job["error_message"] == GENERIC_FAILURE
    assert "hunter2" not in json.dumps(fake.tables)
    assert fake.rpcs and fake.rpcs[0][0] == "settle_quarry_credits"  # the reservation was settled, not stranded
    assert await eng.slots.try_acquire(f"org:{ORG_A}", 1)  # the slot was released


async def test_a_crash_while_planning_marks_the_job_failed_without_touching_credits() -> None:
    fake = FakeDb()
    fake.add("quarry_jobs", job_row(JOB_A, ORG_A, PROJ_A, status="understanding"))

    async def boom(ctx: JobContext) -> None:
        raise NotImplementedError

    eng = await make_engine(fake, {UNDERSTAND_QUEUE: boom})
    await eng.process(UNDERSTAND_QUEUE, {"job_id": JOB_A})
    assert fake.tables["quarry_jobs"][0]["status"] == "failed" and fake.rpcs == []


async def test_an_organization_at_its_job_limit_is_deferred_not_run() -> None:
    fake = FakeDb()
    fake.add("quarry_jobs", job_row(JOB_A, ORG_A, PROJ_A, status="queued"))
    fake.add("quarry_settings", {"scope": "platform", "scope_id": None, "settings": {"maxConcurrentJobs": 1}})
    ran: list[int] = []

    async def handler(ctx: JobContext) -> None:
        ran.append(1)

    eng = await make_engine(fake, {RUN_QUEUE: handler})
    requeued: list[str] = []

    async def fake_requeue(queue_name: str, job_id: str) -> None:
        requeued.append(job_id)

    eng._requeue = fake_requeue  # type: ignore[method-assign]
    assert await eng.slots.try_acquire(f"org:{ORG_A}", 1)  # another job of this organization is already running
    result = await eng.process(RUN_QUEUE, {"job_id": JOB_A})
    assert "deferred" in result and requeued == [JOB_A] and ran == []
