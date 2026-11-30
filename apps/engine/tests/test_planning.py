"""Understand -> profile -> clarify -> plan, with the language model scripted (no network)."""

import json
from pathlib import Path
from typing import Any

import httpx
import pytest

from quarry_engine.config import Config
from quarry_engine.costs import CostRecorder
from quarry_engine.credentials import CredentialClient
from quarry_engine.db import JobDb
from quarry_engine.estimate import LEADS_PER_PAGE, estimate_plan
from quarry_engine.events import EventWriter
from quarry_engine.jobctl import JobContext
from quarry_engine.llm import Completion, LlmError, extract_json, litellm_model_id
from quarry_engine.models import ICP, BriefSpec, Column, PlanDraft, SourceStrategy
from quarry_engine.settings import DEFAULTS
from quarry_engine.stages.clarify import should_ask
from quarry_engine.stages.plan import clean_queries, finish_columns
from quarry_engine.stages.planning import NOT_ENABLED, make_understand_handler

from .fakes import JOB_A, ORG_A, PROJ_A, FakeDb, job_row
from .test_runtime import ENV

ESTIMATES = json.loads((Path(__file__).resolve().parents[3] / "shared" / "quarry-estimate-fixtures.json").read_text("utf-8"))


# ---------- estimate (shared fixtures) ----------
def test_same_leads_per_page_as_the_shared_fixture() -> None:
    assert LEADS_PER_PAGE == ESTIMATES["leadsPerPage"]


@pytest.mark.parametrize("case", ESTIMATES["cases"], ids=[c["name"] for c in ESTIMATES["cases"]])
def test_estimate_matches_the_shared_fixture(case: dict) -> None:
    e = estimate_plan({**DEFAULTS, **case["settings"]}, case["input"].get("pageBudget"), case["input"].get("targetLeads"))
    assert {
        "pages": e.pages,
        "targetLeads": e.target_leads,
        "expectedLeads": e.expected_leads,
        "estimatedCredits": e.estimated_credits,
    } == case["expect"]


# ---------- llm helpers ----------
def test_json_is_found_inside_fences_and_sentences() -> None:
    assert extract_json('```json\n{"a": 1}\n```') == {"a": 1}
    assert extract_json('Sure! Here you go: {"a": {"b": 2}} Hope that helps') == {"a": {"b": 2}}
    with pytest.raises(json.JSONDecodeError):
        extract_json("no json here")


def test_model_ids_for_litellm() -> None:
    assert litellm_model_id("anthropic", "claude-x") == "anthropic/claude-x"
    assert litellm_model_id("openrouter", "anthropic/claude-x") == "openrouter/anthropic/claude-x"
    assert litellm_model_id("openai", "openai/gpt-x") == "openai/gpt-x"
    with pytest.raises(LlmError):
        litellm_model_id("mystery", "m")


# ---------- scripted model ----------
class Script:
    """Answers each call with the next canned reply; records what it was asked."""

    def __init__(self, replies: list[Any]) -> None:
        self.replies = list(replies)
        self.calls: list[dict[str, Any]] = []

    async def __call__(self, **kw: Any) -> Completion:
        self.calls.append(kw)
        reply = self.replies.pop(0)
        if isinstance(reply, Exception):
            raise reply
        text = reply if isinstance(reply, str) else json.dumps(reply)
        return Completion(text=text, input_tokens=1000, output_tokens=200)


SPEC = {
    "use_case": "company_leads",
    "user_profile": "A dairy equipment maker",
    "offer": "milk chillers",
    "goal": "find distributors",
    "geography": [],
    "filters": [],
    "exclusions": [],
    "unknowns": [],
}
PROFILE = {
    "icp": {
        "summary": "Regional dairy cooperatives",
        "industries": ["dairy"],
        "company_size": "50-500",
        "geography": ["India"],
        "buyer_roles": ["Procurement head"],
        "signals": ["runs chilling centres"],
        "exclusions": [],
    },
    "segments": [
        {"id": "Dairy Co-ops!", "name": "Dairy cooperatives", "reason": "They buy chillers in bulk"},
        {"id": "dairy co-ops!", "name": "Private dairies", "reason": "Expanding capacity"},
    ],
}
PLAN = {
    "summary": "We will search dairy cooperatives in India.",
    "columns": [
        {"key": "company_name", "label": "Company"},
        {"key": "chilling_capacity", "label": "Capacity", "type": "number", "description": "Litres per day"},
    ],
    "queries": ["dairy cooperatives India milk chilling centre", "dairy cooperatives India milk chilling centre", "  amul  union list  "],
    "source_strategy": {
        "approach": "Directories first",
        "source_types": ["directories"],
        "directories": [],
        "include_domains": [],
        "exclude_domains": [],
        "notes": "",
    },
    "assumptions": ["Chillers are bought per centre"],
}


