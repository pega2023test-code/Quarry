"""Job context and the common ways a job ends. Every stage handler receives a JobContext and finishes through `finalize_job`."""

from __future__ import annotations

import time
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any

from quarry_engine.config import Config
from quarry_engine.costs import CostRecorder
from quarry_engine.credentials import CredentialClient
from quarry_engine.db import JobDb
from quarry_engine.events import EventWriter

# Plain words a person may see. Never an exception message.
GENERIC_FAILURE = "Something went wrong while running this job. Partial results, if any, were kept."


@dataclass
class JobContext:
    cfg: Config
    db: JobDb
    job: dict[str, Any]
    settings: dict[str, Any]
    events: EventWriter
    costs: CostRecorder
    creds: CredentialClient
    started: float = field(default_factory=time.monotonic)

    @property
    def job_id(self) -> str:
        return self.db.scope.job_id

    def elapsed_minutes(self) -> float:
        return (time.monotonic() - self.started) / 60.0


def credits_to_bill(settings: dict[str, Any], qualified: int, did_work: bool) -> int:
    """Credits per qualified lead, with the per-job minimum charged once a job has really done work."""
    if not did_work and qualified == 0:
        return 0
    per = float(settings["creditsPerQualifiedLead"])
    minimum = int(settings["minCreditsPerJob"])
    return max(int(round(qualified * per)), minimum if did_work else 0)


async def finalize_job(ctx: JobContext, status: str, *, stop_reason: str | None = None, error_message: str | None = None) -> None:
    """Ends a job: counts what was delivered, settles credits (refunding the unused part), sets the final status, flushes the ledger.

    status is one of completed, partial, failed, cancelled. Settling is safe to call twice.
    """
    await ctx.costs.flush()
    row = await ctx.db.job()
    qualified = int(row.get("leads_qualified") or 0)
    did_work = int(row.get("pages_fetched") or 0) > 0
    used = credits_to_bill(ctx.settings, qualified, did_work)
    refunded = 0
    if int(row.get("credits_reserved") or 0) > 0:
        refunded = await ctx.db.settle_credits(used)
    await ctx.db.update_job(
        {
            "status": status,
            "stop_reason": stop_reason,
            "error_message": error_message,
            "finished_at": datetime.now(UTC).isoformat(),
        }
    )
    await ctx.events.emit(
        "done",
        {
            "completed": "Finished",
            "partial": "Finished with partial results",
            "failed": "Stopped because of a problem",
            "cancelled": "Cancelled",
        }.get(status, "Finished"),
        level="error" if status == "failed" else "info",
        data={"status": status, "stopReason": stop_reason, "qualified": qualified, "creditsUsed": used, "creditsRefunded": refunded},
        force=True,
    )
