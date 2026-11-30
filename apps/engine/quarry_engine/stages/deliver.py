"""Delivery: write leads and where each value came from, remember what the project has now seen, and keep the job's counters honest.

Partial results are real results: this runs after every batch, so a job that fails or is cancelled keeps everything delivered so far.
"""

from __future__ import annotations

from typing import Any

from quarry_engine.db import JobDb
from quarry_engine.stages.verify import VerifiedLead


async def seen_keys(db: JobDb, keys: list[str]) -> set[str]:
    """Which of these identities has this project already received in an earlier search."""
    found: set[str] = set()
    for i in range(0, len(keys), 50):
        chunk = keys[i : i + 50]
        rows = await db.select("quarry_seen_leads", [("fingerprint", f"in.({','.join(_q(k) for k in chunk)})")], columns="fingerprint")
        found.update(str(r["fingerprint"]) for r in rows)
    return found


def _q(value: str) -> str:
    """A value inside a PostgREST in(...) list: quoted, with quotes and backslashes escaped."""
    return '"' + value.replace("\\", "\\\\").replace('"', '\\"') + '"'


async def deliver(db: JobDb, job_id: str, leads: list[VerifiedLead]) -> int:
    """Writes the leads and their sources. Returns how many leads were stored (a repeat of one already stored is ignored)."""
    if not leads:
        return 0
    rows: list[dict[str, Any]] = [
        {
            "fingerprint": lead.fingerprint,
            "fields": {k: v.value for k, v in lead.record.fields.items()},
            "fit_score": lead.fit_score,
            "fit_reason": lead.fit_reason or None,
            "qualified": lead.qualified,
        }
        for lead in leads
    ]
    stored = await db.upsert("quarry_leads", rows, on_conflict="job_id,fingerprint", ignore_duplicates=True)
    id_by_fp = {str(r["fingerprint"]): str(r["id"]) for r in stored}
    sources: list[dict[str, Any]] = []
    for lead in leads:
        lead_id = id_by_fp.get(lead.fingerprint)
        if lead_id is None:
            continue
        for key, fv in lead.record.fields.items():
            if fv.source_url:
                sources.append(
                    {"lead_id": lead_id, "field": key, "url": fv.source_url, "evidence": fv.evidence, "confidence": round(fv.confidence, 3)}
                )
    if sources:
        await db.insert("quarry_lead_sources", sources, returning=False)
    seen = [{"fingerprint": k, "first_seen_job_id": job_id} for lead in leads if lead.fingerprint in id_by_fp for k in lead.keys]
    await db.upsert("quarry_seen_leads", seen, on_conflict="project_id,fingerprint", ignore_duplicates=True)
    return len(stored)
