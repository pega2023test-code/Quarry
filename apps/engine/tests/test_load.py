"""Many jobs at once: nothing leaks between organizations, an organization's own concurrency limit holds, and every job finishes."""

import asyncio
import json
from typing import Any

import httpx
from fakeredis import FakeAsyncRedis

from quarry_engine.config import Config
from quarry_engine.jobctl import JobContext
from quarry_engine.search.providers import SearchHit
from quarry_engine.settings import DEFAULTS
from quarry_engine.stages.run import RunDeps, make_run_handler
from quarry_engine.worker import RUN_QUEUE, Engine

from .fakes import FakeDb, job_row
from .test_extract_verify_run import Script, WebLadder, make_plan, page
from .test_runtime import ENV

ORGS = [f"10000000-0000-0000-0000-0000000000{i:02d}" for i in range(1, 4)]
PROJECTS = [f"20000000-0000-0000-0000-0000000000{i:02d}" for i in range(1, 4)]
JOBS_PER_ORG = 4


def job_id(org: int, n: int) -> str:
    return f"40000000-0000-0000-0000-{org:06d}{n:06d}"


class OrgSearch:
    """Each organization's searches find that organization's own two companies, so any leak across organizations is visible."""

    name = "fake"

    def __init__(self, org: int, n: int) -> None:
        self.org, self.n = org, n

    async def search(self, query: str, *, count: int = 10, country: str | None = None) -> list[SearchHit]:
        return [SearchHit(f"https://org{self.org}-job{self.n}-{i}.example/", "t", "s") for i in range(2)]


class OrgWeb:
    def __init__(self, org: int, n: int) -> None:
        self.org, self.n = org, n

    async def fetch(self, url: str) -> Any:
        await asyncio.sleep(0)  # yield, so the jobs really interleave
        return page(url, f"Dairy company {url} runs milk chilling centres. " * 12)


def model(kw: dict[str, Any]) -> Any:
    if "extract structured records" in kw["system"]:
        url = kw["user"].split("PAGE URL: ")[1].split("\n")[0]
        host = url.split("//")[1].split("/")[0]
        text = f"Dairy company {url} runs milk chilling centres."
        return {
            "leads": [
                {
                    "fields": {
                        "company_name": {"value": f"Dairy {host}", "evidence": f"Dairy company {url}", "confidence": 0.9},
                        "website": {"value": f"https://{host}", "evidence": text[:40], "confidence": 0.9},
                    }
                }
            ]
        }
    return {"scores": [{"index": i, "score": 90, "reason": "fits"} for i in range(10)]}


def build() -> FakeDb:
    fake = FakeDb()
    plan = json.loads(make_plan(page_budget=10, target_leads=10).model_dump_json())
    for o in range(3):
        for n in range(JOBS_PER_ORG):
            jid = job_id(o + 1, n)
            fake.add(
                "quarry_jobs",
                job_row(
                    jid,
                    ORGS[o],
                    PROJECTS[o],
                    status="queued",
                    use_case="company_leads",
                    credits_reserved=10,
                    current_plan_id=f"plan-{jid}",
                    settings_snapshot=dict(DEFAULTS),
                ),
            )
            fake.add(
                "quarry_plans",
                {
                    "id": f"plan-{jid}",
                    "job_id": jid,
                    "org_id": ORGS[o],
                    "project_id": PROJECTS[o],
                    "version": 1,
                    "plan": plan,
                    "estimated_credits": 10,
                },
            )
    return fake