def credential_client() -> CredentialClient:
    def handler(req: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200, json={"provider": "anthropic", "source": "org", "credentials": {"apiKey": "sk-secret"}, "model": "claude-x"}
        )

    return CredentialClient("https://api.test", "t", JOB_A, httpx.AsyncClient(transport=httpx.MockTransport(handler)))


async def make_ctx(fake: FakeDb, settings: dict[str, Any] | None = None, **job_over: Any) -> JobContext:
    fake.add("quarry_jobs", job_row(JOB_A, ORG_A, PROJ_A, **{"status": "understanding", "instruction": None, **job_over}))
    fake.add(
        "quarry_briefs",
        {
            "id": fake.tables["quarry_jobs"][0]["brief_id"],
            "org_id": ORG_A,
            "project_id": PROJ_A,
            "text": "I make milk chillers; find me dairy distributors",
        },
    )
    db, row = await JobDb.load(fake.rest(), JOB_A)
    s = settings or dict(DEFAULTS)
    return JobContext(
        cfg=Config.from_env(ENV),
        db=db,
        job=row,
        settings=s,
        events=EventWriter(db),
        costs=CostRecorder(db, s["unitCosts"]),
        creds=credential_client(),
    )


async def test_a_clear_brief_goes_straight_to_a_plan_awaiting_approval() -> None:
    fake = FakeDb()
    ctx = await make_ctx(fake)
    script = Script([SPEC, PROFILE, PLAN])
    await make_understand_handler(script)(ctx)

    job = fake.tables["quarry_jobs"][0]
    assert job["status"] == "awaiting_approval" and job["use_case"] == "company_leads"
    plan_row = fake.tables["quarry_plans"][0]
    assert plan_row["version"] == 1 and job["current_plan_id"] == plan_row["id"]
    plan = plan_row["plan"]
    # Geography fell back to the default; queries are cleaned; numbers come from the settings, not the model.
    assert plan["geography"] == ["India"]
    assert plan["queries"] == ["dairy cooperatives India milk chilling centre", "amul union list"]
    assert (plan["page_budget"], plan["target_leads"], plan["estimated_credits"]) == (100, 100, 100)
    assert plan_row["estimated_credits"] == 100
    assert [c["key"] for c in plan["columns"]][:2] == ["company_name", "website"]  # required columns come first, no duplicates
    assert [s["id"] for s in plan["segments"]] == ["dairy-co-ops", "dairy-co-ops-2"] and all(s["accepted"] for s in plan["segments"])
    # The brief now holds the structured understanding.
    assert fake.tables["quarry_briefs"][0]["spec"]["icp"]["summary"] == "Regional dairy cooperatives"
    assert fake.tables["quarry_briefs"][0]["use_case"] == "company_leads"
    # Costs were recorded; the key never appears anywhere stored.
    await ctx.costs.flush()
    assert {r["kind"] for r in fake.tables["quarry_cost_ledger"]} == {"llm_input_tokens", "llm_output_tokens"}
    assert "sk-secret" not in json.dumps(fake.tables)
    assert all("sk-secret" not in json.dumps(c["system"]) + json.dumps(c["user"]) for c in script.calls)


async def test_open_questions_pause_the_job_for_input_at_most_three() -> None:
    fake = FakeDb()
    ctx = await make_ctx(fake)
    questions = {"questions": [{"question": f"Q{i}?", "why": "changes regions", "options": ["a", "b"]} for i in range(5)]}
    await make_understand_handler(Script([{**SPEC, "unknowns": ["target size"]}, PROFILE, questions]))(ctx)
    job = fake.tables["quarry_jobs"][0]
    assert job["status"] == "awaiting_input" and job["clarify_round"] == 1
    assert len(fake.tables["quarry_questions"]) == 3  # the model returned 5: the first three (most important) are kept


async def test_after_answers_the_plan_is_made_and_no_third_round_is_asked() -> None:
    fake = FakeDb()
    ctx = await make_ctx(fake, clarify_round=1)
    qid = "q1"
    fake.add(
        "quarry_questions",
        {
            "id": qid,
            "job_id": JOB_A,
            "org_id": ORG_A,
            "project_id": PROJ_A,
            "round": 1,
            "question": "Which region?",
            "answer": "Only Gujarat",
        },
    )
    script = Script([{**SPEC, "unknowns": ["region"]}, PROFILE, {"questions": []}, PLAN])
    await make_understand_handler(script)(ctx)
    assert fake.tables["quarry_jobs"][0]["status"] == "awaiting_approval"
    assert "Only Gujarat" in script.calls[0]["user"]  # the answer reaches the model


