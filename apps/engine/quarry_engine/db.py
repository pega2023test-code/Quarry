"""Database access for the engine.

The engine uses the service role, which BYPASSES row-level security. So the engine never talks to the database freely:

  * `Rest` is a thin PostgREST client (service role). Nothing outside this module should hold one.
  * `JobDb` is built from ONE job row. org_id and project_id come from that row (never from the queue payload) and every
    query it makes is scoped by them (and by job_id for the job's own tables). Inserts have the scope forced onto every row
    (the database triggers do the same, so a row can never be filed under another organization). Tables the engine has no
    business with (billing, connections, members) are not reachable at all.
"""

from __future__ import annotations

import logging
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any

import httpx

log = logging.getLogger("quarry.db")


class DbError(Exception):
    """A database call failed. The message is plain; the detail went to the log."""


class NotYourJob(DbError):
    """The job does not exist (or the id is not a valid job)."""


# Tables that belong to one job: always filtered by job_id.
JOB_TABLES = frozenset(
    {
        "quarry_plans",
        "quarry_questions",
        "quarry_job_events",
        "quarry_leads",
        "quarry_lead_sources",
        "quarry_cost_ledger",
        "quarry_exports",
    }
)
# Tables that belong to the project, not to one job (they outlive a job).
PROJECT_TABLES = frozenset({"quarry_seen_leads", "quarry_briefs", "quarry_schedules"})

Params = Sequence[tuple[str, str]]


class Rest:
    """PostgREST over httpx, with the service role key. Use only through JobDb (or bootstrap code)."""

    def __init__(self, base_url: str, service_key: str, client: httpx.AsyncClient | None = None) -> None:
        self._base = base_url.rstrip("/") + "/rest/v1"
        self._client = client or httpx.AsyncClient(timeout=30.0)
        self._headers = {
            "apikey": service_key,
            "Authorization": f"Bearer {service_key}",
            "Content-Type": "application/json",
        }

    def __repr__(self) -> str:  # never print the key
        return "Rest(<service role>)"

    async def request(self, method: str, path: str, *, params: Params = (), json: Any = None, prefer: str = "return=representation") -> Any:
        try:
            resp = await self._client.request(
                method, f"{self._base}/{path}", params=list(params), json=json, headers={**self._headers, "Prefer": prefer}
            )
        except httpx.HTTPError as exc:
            log.error("database unreachable: %s", type(exc).__name__)
            raise DbError("The database could not be reached") from exc
        if resp.status_code >= 400:
            # PostgREST error bodies can name columns and constraints: log, never surface.
            log.error("database error %s on %s %s: %s", resp.status_code, method, path, resp.text[:300])
            raise DbError("The database refused the request")
        if not resp.content:
            return None
        return resp.json()

    async def aclose(self) -> None:
        await self._client.aclose()


@dataclass(frozen=True)
class JobScope:
    job_id: str
    org_id: str
    project_id: str


