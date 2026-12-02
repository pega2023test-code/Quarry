"""Extraction rules, verification, delivery, and a whole run end to end on recorded pages (no network, scripted model)."""

import json
from datetime import date
from pathlib import Path
from typing import Any

import httpx
import pytest

from quarry_engine.config import Config
from quarry_engine.costs import CostRecorder
from quarry_engine.credentials import CredentialClient, CredentialError
from quarry_engine.db import JobDb
from quarry_engine.events import EventWriter
from quarry_engine.fetch.ladder import FetchOutcome, Page
from quarry_engine.jobctl import JobContext
from quarry_engine.llm import Completion, Llm
from quarry_engine.models import ICP, Column, FieldValue, LeadRecord, Plan, Segment, SourceStrategy
from quarry_engine.search.providers import SearchError, SearchHit
from quarry_engine.settings import DEFAULTS
from quarry_engine.stages.deliver import deliver, seen_keys
from quarry_engine.stages.extract import extract_page, is_role_mailbox
from quarry_engine.stages.run import RunDeps, make_run_handler
from quarry_engine.stages.verify import (
    Resolver,
    VerifiedLead,
    check_emails,
    entity_keys,
    is_stale,
    merge_leads,
    normalize_name,
    score_fit,
)

from .fakes import JOB_A, ORG_A, PROJ_A, FakeDb, job_row
from .test_runtime import ENV

FIX = Path(__file__).parent / "fixtures"
UA = "QuarryBot/1.0 (+https://quarry.test/bot)"
ACME = (FIX / "acme_dairy.html").read_text("utf-8")


def make_plan(**over: Any) -> Plan:
    base: dict[str, Any] = {
        "use_case": "company_leads",
        "summary": "Dairies expanding chilling capacity in Gujarat",
        "icp": ICP(summary="Regional dairies that run chilling centres", signals=["expanding capacity"]),
        "segments": [Segment(id="dairies", name="Gujarat dairies", reason="They buy coolers")],
        "columns": [
            Column(key="company_name", label="Company", required=True),
            Column(key="website", label="Website", type="url", required=True),
            Column(key="chilling_centres", label="Chilling centres", type="number"),
            Column(key="email", label="Email", type="email"),
            Column(key="contact_person", label="Contact", from_enrichment=True),
        ],
        "queries": ["dairy gujarat chilling centre"],
        "source_strategy": SourceStrategy(approach="search"),
        "page_budget": 20,
        "target_leads": 10,
        "expected_leads": 6,
        "estimated_credits": 10,
        "geography": ["India"],
    }
    return Plan(**{**base, **over})


def page(url: str, text: str, backend: str = "http") -> Page:
    return Page(url, url, backend, "T", "", text)  # type: ignore[arg-type]


ACME_TEXT = "Acme Dairy Pvt Ltd runs 14 milk chilling centres across Anand and Kheda districts in Gujarat. Write to us at info@acmedairy.example or to ramesh.patel@acmedairy.example. Visit https://www.acmedairy.example"


class Script:
    def __init__(self, fn: Any) -> None:
        self.fn, self.calls = fn, 0

    async def __call__(self, **kw: Any) -> Completion:
        self.calls += 1
        out = self.fn(kw)
        return Completion(text=out if isinstance(out, str) else json.dumps(out), input_tokens=500, output_tokens=100)


def llm_with(fn: Any) -> Llm:
    creds = CredentialClient(
        "https://api.test",
        "t",
        JOB_A,
        httpx.AsyncClient(
            transport=httpx.MockTransport(
                lambda r: httpx.Response(200, json={"provider": "anthropic", "credentials": {"apiKey": "k"}, "model": "m"})
            )
        ),
    )
    db_stub: Any = type("D", (), {"insert": staticmethod(lambda *a, **k: None)})
    return Llm(creds, CostRecorder(db_stub, DEFAULTS["unitCosts"]), dict(DEFAULTS), completer=Script(fn))


