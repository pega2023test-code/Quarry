"""An in-memory stand-in for Supabase's PostgREST, for tests. Understands eq./is.null filters, select, insert, upsert, PATCH and one RPC."""

from __future__ import annotations

import json
import uuid
from typing import Any

import httpx

from quarry_engine.db import Rest

ORG_A = "10000000-0000-0000-0000-0000000000a1"
ORG_B = "10000000-0000-0000-0000-0000000000b1"
PROJ_A = "20000000-0000-0000-0000-0000000000a1"
PROJ_B = "20000000-0000-0000-0000-0000000000b1"
JOB_A = "40000000-0000-0000-0000-0000000000a1"
JOB_B = "40000000-0000-0000-0000-0000000000b1"


def job_row(job_id: str, org: str, proj: str, **over: Any) -> dict[str, Any]:
    return {
        "id": job_id,
        "org_id": org,
        "project_id": proj,
        "brief_id": str(uuid.uuid4()),
        "status": "queued",
        "use_case": None,
        "instruction": "find dairy distributors",
        "cancel_requested": False,
        "credits_reserved": 0,
        "credits_used": 0,
        "pages_fetched": 0,
        "leads_found": 0,
        "leads_qualified": 0,
        "clarify_round": 0,
        "budgets": {},
        **over,
    }


class FakeDb:
    def __init__(self) -> None:
        self.tables: dict[str, list[dict[str, Any]]] = {}
        self.calls: list[tuple[str, str, list[tuple[str, str]], Any]] = []
        self.rpcs: list[tuple[str, dict[str, Any]]] = []
        self.rpc_result: Any = 0
        self.fail_inserts_into: set[str] = set()

    def rest(self) -> Rest:
        return Rest("http://db.test", "service-key", httpx.AsyncClient(transport=httpx.MockTransport(self._handle)))

    def add(self, table: str, *rows: dict[str, Any]) -> None:
        self.tables.setdefault(table, []).extend(rows)

    def _match(self, row: dict[str, Any], params: list[tuple[str, str]]) -> bool:
        for key, val in params:
            if key in ("select", "limit", "on_conflict", "order"):
                continue
            op, _, arg = val.partition(".")
            if op == "eq":
                if str(row.get(key)) != arg:
                    return False
            elif op == "is" and arg == "null":
                if row.get(key) is not None:
                    return False
            elif op == "in":
                wanted = [w.strip('"') for w in arg.strip("()").split(",") if w]
                if str(row.get(key)) not in wanted:
                    return False
        return True

    def _handle(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path.removeprefix("/rest/v1/")
        params = list(request.url.params.multi_items())
        body = json.loads(request.content) if request.content else None
        self.calls.append((request.method, path, params, body))
        if path.startswith("rpc/"):
            self.rpcs.append((path[4:], body))
            return httpx.Response(200, json=self.rpc_result)
        rows = self.tables.setdefault(path, [])
        if request.method == "GET":
            out = [r for r in rows if self._match(r, params)]
            order = next((v for k, v in params if k == "order"), None)
            if order:
                for spec in reversed(order.split(",")):
                    col, _, direction = spec.partition(".")
                    out.sort(key=lambda r, c=col: (r.get(c) is None, r.get(c)), reverse=direction == "desc")
            limit = next((int(v) for k, v in params if k == "limit"), None)
            return httpx.Response(200, json=out[:limit] if limit else out)
        if request.method == "POST":
            if path in self.fail_inserts_into:
                return httpx.Response(500, json={"message": "boom: column secret_col"})
            items = body if isinstance(body, list) else [body]
            conflict = next((v for k, v in params if k == "on_conflict"), None)
            if conflict:
                cols = conflict.split(",")
                fresh = []
                for it in items:
                    if any(all(r.get(c) == it.get(c) for c in cols) for r in rows):
                        continue
                    fresh.append(it)
                items = fresh
            created = [{"id": str(uuid.uuid4()), **it} for it in items]
            rows.extend(created)
            return httpx.Response(201, json=created)
        if request.method == "PATCH":
            hit = [r for r in rows if self._match(r, params)]
            for r in hit:
                r.update(body)
            return httpx.Response(200, json=hit)
        return httpx.Response(405)