async def test_many_jobs_in_parallel_stay_inside_their_own_organization() -> None:
    fake = build()
    creds_client = httpx.AsyncClient(
        transport=httpx.MockTransport(
            lambda r: httpx.Response(200, json={"provider": "anthropic", "credentials": {"apiKey": "k"}, "model": "m"})
        )
    )

    async def one(o: int, n: int) -> None:
        async def factory(ctx: JobContext) -> RunDeps:
            return RunDeps(search=OrgSearch(o, n), ladder=WebLadder(OrgWeb(o, n)), completer=Script(model), mx=_ok)  # type: ignore[arg-type]

        engine = Engine(Config.from_env(ENV), fake.rest(), FakeAsyncRedis(), {RUN_QUEUE: make_run_handler(factory)}, http=creds_client)
        assert await engine.process(RUN_QUEUE, {"job_id": job_id(o + 1, n)}) == {"ok": True}

    await asyncio.gather(*(one(o, n) for o in range(3) for n in range(JOBS_PER_ORG)))

    jobs = {j["id"]: j for j in fake.tables["quarry_jobs"]}
    assert all(j["status"] == "completed" for j in jobs.values())
    leads = fake.tables["quarry_leads"]
    assert len(leads) == 3 * JOBS_PER_ORG * 2
    for lead in leads:
        org_index = ORGS.index(lead["org_id"])
        assert lead["project_id"] == PROJECTS[org_index]
        assert f"org{org_index}-" in lead["fingerprint"]  # a company found for organization N is only ever stored under organization N
        assert jobs[lead["job_id"]]["org_id"] == lead["org_id"]
    for j in jobs.values():
        mine = [lead for lead in leads if lead["job_id"] == j["id"]]
        assert j["leads_found"] == len(mine) == 2 and j["leads_qualified"] == 2
    # Every source row belongs to the same organization as its lead.
    org_of = {lead["id"]: lead["org_id"] for lead in leads}
    assert all(s["org_id"] == org_of[s["lead_id"]] for s in fake.tables["quarry_lead_sources"])
    # Each job settled its own credits once.
    assert sorted(r[1]["p_job"] for r in fake.rpcs) == sorted(jobs)


async def _ok(domain: str) -> bool:
    return True


async def test_an_organizations_concurrency_limit_holds_and_waiting_jobs_all_finish() -> None:
    fake = FakeDb()
    org, proj = ORGS[0], PROJECTS[0]
    limit = 2
    n_jobs = 7
    for n in range(n_jobs):
        jid = job_id(1, n)
        fake.add("quarry_jobs", job_row(jid, org, proj, status="queued"))
    fake.add("quarry_settings", {"scope": "platform", "scope_id": None, "settings": {"maxConcurrentJobs": limit}})

    running = {"now": 0, "peak": 0}
    finished: list[str] = []

    async def handler(ctx: JobContext) -> None:
        running["now"] += 1
        running["peak"] = max(running["peak"], running["now"])
        await asyncio.sleep(0.01)
        await ctx.db.update_job({"status": "completed"})
        finished.append(ctx.job_id)
        running["now"] -= 1

    redis = FakeAsyncRedis()
    pending = [job_id(1, n) for n in range(n_jobs)]
    deferred_total = 0

    async def drain() -> None:
        nonlocal pending, deferred_total
        # What the queue does: deliver everything, and redeliver what was deferred.
        for _ in range(20):
            if not pending:
                return
            batch, pending = pending, []
            engine = Engine(Config.from_env(ENV), fake.rest(), redis, {RUN_QUEUE: handler})
            requeued: list[str] = []

            async def requeue(queue_name: str, jid: str, q: list[str] = requeued) -> None:
                q.append(jid)

            engine._requeue = requeue  # type: ignore[method-assign]
            await asyncio.gather(*(engine.process(RUN_QUEUE, {"job_id": j}) for j in batch))
            deferred_total += len(requeued)
            pending = requeued

    await drain()
    assert running["peak"] <= limit  # never more than the organization may run at once
    assert sorted(finished) == sorted(job_id(1, n) for n in range(n_jobs))  # nothing lost
    assert deferred_total >= n_jobs - limit  # the rest waited their turn instead of failing
    assert all(j["status"] == "completed" for j in fake.tables["quarry_jobs"])


async def test_one_organization_does_not_use_up_another_organizations_slots() -> None:
    fake = FakeDb()
    fake.add("quarry_settings", {"scope": "platform", "scope_id": None, "settings": {"maxConcurrentJobs": 1}})
    for o in range(2):
        fake.add("quarry_jobs", job_row(job_id(o + 1, 0), ORGS[o], PROJECTS[o], status="queued"))
    gate = asyncio.Event()
    started: list[str] = []

    async def handler(ctx: JobContext) -> None:
        started.append(ctx.db.scope.org_id)
        await gate.wait()
        await ctx.db.update_job({"status": "completed"})

    redis = FakeAsyncRedis()
    engine = Engine(Config.from_env(ENV), fake.rest(), redis, {RUN_QUEUE: handler})
    tasks = [asyncio.create_task(engine.process(RUN_QUEUE, {"job_id": job_id(o + 1, 0)})) for o in range(2)]
    await asyncio.sleep(0.05)
    assert sorted(started) == sorted(ORGS[:2])  # both organizations run at the same time, each within its own limit of one
    gate.set()
    await asyncio.gather(*tasks)