# ---------- extraction ----------
async def test_every_kept_value_has_source_evidence_and_confidence() -> None:
    reply = {
        "leads": [
            {
                "fields": {
                    "company_name": {
                        "value": "Acme Dairy Pvt Ltd",
                        "evidence": "Acme Dairy Pvt Ltd runs 14 milk chilling centres",
                        "confidence": 0.9,
                    },
                    "website": {
                        "value": "https://www.acmedairy.example",
                        "evidence": "Visit https://www.acmedairy.example",
                        "confidence": 0.99,
                    },
                    "chilling_centres": {"value": "14 centres", "evidence": "14 milk chilling centres", "confidence": 0.8},
                    "email": {"value": "info@acmedairy.example", "evidence": "Write to us at info@acmedairy.example", "confidence": 0.9},
                }
            }
        ]
    }
    leads = await extract_page(llm_with(lambda kw: reply), make_plan(), page("https://acmedairy.example/", ACME_TEXT))
    assert len(leads) == 1
    f = leads[0].fields
    assert (
        f["company_name"].source_url == "https://acmedairy.example/"
        and f["company_name"].evidence
        and 0 < f["company_name"].confidence <= 0.95
    )
    assert f["chilling_centres"].value == 14  # coerced to a number
    assert f["email"].value == "info@acmedairy.example"


async def test_values_the_page_does_not_support_are_dropped_not_kept() -> None:
    reply = {
        "leads": [
            {
                "fields": {
                    "company_name": {
                        "value": "Acme Dairy Pvt Ltd",
                        "evidence": "Acme Dairy Pvt Ltd runs 14 milk chilling centres",
                        "confidence": 0.9,
                    },
                    "website": {
                        "value": "https://www.acmedairy.example",
                        "evidence": "Visit https://www.acmedairy.example",
                        "confidence": 0.9,
                    },
                    "chilling_centres": {
                        "value": 99,
                        "evidence": "99 chilling centres worldwide",
                        "confidence": 0.9,
                    },  # evidence is made up
                    "email": {"value": "sales@acmedairy.example", "evidence": None, "confidence": 0.9},  # no evidence at all
                }
            }
        ]
    }
    (lead,) = await extract_page(llm_with(lambda kw: reply), make_plan(), page("https://acmedairy.example/", ACME_TEXT))
    assert set(lead.fields) == {"company_name", "website"}


async def test_an_individuals_contact_details_are_never_taken_from_a_page() -> None:
    reply = {
        "leads": [
            {
                "fields": {
                    "company_name": {
                        "value": "Acme Dairy Pvt Ltd",
                        "evidence": "Acme Dairy Pvt Ltd runs 14 milk chilling centres",
                        "confidence": 0.9,
                    },
                    "website": {
                        "value": "https://www.acmedairy.example",
                        "evidence": "Visit https://www.acmedairy.example",
                        "confidence": 0.9,
                    },
                    "email": {"value": "ramesh.patel@acmedairy.example", "evidence": "ramesh.patel@acmedairy.example", "confidence": 0.9},
                    "contact_person": {"value": "Ramesh Patel", "evidence": "ramesh.patel@acmedairy.example", "confidence": 0.9},
                }
            }
        ]
    }
    (lead,) = await extract_page(llm_with(lambda kw: reply), make_plan(), page("https://acmedairy.example/", ACME_TEXT))
    assert "email" not in lead.fields and "contact_person" not in lead.fields
    assert all("ramesh" not in str(v.value).lower() for v in lead.fields.values())
    assert (
        is_role_mailbox("info@x.com")
        and is_role_mailbox("Sales@x.com")
        and not is_role_mailbox("john.smith@x.com")
        and not is_role_mailbox("bad")
    )


async def test_leads_without_a_required_field_or_unknown_columns_are_dropped() -> None:
    reply = {
        "leads": [
            {
                "fields": {"company_name": {"value": "Acme Dairy Pvt Ltd", "evidence": "Acme Dairy Pvt Ltd runs 14", "confidence": 0.9}}
            },  # website missing
            {"fields": {"made_up_column": {"value": "x", "evidence": "Acme", "confidence": 0.9}}},
        ]
    }
    assert await extract_page(llm_with(lambda kw: reply), make_plan(), page("https://acmedairy.example/", ACME_TEXT)) == []


