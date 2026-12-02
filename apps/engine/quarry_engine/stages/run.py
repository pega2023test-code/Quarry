"""The `quarry-run` queue: discover -> fetch -> extract -> verify -> deliver, for an approved plan.

A run stops at the FIRST of: the page budget, the credits reserved for it, the time limit, the lead target, or a cancel request,
and records which one (stop_reason). Leads are delivered after every batch of pages, so whatever happens next (a failure, a
cancel) the person keeps what was already found. Credits are settled at the end: billed per qualified lead, the rest refunded.
"""

from __future__ import annotations

import asyncio
import logging
import math
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any
from urllib.parse import urlsplit

from quarry_engine.credentials import CredentialError
from quarry_engine.enrich.base import EnrichmentProvider, enrich_record, enrichment_columns
from quarry_engine.fetch.ladder import FetchFailure, Ladder, Page
from quarry_engine.jobctl import JobContext, finalize_job
from quarry_engine.llm import Completer, Llm, LlmError
from quarry_engine.models import LeadRecord, Plan
from quarry_engine.search.discover import Candidate, build_queries, discover
from quarry_engine.search.providers import SearchProvider
from quarry_engine.settings import DEFAULTS
from quarry_engine.stages.deliver import deliver, seen_keys
from quarry_engine.stages.extract import extract_page
from quarry_engine.stages.research import synthesize_answer
from quarry_engine.stages.verify import MxChecker, Resolver, VerifiedLead, check_emails, dns_mx_ok, is_stale, score_fit

log = logging.getLogger("quarry.run")

BATCH = 4  # pages read at once per job
MAX_CANDIDATES = 300

PROGRESS_REASON = {
    "blocked": "the site blocks automated visitors",
    "timeout": "it took too long to load",
    "robots": "the site asks not to be crawled",
    "irrelevant": "there was nothing readable",
    "error": "it could not be loaded",
}


@dataclass
class RunDeps:
    """What a run needs from the outside world. Production builds these from the job's credentials; tests pass fakes."""

    search: SearchProvider
    ladder: Ladder
    completer: Completer | None = None
    mx: MxChecker = dns_mx_ok
    # Data providers that may fill an individual's contact fields (the only place those come from).
    enrichers: list[EnrichmentProvider] = field(default_factory=list)
    # A summary of the page budget kind of cost to record per backend.


DepsFactory = Callable[[JobContext], Awaitable[RunDeps]]

_COST_KIND = {"http": "page_fetch", "browser": "browser_fetch", "apify": "apify_call"}


def frozen_settings(ctx: JobContext) -> dict[str, Any]:
    """The limits fixed when the plan was approved (the job's own budget can only have narrowed them)."""
    snap = ctx.job.get("settings_snapshot")
    if not isinstance(snap, dict):
        return ctx.settings
    # Unit costs are the operator's and are not stored where customers can read them: they come from the live settings.
    return {**DEFAULTS, **snap, "unitCosts": ctx.settings["unitCosts"]}


def make_run_handler(deps_factory: DepsFactory) -> Callable[[JobContext], Awaitable[None]]:
    async def handle(ctx: JobContext) -> None:
        try:
            # Claim the run FIRST: only a job still `queued` may start (a cancel that landed meanwhile wins), and the credentials
            # endpoint only serves jobs that are working, so the job must be `running` before any key is requested.
            claimed = await ctx.db.update(
                "quarry_jobs", {"status": "running", "started_at": datetime.now(UTC).isoformat()}, params=[("status", "eq.queued")]
            )
            if not claimed:
                return
            ctx.job = {**ctx.job, **claimed[0]}
            deps = await deps_factory(ctx)
            await run_job(ctx, deps)
        except CredentialError as exc:
            await finalize_job(ctx, "failed", stop_reason="error", error_message=str(exc))
        finally:
            await ctx.costs.flush()

    return handle


async def _load_plan(ctx: JobContext) -> Plan | None:
    rows = await ctx.db.select("quarry_plans", [("id", f"eq.{ctx.job['current_plan_id']}")], limit=1)
    return Plan.model_validate(rows[0]["plan"]) if rows else None