async def test_round_two_is_the_last() -> None:
    fake = FakeDb()
    ctx = await make_ctx(fake)
    for rnd in (1, 2):
        fake.add(
            "quarry_questions",
            {"job_id": JOB_A, "org_id": ORG_A, "project_id": PROJ_A, "round": rnd, "question": f"R{rnd}?", "answer": "ok"},
        )
    script = Script([{**SPEC, "unknowns": ["still open"]}, PROFILE, PLAN])
    await make_understand_handler(script)(ctx)
    assert fake.tables["quarry_jobs"][0]["status"] == "awaiting_approval"
    assert len(script.calls) == 3  # understand, profile, plan: the model was not even asked to clarify


def test_nothing_unknown_means_no_clarify_call() -> None:
    spec = BriefSpec(use_case="company_leads")
    assert should_ask(spec, 0) is False
    assert should_ask(spec.model_copy(update={"unknowns": ["x"]}), 0) is True
    assert should_ask(spec.model_copy(update={"unknowns": ["x"]}), 2) is False


async def test_a_use_case_the_plan_does_not_allow_stops_with_plain_words() -> None:
    fake = FakeDb()
    s = {**DEFAULTS, "enabledUseCases": ["company_leads"]}
    ctx = await make_ctx(fake, settings=s)
    await make_understand_handler(Script([{**SPEC, "use_case": "decision_makers"}]))(ctx)
    job = fake.tables["quarry_jobs"][0]
    assert job["status"] == "failed" and job["error_message"] == NOT_ENABLED and "quarry_plans" not in fake.tables


async def test_a_model_that_keeps_answering_badly_fails_cleanly_without_leaking() -> None:
    fake = FakeDb()
    ctx = await make_ctx(fake)
    await make_understand_handler(Script(["not json", '{"use_case": "nonsense"}', "{}"]))(ctx)
    job = fake.tables["quarry_jobs"][0]
    assert job["status"] == "failed" and "could not use" in job["error_message"]
    assert "nonsense" not in job["error_message"] and "pydantic" not in job["error_message"].lower()


async def test_a_provider_failure_is_plain_words() -> None:
    fake = FakeDb()
    ctx = await make_ctx(fake)
    await make_understand_handler(Script([RuntimeError("401 invalid x-api-key sk-secret")]))(ctx)
    job = fake.tables["quarry_jobs"][0]
    assert job["status"] == "failed" and "sk-secret" not in json.dumps(fake.tables)


async def test_a_missing_ai_key_says_so() -> None:
    fake = FakeDb()
    ctx = await make_ctx(fake)
    ctx.creds = CredentialClient(
        "https://api.test", "t", JOB_A, httpx.AsyncClient(transport=httpx.MockTransport(lambda r: httpx.Response(404)))
    )
    await make_understand_handler(Script([]))(ctx)
    assert "No AI key is connected" in fake.tables["quarry_jobs"][0]["error_message"]


async def test_replanning_creates_the_next_version() -> None:
    fake = FakeDb()
    ctx = await make_ctx(fake)
    fake.add(
        "quarry_plans",
        {"id": "old", "job_id": JOB_A, "org_id": ORG_A, "project_id": PROJ_A, "version": 3, "plan": {}, "estimated_credits": 1},
    )
    await make_understand_handler(Script([SPEC, PROFILE, PLAN]))(ctx)
    assert sorted(p["version"] for p in fake.tables["quarry_plans"]) == [3, 4]


# ---------- plan helpers ----------
def test_required_columns_lead_and_a_persons_contact_fields_are_enrichment_only() -> None:
    cols = [
        Column(key="work_email", label="Email", type="email"),
        Column(key="company_name", label="Company"),
        Column(key="industry", label="Industry"),
    ]
    out = finish_columns("decision_makers", cols)
    assert [c.key for c in out][:3] == ["person_name", "job_title", "company_name"]
    assert next(c for c in out if c.key == "work_email").from_enrichment is True
    assert next(c for c in out if c.key == "industry").from_enrichment is False
    assert all(not c.from_enrichment for c in finish_columns("company_leads", cols))


def test_queries_are_trimmed_deduplicated_and_capped() -> None:
    assert clean_queries([" a  b ", "A B", "x", "valid query"]) == ["a b", "valid query"]
    assert len(clean_queries([f"query number {i}" for i in range(50)])) == 20


def test_plan_models_reject_bad_columns() -> None:
    with pytest.raises(ValueError):
        Column(key="Bad Key", label="x")
    with pytest.raises(ValueError):
        PlanDraft(summary="s", columns=[], queries=["q"], source_strategy=SourceStrategy(approach="a"))
    assert ICP(summary="s").industries == []


async def test_a_job_cancelled_while_planning_stays_cancelled() -> None:
    fake = FakeDb()
    ctx = await make_ctx(fake, cancel_requested=True, status="cancelled")
    await make_understand_handler(Script([SPEC, PROFILE, PLAN]))(ctx)
    assert fake.tables["quarry_jobs"][0]["status"] == "cancelled" and "quarry_plans" not in fake.tables