async def test_a_companys_own_website_is_accepted_from_the_page_address() -> None:
    reply = {
        "leads": [
            {
                "fields": {
                    "company_name": {"value": "Acme Dairy Pvt Ltd", "evidence": "Acme Dairy Pvt Ltd runs 14", "confidence": 0.9},
                    "website": {"value": "https://acmedairy.example", "evidence": "", "confidence": 0.9},
                }
            }
        ]
    }
    (lead,) = await extract_page(
        llm_with(lambda kw: reply),
        make_plan(),
        page("https://www.acmedairy.example/about", "Acme Dairy Pvt Ltd runs 14 milk chilling centres"),
    )
    assert lead.fields["website"].evidence == "The page's own address"


# ---------- verification ----------
def rec(**fields: Any) -> LeadRecord:
    return LeadRecord(
        fields={k: FieldValue(value=v, source_url="https://s.test/", evidence="e", confidence=0.7) for k, v in fields.items()}
    )


def test_the_same_company_seen_twice_becomes_one_lead() -> None:
    r = Resolver("company_leads")
    a, new_a = r.add(rec(company_name="Acme Dairy Pvt Ltd", website="https://www.acmedairy.example/"))
    b, new_b = r.add(rec(company_name="ACME DAIRY LIMITED", website="https://acmedairy.example", chilling_centres=14))
    c, new_c = r.add(rec(company_name="Acme Dairy", chilling_centres=3))  # same name, no website
    d, new_d = r.add(rec(company_name="Kutch Pure Dairy", website="https://kutchpure.example"))
    assert new_a and not new_b and not new_c and new_d
    assert a is b is c and a is not d
    assert "chilling_centres" in a.record.fields  # fields merged
    assert a.fingerprint == "d:acmedairy.example"
    assert r.add(rec(chilling_centres=2)) == (None, False)  # no identity at all


def test_names_and_other_use_cases_have_stable_keys() -> None:
    assert normalize_name("Acme Dairy Pvt. Ltd.") == "acme dairy" == normalize_name("ACME  DAIRY Private Limited")
    assert entity_keys(rec(person_name="Asha Rao", company_name="Acme Pvt Ltd"), "decision_makers") == ["p:asha rao|acme"]
    k1 = entity_keys(rec(title="Supply of culverts", buyer_name="PWD", posted_date="2026-11-01"), "buyer_requirements")
    k2 = entity_keys(rec(title="SUPPLY OF CULVERTS", buyer_name="pwd", posted_date="2026-11-01"), "buyer_requirements")
    assert k1 == k2 and k1[0].startswith("b:")


def test_old_dated_items_are_stale_and_undated_ones_are_not() -> None:
    today = date(2026, 12, 1)
    assert is_stale(rec(posted_date="2025-01-01"), "buyer_requirements", 365, today)
    assert not is_stale(rec(posted_date="2026-11-01"), "buyer_requirements", 365, today)
    assert not is_stale(rec(posted_date="sometime"), "buyer_requirements", 365, today)
    assert not is_stale(rec(posted_date="2020-01-01"), "company_leads", 365, today)


async def test_an_email_on_a_domain_that_cannot_receive_mail_is_dropped() -> None:
    async def mx(domain: str) -> bool:
        return domain == "good.example"

    r = await check_emails(rec(email="info@dead.example", company_name="X"), ["email"], mx)
    assert "email" not in r.fields and "company_name" in r.fields
    assert "email" in (await check_emails(rec(email="info@good.example"), ["email"], mx)).fields


def test_merge_prefers_the_more_confident_value() -> None:
    a = LeadRecord(fields={"x": FieldValue(value="low", confidence=0.2)})
    b = LeadRecord(fields={"x": FieldValue(value="high", confidence=0.9), "y": FieldValue(value=1, confidence=0.5)})
    assert merge_leads(a, b).fields["x"].value == "high" and "y" in merge_leads(a, b).fields


async def test_fit_scores_set_the_qualified_flag_from_the_threshold_and_never_guess() -> None:
    leads = [VerifiedLead(rec(company_name=n), [f"n:{n}"]) for n in ("a", "b", "c")]
    reply = {
        "scores": [{"index": 0, "score": 85, "reason": "Runs chilling centres"}, {"index": 1, "score": 40, "reason": "Too small"}]
    }  # nothing for 2
    unscored = await score_fit(llm_with(lambda kw: reply), ICP(summary="s"), "goal", leads, threshold=60)
    assert unscored == 1
    assert [(x.fit_score, x.qualified) for x in leads] == [(85, True), (40, False), (None, False)]
    assert leads[0].fit_reason == "Runs chilling centres"