def _stop_status(reason: str) -> str:
    return {"cancelled": "cancelled", "time_limit": "partial", "search_failed": "partial"}.get(reason, "completed")


async def run_job(ctx: JobContext, deps: RunDeps) -> None:
    from quarry_engine.costs import CostRecorder

    db, ev = ctx.db, ctx.events
    ctx.settings = settings = frozen_settings(ctx)
    ctx.costs = CostRecorder(db, settings["unitCosts"])
    plan = await _load_plan(ctx)
    if plan is None:
        await finalize_job(ctx, "failed", stop_reason="error", error_message="The approved plan could not be found.")
        return
    llm = Llm(ctx.creds, ctx.costs, settings, **({"completer": deps.completer} if deps.completer else {}))

    page_budget = min(plan.page_budget, int(settings["maxPagesPerJob"]))
    target = min(plan.target_leads, int(settings["maxLeadsPerJob"]))
    rate = float(settings["creditsPerQualifiedLead"])
    reserved = int(ctx.job.get("credits_reserved") or 0)
    credit_cap = math.floor(reserved / rate) if rate > 0 and reserved > 0 else None
    quota = min(target, credit_cap) if credit_cap is not None else target  # how many qualified leads this job may deliver
    threshold = int(settings["qualifiedScoreThreshold"])
    use_case = plan.use_case

    # ---- discover ----
    await ev.emit("discover", "Searching for places to look", force=True)

    async def on_search(query: str, n: int) -> None:
        await ctx.costs.record("search_call", 1, deps.search.name)
        await ev.emit("discover", f"Searched: {query[:80]} ({n} results)")

    names = [s.name for s in plan.segments if s.accepted]
    queries = build_queries(plan.queries, use_case, settings, names, limit=min(30, max(6, page_budget // 3)))
    candidates, problem = await discover(
        deps.search,
        queries,
        settings,
        (plan.geography[0] if plan.geography else None),
        want=min(page_budget * 2, MAX_CANDIDATES),
        on_search=on_search,
    )
    if not candidates:
        if problem:
            await finalize_job(ctx, "failed", stop_reason="error", error_message=problem)
        else:
            await ev.emit("discover", "The searches found no pages to read", level="warn", force=True)
            await finalize_job(ctx, "completed", stop_reason="sources_exhausted")
        return
    await ev.emit("discover", f"Found {len(candidates)} pages to consider", data={"candidates": len(candidates)}, force=True)

    # ---- fetch, extract, verify, deliver: batch by batch ----
    resolver = Resolver(use_case)
    kept_qualified: list[VerifiedLead] = []  # for a research answer: the findings it is written from
    pages = leads_total = qualified_total = 0
    stop = "sources_exhausted"
    queue = list(candidates)
    email_cols = [c.key for c in plan.columns if c.type == "email"]
    wanted = enrichment_columns(plan)

    while queue:
        if await db.is_cancelled():
            stop = "cancelled"
            break
        if pages >= page_budget:
            stop = "page_budget"
            break
        if qualified_total >= quota:
            stop = "target_reached" if quota == target else "credit_limit"
            break
        if ctx.elapsed_minutes() >= float(settings["maxJobMinutes"]):
            stop = "time_limit"
            break
        take = min(BATCH, page_budget - pages)
        batch, queue = queue[:take], queue[take:]
        results = await asyncio.gather(*(_read_page(ctx, deps, llm, plan, c) for c in batch))
        pages += sum(1 for _, fetched in results if fetched)  # a page that could not be opened (blocked, robots.txt) does not use the budget

        fresh: list[VerifiedLead] = []
        for outcome, _ in results:
            for record in outcome:
                lead, is_new = resolver.add(record)
                if lead is not None and is_new:
                    fresh.append(lead)
        if wanted and deps.enrichers:
            await _enrich(ctx, deps, fresh, wanted)
        fresh = await _verify(ctx, deps, llm, plan, fresh, email_cols, settings, threshold)

        # Never deliver more qualified leads than this job may bill for.
        room = max(0, quota - qualified_total)
        good = sorted((x for x in fresh if x.qualified), key=lambda x: -(x.fit_score or 0))
        drop = {id(x) for x in good[room:]}
        keep = [x for x in fresh if id(x) not in drop]
        stored = await deliver(db, ctx.job_id, keep)
        leads_total += stored
        qualified_total += sum(1 for x in keep if x.qualified)
        kept_qualified.extend(x for x in keep if x.qualified)
        await db.update_job({"pages_fetched": pages, "leads_found": leads_total, "leads_qualified": qualified_total})
        await ev.emit(
            "progress",
            f"Read {pages} pages, found {leads_total} leads ({qualified_total} fit your profile)",
            data={"pages": pages, "leads": leads_total, "qualified": qualified_total},
        )

    if stop == "sources_exhausted" and problem:
        stop = "search_failed"
    await db.update_job({"pages_fetched": pages, "leads_found": leads_total, "leads_qualified": qualified_total})
    if use_case == "general_research" and stop != "cancelled":
        await ev.emit("answer", "Writing the answer from what was found", force=True)
        result = await synthesize_answer(llm, ctx.job.get("instruction") or plan.summary, kept_qualified)
        await db.update_job({"result": result})
    await finalize_job(ctx, _stop_status(stop), stop_reason=stop)


async def _enrich(ctx: JobContext, deps: RunDeps, leads: list[VerifiedLead], wanted: list[str]) -> None:
    async def count(provider: str) -> None:
        await ctx.costs.record("enrichment_call", 1, provider)

    for lead in leads:
        lead.record = await enrich_record(lead.record, wanted, deps.enrichers, count)


async def _read_page(ctx: JobContext, deps: RunDeps, llm: Llm, plan: Plan, cand: Candidate) -> tuple[list[LeadRecord], bool]:
    """The records found on one page, and whether the page was actually read."""
    host = urlsplit(cand.url).hostname or cand.url
    if await ctx.db.is_cancelled():
        return [], False
    outcome = await deps.ladder.fetch(cand.url)
    if isinstance(outcome, FetchFailure):
        await ctx.costs.record("page_fetch", 1, "http")
        await ctx.events.emit(
            "fetch",
            f"Skipped {host}: {PROGRESS_REASON.get(outcome.reason, 'it could not be read')}",
            level="warn",
            data={"url": cand.url, "reason": outcome.reason},
        )
        return [], False
    page: Page = outcome
    await ctx.costs.record(_COST_KIND[page.backend], 1, page.backend)
    try:
        records = await extract_page(llm, plan, page)
    except LlmError as exc:
        await ctx.events.emit("extract", f"Could not read {host}: {exc}", level="warn", data={"url": cand.url, "reason": "error"})
        return [], True
    if not records:
        await ctx.events.emit("extract", f"Nothing relevant on {host}", data={"url": cand.url, "reason": "irrelevant"})
    else:
        await ctx.events.emit("extract", f"{len(records)} possible lead{'s' if len(records) != 1 else ''} on {host}")
    return records, True


async def _verify(
    ctx: JobContext,
    deps: RunDeps,
    llm: Llm,
    plan: Plan,
    leads: list[VerifiedLead],
    email_cols: list[str],
    settings: dict[str, Any],
    threshold: int,
) -> list[VerifiedLead]:
    if not leads:
        return []
    use_case = plan.use_case
    # Not stale, not seen before by this project.
    leads = [x for x in leads if not is_stale(x.record, use_case, int(settings["freshnessCutoffDays"]))]
    seen = await seen_keys(ctx.db, [k for x in leads for k in x.keys])
    before = len(leads)
    leads = [x for x in leads if not any(k in seen for k in x.keys)]
    if before != len(leads):
        await ctx.events.emit("verify", f"Skipped {before - len(leads)} you already have from earlier searches")
    for x in leads:
        x.record = await check_emails(x.record, email_cols, deps.mx)
    unscored = await score_fit(llm, plan.icp, plan.summary, leads, threshold)
    if unscored:
        await ctx.events.emit("verify", f"{unscored} leads could not be scored and were left out of the qualified list", level="warn")
    return leads