class JobDb:
    def __init__(self, rest: Rest, scope: JobScope) -> None:
        self._rest = rest
        self.scope = scope

    @classmethod
    async def load(cls, rest: Rest, job_id: str) -> tuple[JobDb, dict[str, Any]]:
        """The only unscoped read: find the job by id and take org_id/project_id from the row itself."""
        if not isinstance(job_id, str) or len(job_id) != 36:
            raise NotYourJob("That job does not exist")
        rows = await rest.request("GET", "quarry_jobs", params=[("id", f"eq.{job_id}"), ("select", "*"), ("limit", "1")])
        if not rows:
            raise NotYourJob("That job does not exist")
        row = rows[0]
        return cls(rest, JobScope(job_id=row["id"], org_id=row["org_id"], project_id=row["project_id"])), row

    # ---- scoping ----
    def _scope_params(self, table: str) -> list[tuple[str, str]]:
        s = self.scope
        if table == "quarry_jobs":
            return [("id", f"eq.{s.job_id}"), ("org_id", f"eq.{s.org_id}"), ("project_id", f"eq.{s.project_id}")]
        if table in JOB_TABLES:
            return [("job_id", f"eq.{s.job_id}"), ("org_id", f"eq.{s.org_id}"), ("project_id", f"eq.{s.project_id}")]
        if table in PROJECT_TABLES:
            return [("org_id", f"eq.{s.org_id}"), ("project_id", f"eq.{s.project_id}")]
        raise DbError(f"The engine may not use {table}")

    def _force_scope(self, table: str, row: Mapping[str, Any]) -> dict[str, Any]:
        out = dict(row)
        out["org_id"] = self.scope.org_id
        out["project_id"] = self.scope.project_id
        if table in JOB_TABLES:
            out["job_id"] = self.scope.job_id
        return out

    # ---- queries ----
    async def select(self, table: str, params: Params = (), *, columns: str = "*", limit: int | None = None) -> list[dict[str, Any]]:
        q = [*self._scope_params(table), ("select", columns), *params]
        if limit is not None:
            q.append(("limit", str(limit)))
        return list(await self._rest.request("GET", table, params=q) or [])

    async def insert(
        self, table: str, rows: Mapping[str, Any] | Sequence[Mapping[str, Any]], *, returning: bool = True
    ) -> list[dict[str, Any]]:
        if table == "quarry_jobs":
            raise DbError("The engine does not create jobs")
        self._scope_params(table)  # refuses tables outside the allow-list
        batch = [rows] if isinstance(rows, Mapping) else list(rows)
        if not batch:
            return []
        payload = [self._force_scope(table, r) for r in batch]
        # lead_sources reference a lead by id: the database trigger also checks the lead belongs to this job's scope.
        res = await self._rest.request("POST", table, json=payload, prefer="return=representation" if returning else "return=minimal")
        return list(res or [])

    async def upsert(
        self, table: str, rows: Sequence[Mapping[str, Any]], *, on_conflict: str, ignore_duplicates: bool = False
    ) -> list[dict[str, Any]]:
        self._scope_params(table)
        if not rows:
            return []
        prefer = (
            "resolution=ignore-duplicates,return=representation"
            if ignore_duplicates
            else "resolution=merge-duplicates,return=representation"
        )
        res = await self._rest.request(
            "POST", table, params=[("on_conflict", on_conflict)], json=[self._force_scope(table, r) for r in rows], prefer=prefer
        )
        return list(res or [])

    async def update(self, table: str, values: Mapping[str, Any], params: Params = ()) -> list[dict[str, Any]]:
        clean = {k: v for k, v in values.items() if k not in ("id", "org_id", "project_id", "job_id")}
        return list(await self._rest.request("PATCH", table, params=[*self._scope_params(table), *params], json=clean) or [])

    async def job(self) -> dict[str, Any]:
        rows = await self.select("quarry_jobs", limit=1)
        if not rows:
            raise NotYourJob("That job does not exist")
        return rows[0]

    async def update_job(self, values: Mapping[str, Any]) -> None:
        await self.update("quarry_jobs", values)

    async def is_cancelled(self) -> bool:
        rows = await self.select("quarry_jobs", columns="cancel_requested,status", limit=1)
        return bool(rows) and (bool(rows[0]["cancel_requested"]) or rows[0]["status"] == "cancelled")

    async def settings_levels(self) -> list[dict[str, Any]]:
        """The stored settings for each level that applies to this job: platform, the org's plan, the org, the project."""
        s = self.scope
        levels: list[dict[str, Any]] = []

        async def one(scope: str, scope_id: str | None) -> None:
            params = [("scope", f"eq.{scope}"), ("select", "settings"), ("limit", "1")]
            params.append(("scope_id", "is.null" if scope_id is None else f"eq.{scope_id}"))
            rows = await self._rest.request("GET", "quarry_settings", params=params)
            levels.append({"scope": scope, "settings": rows[0]["settings"] if rows else None})

        await one("platform", None)
        billing = await self._rest.request(
            "GET", "org_billing", params=[("org_id", f"eq.{s.org_id}"), ("select", "plan_id"), ("limit", "1")]
        )
        plan_id = billing[0]["plan_id"] if billing else None
        if plan_id:
            await one("plan", plan_id)
        await one("org", s.org_id)
        await one("project", s.project_id)
        return levels

    async def settle_credits(self, used: int) -> int:
        """Ends THIS job's credit reservation (never another job's): bills `used`, returns the credits given back."""
        back = await self._rest.request("POST", "rpc/settle_quarry_credits", json={"p_job": self.scope.job_id, "p_used": max(0, int(used))})
        return int(back) if isinstance(back, int) else 0