# ---------- delivery ----------
async def make_db(fake: FakeDb, **job_over: Any) -> JobDb:
    fake.add("quarry_jobs", job_row(JOB_A, ORG_A, PROJ_A, **job_over))
    db, _ = await JobDb.load(fake.rest(), JOB_A)
    return db


async def test_delivery_stores_leads_sources_and_remembers_them() -> None:
    fake = FakeDb()
    db = await make_db(fake)
    lead = VerifiedLead(
        rec(company_name="Acme Dairy", website="https://acmedairy.example"), ["d:acmedairy.example", "n:acme dairy"], 88, "Good fit", True
    )
    assert await deliver(db, JOB_A, [lead]) == 1
    stored = fake.tables["quarry_leads"][0]
    assert stored["fingerprint"] == "d:acmedairy.example" and stored["fit_score"] == 88 and stored["qualified"] is True
    assert stored["fields"] == {"company_name": "Acme Dairy", "website": "https://acmedairy.example"}
    sources = fake.tables["quarry_lead_sources"]
    assert {s["field"] for s in sources} == {"company_name", "website"} and all(s["url"] and s["lead_id"] == stored["id"] for s in sources)
    assert {r["fingerprint"] for r in fake.tables["quarry_seen_leads"]} == {"d:acmedairy.example", "n:acme dairy"}
    assert await seen_keys(db, ["n:acme dairy", "d:other.example"]) == {"n:acme dairy"}
    assert await deliver(db, JOB_A, [lead]) == 0  # a repeat is ignored, not duplicated
    assert len(fake.tables["quarry_leads"]) == 1


# ---------- a whole run ----------
class Web:
    """Pages by URL, served as the ladder would. Counts reads."""

    def __init__(self, pages: dict[str, FetchOutcome]) -> None:
        self.pages, self.reads = pages, []

    async def fetch(self, url: str) -> FetchOutcome:
        self.reads.append(url)
        return self.pages[url]


class WebLadder:
    def __init__(self, web: Web) -> None:
        self.web = web

    async def fetch(self, url: str) -> Any:
        return await self.web.fetch(url)


class Search:
    name = "fake"

    def __init__(self, hits: dict[str, list[str]] | SearchError) -> None:
        self.hits = hits

    async def search(self, query: str, *, count: int = 10, country: str | None = None) -> list[SearchHit]:
        if isinstance(self.hits, SearchError):
            raise self.hits
        return [SearchHit(u, "t", "s") for u in self.hits.get(query, [])]


def acme_extraction() -> dict[str, Any]:
    return {
        "leads": [
            {
                "fields": {
                    "company_name": {
                        "value": "Acme Dairy Pvt Ltd",
                        "evidence": "Acme Dairy Pvt Ltd runs 14 milk chilling centres",
                        "confidence": 0.9,
                    },
                    "website": {
                        "value": "https://www.acmedairy.example",
                        "evidence": "Visit https://www.acmedairy.example",
                        "confidence": 0.95,
                    },
                    "chilling_centres": {"value": 14, "evidence": "14 milk chilling centres", "confidence": 0.8},
                    "email": {"value": "info@acmedairy.example", "evidence": "Write to us at info@acmedairy.example", "confidence": 0.9},
                }
            }
        ]
    }


def other_extraction(name: str, domain: str) -> dict[str, Any]:
    return {
        "leads": [
            {
                "fields": {
                    "company_name": {"value": name, "evidence": f"{name} is a dairy", "confidence": 0.8},
                    "website": {"value": f"https://{domain}", "evidence": f"site {domain}", "confidence": 0.8},
                }
            }
        ]
    }


def model_for(extractions: dict[str, dict[str, Any]], score: int = 80):  # type: ignore[no-untyped-def]
    """Routes by what the prompt asks: extraction (by page URL) or fit scoring."""

    def fn(kw: dict[str, Any]) -> Any:
        if "extract structured records" in kw["system"]:
            url = kw["user"].split("PAGE URL: ")[1].split("\n")[0]
            return extractions.get(url, {"leads": []})
        n = kw["user"].count("\n") - 3
        return {"scores": [{"index": i, "score": score if i % 2 == 0 else 30, "reason": "reason"} for i in range(max(n, 10))]}

    return fn


