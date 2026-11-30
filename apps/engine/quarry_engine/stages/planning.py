"""The `quarry-understand` queue: understand -> profile -> clarify -> plan, driven by the job's state in the database.

understanding  read the brief (and any answers), profile it, then EITHER ask questions (awaiting_input) OR plan (awaiting_approval).
planning       (re-entry after a crash) plan again from what is stored.

Nothing is scraped here, and nothing is spent beyond a few language-model calls: the person approves the plan first.
"""

from __future__ import annotations

from typing import Any

from quarry_engine.credentials import CredentialError
from quarry_engine.jobctl import JobContext
from quarry_engine.llm import Completer, Llm, LlmError
from quarry_engine.stages import clarify as clarify_stage
from quarry_engine.stages.plan import build_plan
from quarry_engine.stages.profile import profile as profile_stage
from quarry_engine.stages.research import market_context
from quarry_engine.stages.understand import understand as understand_stage

NOT_ENABLED = "This kind of search is not switched on for your plan. Contact your administrator."


async def _fail(ctx: JobContext, message: str, stop_reason: str = "error") -> None:
    await ctx.db.update_job({"status": "failed", "stop_reason": stop_reason, "error_message": message})
    await ctx.events.emit("error", message, level="error", force=True)


def make_understand_handler(completer: Completer | None = None, deps_factory: Any = None):  # type: ignore[no-untyped-def]
    async def handle(ctx: JobContext) -> None:
        kwargs: dict[str, Any] = {"completer": completer} if completer else {}
        llm = Llm(ctx.creds, ctx.costs, ctx.settings, **kwargs)
        try:
            await run_understanding(ctx, llm, deps_factory)
        except (LlmError, CredentialError) as exc:
            # These carry plain words for the person (see llm.py and credentials.py).
            await _fail(ctx, str(exc))
        finally:
            await ctx.costs.flush()

    return handle


async def _brief_text(ctx: JobContext) -> str:
    job = ctx.job
    if job.get("instruction"):
        return str(job["instruction"])
    rows = await ctx.db.select("quarry_briefs", [("id", f"eq.{job['brief_id']}")], columns="text", limit=1)
    return str(rows[0]["text"]) if rows else ""


async def _answered(ctx: JobContext) -> tuple[list[tuple[str, str]], int]:
    """Every question asked so far as (question, answer), and the number of rounds already asked."""
    rows = await ctx.db.select("quarry_questions", [("order", "round.asc,created_at.asc")])
    qa = [(str(r["question"]), str(r.get("answer") or "")) for r in rows]
    return qa, max((int(r["round"]) for r in rows), default=0)


async def run_understanding(ctx: JobContext, llm: Llm, deps_factory: Any = None) -> None:
    db, ev = ctx.db, ctx.events
    brief_text = await _brief_text(ctx)
    if not brief_text.strip():
        await _fail(ctx, "The brief is empty.")
        return
    qa, rounds_asked = await _answered(ctx)
    answered = [(q, a) for q, a in qa if a]

    await ev.emit("understand", "Reading your brief")
    spec = await understand_stage(llm, ctx.settings, brief_text, answered)
    if spec.use_case not in ctx.settings["enabledUseCases"]:
        await _fail(ctx, NOT_ENABLED, stop_reason="use_case_disabled")
        return
    await ev.emit("understand", f"This looks like: {spec.use_case.replace('_', ' ')}", data={"useCase": spec.use_case})
    if await db.is_cancelled():
        return
    await db.update_job({"use_case": spec.use_case, "status": "planning"})

    await ev.emit("profile", "Building the ideal customer profile")
    context = ""
    if ctx.settings["researchContextEnabled"] and deps_factory is not None:
        # Optional background research, capped (5 pages, 3 searches). Failing to get it never stops the plan.
        try:
            context = await market_context(ctx, llm, await deps_factory(ctx), spec)
            if context:
                await ev.emit("profile", "Read a little market background first")
        except CredentialError:
            await ev.emit("profile", "Skipped the market background (no search key is connected)", level="warn")
    result = await profile_stage(llm, spec, market_context=context)
    if await db.is_cancelled():
        return
    brief_id = ctx.job["brief_id"]
    await db.update(
        "quarry_briefs",
        {
            "spec": {"brief": spec.model_dump(), "icp": result.icp.model_dump(), "segments": [s.model_dump() for s in result.segments]},
            "use_case": spec.use_case,
        },
        params=[("id", f"eq.{brief_id}")],
    )

    if clarify_stage.should_ask(spec, rounds_asked):
        await ev.emit("clarify", "Checking whether anything needs your input")
        questions = await clarify_stage.clarify(llm, spec, result.icp, qa)
        if questions:
            rnd = rounds_asked + 1
            await db.insert(
                "quarry_questions",
                [{"round": rnd, "question": q.question, "options": q.options or None} for q in questions],
                returning=False,
            )
            await db.update_job({"status": "awaiting_input", "clarify_round": rnd})
            await ev.emit("clarify", f"{len(questions)} quick question{'s' if len(questions) != 1 else ''} before planning", force=True)
            return

    await ev.emit("plan", "Drafting the plan")
    plan = await build_plan(llm, ctx.settings, spec, result.icp, result.segments, answered)
    if await db.is_cancelled():  # the person cancelled while we were thinking: do not bring the job back to life
        return
    versions = await db.select("quarry_plans", [("order", "version.desc")], columns="version", limit=1)
    version = (int(versions[0]["version"]) + 1) if versions else 1
    saved = await db.insert(
        "quarry_plans",
        {"version": version, "plan": plan.model_dump(), "estimated_credits": plan.estimated_credits, "created_by": None},
    )
    await db.update_job(
        {
            "status": "awaiting_approval",
            "current_plan_id": saved[0]["id"],
            "budgets": {"pageBudget": plan.page_budget, "targetLeads": plan.target_leads},
        }
    )
    await ev.emit("plan", "Your plan is ready for review", data={"estimatedCredits": plan.estimated_credits}, force=True)