def ctx_parts(fake: FakeDb, plan: Plan, settings_over: dict[str, Any] | None = None, **job_over: Any) -> Any:
    settings = {**DEFAULTS, **(settings_over or {})}
    base = {
        "status": "queued",
        "use_case": "company_leads",
        "credits_reserved": 10,
        "instruction": "dairies",
        "settings_snapshot": settings,
    }
    fake.add("quarry_jobs", job_row(JOB_A, ORG_A, PROJ_A, **{**base, **job_over}))
    plan_id = "plan-1"
    fake.tables["quarry_jobs"][0]["current_plan_id"] = plan_id
    fake.add(
        "quarry_plans",
        {
            "id": plan_id,
            "job_id": JOB_A,
            "org_id": ORG_A,
            "project_id": PROJ_A,
            "version": 1,
            "plan": json.loads(plan.model_dump_json()),
            "estimated_credits": 10,
        },
    )
    return settings


async def run(
    fake: FakeDb, search: Search, web: Web, fn: Any, settings: dict[str, Any], mx: Any = None, enrichers: list[Any] | None = None
) -> None:
    db, row = await JobDb.load(fake.rest(), JOB_A)
    creds = CredentialClient(
        "https://api.test",
        "t",
        JOB_A,
        httpx.AsyncClient(
            transport=httpx.MockTransport(
                lambda r: httpx.Response(200, json={"provider": "anthropic", "credentials": {"apiKey": "k"}, "model": "m"})
            )
        ),
    )
    ctx = JobContext(
        cfg=Config.from_env(ENV),
        db=db,
        job=row,
        settings=settings,
        events=EventWriter(db, max_info_per_window=1000),
        costs=CostRecorder(db, settings["unitCosts"]),
        creds=creds,
    )

    async def always_mx(domain: str) -> bool:
        return True

    deps = RunDeps(search=search, ladder=WebLadder(web), completer=Script(fn), mx=mx or always_mx, enrichers=enrichers or [])  # type: ignore[arg-type]

    async def factory(c: JobContext) -> RunDeps:
        return deps

    await make_run_handler(factory)(ctx)


URLS = [
    "https://acmedairy.example/",
    "https://banasvalley.example/",
    "https://kutchpure.example/",
    "https://skipped.example/",
    "https://irrelevant.example/",
]
HITS = {"dairy gujarat chilling centre": URLS}


def web_for() -> Web:
    return Web(
        {
            URLS[0]: page(URLS[0], ACME_TEXT),
            URLS[1]: page(URLS[1], "Banas Valley Milk Union is a dairy. site banasvalley.example"),
            URLS[2]: page(URLS[2], "Kutch Pure Dairy is a dairy. site kutchpure.example"),
            URLS[3]: __import__("quarry_engine.fetch.ladder", fromlist=["FetchFailure"]).FetchFailure(
                URLS[3], "robots", "the site asks not to be crawled"
            ),
            URLS[4]: page(URLS[4], "Masala chai recipes " * 30),
        }
    )


EXTRACTIONS = {
    URLS[0]: acme_extraction(),
    URLS[1]: other_extraction("Banas Valley Milk Union", "banasvalley.example"),
    URLS[2]: other_extraction("Kutch Pure Dairy", "kutchpure.example"),
}


async def test_a_full_run_delivers_sourced_leads_and_settles_credits() -> None:
    fake = FakeDb()
    plan = make_plan(page_budget=20, target_leads=10)
    settings = ctx_parts(fake, plan)
    fake.rpc_result = 7
    await run(fake, Search(HITS), web_for(), model_for(EXTRACTIONS), settings)

    job = fake.tables["quarry_jobs"][0]
    assert job["status"] == "completed" and job["stop_reason"] == "sources_exhausted"
    assert (job["pages_fetched"], job["leads_found"]) == (4, 3)  # five candidates, one could not be opened: it does not use the page budget and job["leads_qualified"] >= 1
    leads = fake.tables["quarry_leads"]
    assert len(leads) == 3 and all(l["org_id"] == ORG_A and l["job_id"] == JOB_A for l in leads)
    acme = next(l for l in leads if l["fingerprint"] == "d:acmedairy.example")
    assert acme["fields"]["email"] == "info@acmedairy.example" and acme["fit_score"] is not None
    # every delivered value is traceable to a URL, with evidence
    src = [s for s in fake.tables["quarry_lead_sources"] if s["lead_id"] == acme["id"]]
    assert {s["field"] for s in src} >= {"company_name", "website", "email", "chilling_centres"}
    assert all(s["url"] == URLS[0] and s["evidence"] and 0 < s["confidence"] <= 0.95 for s in src)
    # credits: billed for qualified leads only, then settled once
    qualified = job["leads_qualified"]
    assert fake.rpcs == [("settle_quarry_credits", {"p_job": JOB_A, "p_used": max(qualified, 5)})]
    # failures are recorded with reasons; costs were written to the ledger
    events = fake.tables["quarry_job_events"]
    assert any(e["data"] and e["data"].get("reason") == "robots" for e in events)
    assert any(e["data"] and e["data"].get("reason") == "irrelevant" for e in events)
    kinds = {r["kind"] for r in fake.tables["quarry_cost_ledger"]}
    assert {"search_call", "page_fetch", "llm_input_tokens", "llm_output_tokens"} <= kinds
    assert events[-1]["stage"] == "done"


async def test_the_page_budget_stops_the_run_and_says_why() -> None:
    fake = FakeDb()
    settings = ctx_parts(fake, make_plan(page_budget=2, target_leads=10))
    web = web_for()
    await run(fake, Search(HITS), web, model_for(EXTRACTIONS), settings)
    job = fake.tables["quarry_jobs"][0]
    assert job["stop_reason"] == "page_budget" and job["pages_fetched"] == 2 and len(web.reads) == 2


async def test_the_lead_target_stops_the_run_and_never_over_delivers_qualified_leads() -> None:
    fake = FakeDb()
    settings = ctx_parts(fake, make_plan(page_budget=20, target_leads=1), credits_reserved=5)
    await run(fake, Search(HITS), web_for(), model_for(EXTRACTIONS, score=90), settings)
    job = fake.tables["quarry_jobs"][0]
    assert job["stop_reason"] == "target_reached" and job["leads_qualified"] == 1
    assert sum(1 for l in fake.tables["quarry_leads"] if l["qualified"]) == 1


async def test_credits_reserved_cap_the_billable_leads() -> None:
    fake = FakeDb()
    # 2 credits reserved at 1 credit per lead: at most 2 qualified leads can be delivered, whatever the target says.
    settings = ctx_parts(fake, make_plan(page_budget=20, target_leads=10), settings_over={"minCreditsPerJob": 0}, credits_reserved=2)
    await run(fake, Search(HITS), web_for(), model_for(EXTRACTIONS, score=90), settings)
    job = fake.tables["quarry_jobs"][0]
    assert job["stop_reason"] == "credit_limit" and job["leads_qualified"] == 2
    assert fake.rpcs[0][1]["p_used"] == 2


async def test_cancelling_keeps_what_was_found_and_settles_credits() -> None:
    fake = FakeDb()
    settings = ctx_parts(fake, make_plan(page_budget=20, target_leads=10))
    web = web_for()
    state = {"n": 0}
    inner = model_for(EXTRACTIONS)

    def fn(kw: dict[str, Any]) -> Any:
        if "extract structured records" in kw["system"]:
            state["n"] += 1
            if state["n"] == 2:  # the person presses Cancel while the first batch is being read
                fake.tables["quarry_jobs"][0]["cancel_requested"] = True
        return inner(kw)

    await run(fake, Search(HITS), web, fn, settings)
    job = fake.tables["quarry_jobs"][0]
    assert job["status"] == "cancelled" and job["stop_reason"] == "cancelled"
    assert len(fake.tables["quarry_leads"]) >= 1  # partial results kept
    assert len(web.reads) < 5 and fake.rpcs and fake.rpcs[0][0] == "settle_quarry_credits"


async def test_the_time_limit_gives_a_partial_result() -> None:
    fake = FakeDb()
    settings = ctx_parts(fake, make_plan(), settings_over={"maxJobMinutes": 0})
    await run(fake, Search(HITS), web_for(), model_for(EXTRACTIONS), settings)
    job = fake.tables["quarry_jobs"][0]
    assert job["status"] == "partial" and job["stop_reason"] == "time_limit"


async def test_leads_the_project_already_has_are_skipped() -> None:
    fake = FakeDb()
    settings = ctx_parts(fake, make_plan())
    fake.add("quarry_seen_leads", {"org_id": ORG_A, "project_id": PROJ_A, "fingerprint": "d:acmedairy.example"})
    await run(fake, Search(HITS), web_for(), model_for(EXTRACTIONS), settings)
    assert {l["fingerprint"] for l in fake.tables["quarry_leads"]} == {"d:banasvalley.example", "d:kutchpure.example"}
    assert any("already have" in e["message"] for e in fake.tables["quarry_job_events"])


async def test_a_search_that_fails_before_anything_is_found_fails_in_plain_words() -> None:
    fake = FakeDb()
    settings = ctx_parts(fake, make_plan(), credits_reserved=10)
    await run(fake, Search(SearchError("The Serper account is out of credit.", fatal=True)), web_for(), model_for(EXTRACTIONS), settings)
    job = fake.tables["quarry_jobs"][0]
    assert job["status"] == "failed" and job["error_message"] == "The Serper account is out of credit."
    assert fake.rpcs == [("settle_quarry_credits", {"p_job": JOB_A, "p_used": 0})]  # nothing was done, nothing is charged


async def test_an_email_on_a_dead_domain_is_not_delivered() -> None:
    fake = FakeDb()
    settings = ctx_parts(fake, make_plan())

    async def no_mail(domain: str) -> bool:
        return False

    await run(fake, Search(HITS), web_for(), model_for(EXTRACTIONS), settings, mx=no_mail)
    acme = next(l for l in fake.tables["quarry_leads"] if l["fingerprint"] == "d:acmedairy.example")
    assert "email" not in acme["fields"]
    assert not any(s["field"] == "email" for s in fake.tables["quarry_lead_sources"])


async def test_a_run_never_reads_another_organizations_rows() -> None:
    fake = FakeDb()
    settings = ctx_parts(fake, make_plan())
    other = "50000000-0000-0000-0000-0000000000b1"
    fake.add("quarry_seen_leads", {"org_id": other, "project_id": other, "fingerprint": "d:kutchpure.example"})
    await run(fake, Search(HITS), web_for(), model_for(EXTRACTIONS), settings)
    assert "d:kutchpure.example" in {l["fingerprint"] for l in fake.tables["quarry_leads"]}  # another project's memory is not ours
    for method, path, params, _body in fake.calls:
        if path.startswith("quarry_") and path not in ("quarry_jobs",) and method == "GET":
            assert ("org_id", f"eq.{ORG_A}") in params, path


# ---------- found by the security review ----------
async def test_the_run_is_claimed_as_running_before_any_key_is_requested() -> None:
    fake = FakeDb()
    settings = ctx_parts(fake, make_plan())
    seen: list[str] = []
    db, row = await JobDb.load(fake.rest(), JOB_A)
    creds = CredentialClient(
        "https://api.test",
        "t",
        JOB_A,
        httpx.AsyncClient(
            transport=httpx.MockTransport(
                lambda r: httpx.Response(200, json={"provider": "a", "credentials": {"apiKey": "k"}, "model": "m"})
            )
        ),
    )
    ctx = JobContext(
        cfg=Config.from_env(ENV),
        db=db,
        job=row,
        settings=settings,
        events=EventWriter(db),
        costs=CostRecorder(db, settings["unitCosts"]),
        creds=creds,
    )

    async def factory(c: JobContext) -> RunDeps:
        seen.append(fake.tables["quarry_jobs"][0]["status"])  # what the credentials endpoint would see
        raise CredentialError("stop here")

    await make_run_handler(factory)(ctx)
    assert seen == ["running"]


async def test_a_job_cancelled_before_it_started_is_not_run_or_revived() -> None:
    fake = FakeDb()
    settings = ctx_parts(fake, make_plan(), status="cancelled")
    called: list[int] = []
    db, row = await JobDb.load(fake.rest(), JOB_A)
    creds = CredentialClient("https://api.test", "t", JOB_A, httpx.AsyncClient())
    ctx = JobContext(
        cfg=Config.from_env(ENV),
        db=db,
        job=row,
        settings=settings,
        events=EventWriter(db),
        costs=CostRecorder(db, settings["unitCosts"]),
        creds=creds,
    )

    async def factory(c: JobContext) -> RunDeps:
        called.append(1)
        raise AssertionError("must not run")

    await make_run_handler(factory)(ctx)
    assert called == [] and fake.tables["quarry_jobs"][0]["status"] == "cancelled"


async def test_a_genuine_quote_cannot_be_paired_with_a_different_value() -> None:
    reply = {
        "leads": [
            {
                "fields": {
                    "company_name": {
                        "value": "Acme Dairy Pvt Ltd",
                        "evidence": "Acme Dairy Pvt Ltd runs 14 milk chilling centres",
                        "confidence": 0.9,
                    },
                    "website": {
                        "value": "https://www.acmedairy.example",
                        "evidence": "Visit https://www.acmedairy.example",
                        "confidence": 0.9,
                    },
                    "chilling_centres": {
                        "value": 900,
                        "evidence": "14 milk chilling centres",
                        "confidence": 0.9,
                    },  # real quote, wrong number
                    "email": {
                        "value": "sales@elsewhere.example",
                        "evidence": "Write to us at info@acmedairy.example",
                        "confidence": 0.9,
                    },  # real quote, other address
                }
            }
        ]
    }
    (lead,) = await extract_page(llm_with(lambda kw: reply), make_plan(), page("https://acmedairy.example/", ACME_TEXT))
    assert set(lead.fields) == {"company_name", "website"}


def test_operator_unit_costs_come_from_the_live_settings_not_the_stored_snapshot() -> None:
    from quarry_engine.stages.run import frozen_settings

    ctx: Any = type("C", (), {})()
    ctx.job = {"settings_snapshot": {"maxPagesPerJob": 7}}  # no unitCosts: customers can read this column
    ctx.settings = {**DEFAULTS, "unitCosts": {**DEFAULTS["unitCosts"], "pageFetch": 0.5}}
    out = frozen_settings(ctx)
    assert out["maxPagesPerJob"] == 7 and out["unitCosts"]["pageFetch"] == 0.5


# ---------- answers that are cut off ----------
def _lead(name: str) -> dict[str, Any]:
    return {"fields": {"company_name": {"value": name, "evidence": name, "confidence": 0.9}}}


async def test_a_cut_off_answer_keeps_the_complete_leads() -> None:
    text = "Acme Dairy and Bravo Foods and Cedar Milk are all listed here."
    whole = json.dumps({"leads": [_lead("Acme Dairy"), _lead("Bravo Foods"), _lead("Cedar Milk")]})
    cut = whole[: whole.index("Cedar") + 6]  # stops in the middle of the third lead
    llm = llm_with(lambda kw: cut)
    leads = await extract_page(llm, make_plan(columns=[Column(key="company_name", label="Company", required=True)]), page("https://x.test/list", text))
    assert [lead.fields["company_name"].value for lead in leads] == ["Acme Dairy", "Bravo Foods"]


def test_salvage_keeps_what_is_whole_and_refuses_nothing() -> None:
    from quarry_engine.llm import salvage_truncated_json

    assert salvage_truncated_json('{"leads": [{"a": 1}, {"a": 2}, {"a": "unfini') == {"leads": [{"a": 1}, {"a": 2}]}
    # nothing inside the half-written second lead closed, so only the first, whole lead is kept
    assert salvage_truncated_json('{"leads": [{"fields": {"n": {"value": "x"}}}, {"fields": {"n": {"va') == {"leads": [{"fields": {"n": {"value": "x"}}}]}
    with pytest.raises(json.JSONDecodeError):
        salvage_truncated_json('{"leads": [{"a": "unfini')
    with pytest.raises(json.JSONDecodeError):
        salvage_truncated_json("no json at all")
