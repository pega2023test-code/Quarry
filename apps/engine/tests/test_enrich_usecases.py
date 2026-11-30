"""Enrichment (the only source of an individual's contact details), and the decision_makers and buyer_requirements use cases."""

from typing import Any

from quarry_engine.enrich.base import EnrichedValue, EnrichmentResult, PersonQuery, enrich_record, enrichment_columns, person_query
from quarry_engine.models import ICP, Column, FieldValue, LeadRecord, Plan, Segment, SourceStrategy

from .fakes import FakeDb
from .test_extract_verify_run import ACME_TEXT, Search, Web, ctx_parts, model_for, page, run


def rec(**fields: Any) -> LeadRecord:
    return LeadRecord(
        fields={k: FieldValue(value=v, source_url="https://s.test/", evidence="e", confidence=0.8) for k, v in fields.items()}
    )


class FakeProvider:
    def __init__(self, name: str, values: dict[str, str] | None, fail: bool = False) -> None:
        self.name, self.values, self.fail, self.calls = name, values, fail, []

    async def enrich(self, person: PersonQuery, wanted: list[str]) -> EnrichmentResult | None:
        self.calls.append((person, list(wanted)))
        if self.fail:
            raise RuntimeError("provider said: key sk-abc is invalid")
        if self.values is None:
            return None
        return EnrichmentResult(
            {k: EnrichedValue(v, f"enrichment://{self.name}", 0.99) for k, v in self.values.items() if k in wanted or k == "unwanted"}
        )


# ---------- the enrichment step ----------
async def test_a_provider_fills_only_the_contact_fields_the_plan_asks_for() -> None:
    p = FakeProvider("acme-data", {"work_email": "asha@acme.example", "unwanted": "x"})
    out = await enrich_record(rec(person_name="Asha Rao", company_name="Acme"), ["work_email"], [p])
    f = out.fields["work_email"]
    assert (
        f.value == "asha@acme.example"
        and f.source_url == "enrichment://acme-data"
        and f.evidence == "Provided by acme-data"
        and f.confidence == 0.95
    )
    assert "unwanted" not in out.fields and out.fields["person_name"].value == "Asha Rao"
    assert p.calls[0][0] == PersonQuery("Asha Rao", "Acme", "")


async def test_the_next_provider_fills_what_the_first_did_not_and_a_failing_one_is_skipped() -> None:
    broken = FakeProvider("broken", None, fail=True)
    first = FakeProvider("first", {"work_email": "a@x.example"})
    second = FakeProvider("second", {"phone": "+91 98000 00000"})
    out = await enrich_record(rec(person_name="Asha Rao"), ["work_email", "phone"], [broken, first, second])
    assert out.fields["work_email"].source_url == "enrichment://first" and out.fields["phone"].source_url == "enrichment://second"
    assert second.calls[0][1] == ["phone"]  # only what was still missing
    done = await enrich_record(rec(person_name="X"), ["work_email"], [first, second])
    assert len(second.calls) == 1 and "work_email" in done.fields  # nothing left to ask the second provider


async def test_no_lookup_without_a_person_or_without_wanted_fields() -> None:
    p = FakeProvider("p", {"work_email": "a@x.example"})
    assert await enrich_record(rec(company_name="Acme"), ["work_email"], [p]) == rec(company_name="Acme")
    await enrich_record(rec(person_name="Asha"), [], [p])
    assert p.calls == [] and person_query(rec(company_name="x")) is None


def test_only_provider_columns_are_enrichment_columns() -> None:
    plan = Plan(
        use_case="decision_makers",
        summary="s",
        icp=ICP(summary="s"),
        segments=[Segment(id="a", name="A", reason="r")],
        columns=[
            Column(key="person_name", label="Name", required=True),
            Column(key="work_email", label="Email", type="email", from_enrichment=True),
        ],
        queries=["q"],
        source_strategy=SourceStrategy(approach="a"),
        page_budget=10,
        target_leads=5,
        expected_leads=3,
        estimated_credits=5,
    )
    assert enrichment_columns(plan) == ["work_email"]


# ---------- decision_makers, end to end ----------
def people_plan() -> Plan:
    return Plan(
        use_case="decision_makers",
        summary="Procurement heads at Gujarat dairies",
        icp=ICP(summary="Procurement heads"),
        segments=[Segment(id="p", name="Procurement", reason="They buy")],
        columns=[
            Column(key="person_name", label="Name", required=True),
            Column(key="job_title", label="Title", required=True),
            Column(key="company_name", label="Company", required=True),
            Column(key="work_email", label="Email", type="email", from_enrichment=True),
        ],
        queries=["procurement head dairy gujarat"],
        source_strategy=SourceStrategy(approach="team pages"),
        page_budget=10,
        target_leads=5,
        expected_leads=3,
        estimated_credits=5,
        geography=["India"],
    )


PEOPLE_URL = "https://acmedairy.example/team"
PEOPLE_TEXT = (
    "Our team. Asha Rao is Head of Procurement at Acme Dairy Pvt Ltd. Reach her at asha.rao@acmedairy.example. " + "More about us. " * 40
)


def people_extraction() -> dict[str, Any]:
    return {
        "leads": [
            {
                "fields": {
                    "person_name": {"value": "Asha Rao", "evidence": "Asha Rao is Head of Procurement", "confidence": 0.9},
                    "job_title": {"value": "Head of Procurement", "evidence": "Head of Procurement at Acme Dairy", "confidence": 0.9},
                    "company_name": {"value": "Acme Dairy Pvt Ltd", "evidence": "Acme Dairy Pvt Ltd", "confidence": 0.9},
                    "work_email": {
                        "value": "asha.rao@acmedairy.example",
                        "evidence": "asha.rao@acmedairy.example",
                        "confidence": 0.9,
                    },  # must be ignored
                }
            }
        ]
    }


async def run_people(enrichers: list[Any], mx: Any = None) -> FakeDb:
    fake = FakeDb()
    settings = ctx_parts(fake, people_plan(), use_case="decision_makers")
    web = Web({PEOPLE_URL: page(PEOPLE_URL, PEOPLE_TEXT)})
    await run(
        fake,
        Search({"procurement head dairy gujarat": [PEOPLE_URL]}),
        web,
        model_for({PEOPLE_URL: people_extraction()}),
        settings,
        mx=mx,
        enrichers=enrichers,
    )
    return fake


async def test_people_are_found_on_pages_but_their_email_comes_only_from_a_provider() -> None:
    provider = FakeProvider("acme-data", {"work_email": "asha@acmedairy.example"})
    fake = await run_people([provider])
    (lead,) = fake.tables["quarry_leads"]
    assert lead["fields"]["person_name"] == "Asha Rao" and lead["fields"]["work_email"] == "asha@acmedairy.example"
    sources = {s["field"]: s for s in fake.tables["quarry_lead_sources"]}
    assert sources["person_name"]["url"] == PEOPLE_URL
    assert sources["work_email"]["url"] == "enrichment://acme-data" and sources["work_email"]["evidence"] == "Provided by acme-data"
    assert "asha.rao@acmedairy.example" not in str(fake.tables["quarry_leads"]) + str(
        fake.tables["quarry_lead_sources"]
    )  # the scraped address never survives
    assert "enrichment_call" in {r["kind"] for r in fake.tables["quarry_cost_ledger"]}


async def test_without_a_provider_the_contact_field_stays_empty_never_scraped() -> None:
    fake = await run_people([])
    (lead,) = fake.tables["quarry_leads"]
    assert "work_email" not in lead["fields"] and lead["fields"]["person_name"] == "Asha Rao"
    assert not any("@" in str(v) for v in lead["fields"].values())


async def test_an_enriched_email_on_a_domain_that_cannot_receive_mail_is_dropped() -> None:
    async def no_mail(domain: str) -> bool:
        return False

    fake = await run_people([FakeProvider("acme-data", {"work_email": "asha@dead.example"})], mx=no_mail)
    (lead,) = fake.tables["quarry_leads"]
    assert "work_email" not in lead["fields"]


# ---------- buyer_requirements ----------
def tender_plan() -> Plan:
    return Plan(
        use_case="buyer_requirements",
        summary="Culvert repair tenders in Tamil Nadu",
        icp=ICP(summary="Small bridge and culvert repair work"),
        segments=[Segment(id="t", name="Tenders", reason="They match")],
        columns=[
            Column(key="title", label="Requirement", required=True),
            Column(key="buyer_name", label="Buyer"),
            Column(key="posted_date", label="Posted", type="date"),
        ],
        queries=["culvert repair tender tamil nadu"],
        source_strategy=SourceStrategy(approach="tender portals"),
        page_budget=10,
        target_leads=5,
        expected_leads=3,
        estimated_credits=5,
        geography=["India"],
    )


async def test_old_tenders_are_dropped_and_fresh_ones_kept_by_the_freshness_cutoff() -> None:
    fake = FakeDb()
    settings = ctx_parts(fake, tender_plan(), settings_over={"freshnessCutoffDays": 90}, use_case="buyer_requirements")
    fresh_url, old_url = "https://tenders.example/fresh", "https://tenders.example/old"
    web = Web(
        {
            fresh_url: page(
                fresh_url, "Tender: Repair of culvert at NH-45 km 12. Issued by Highways Dept. Posted 2026-11-20. " + "Details. " * 60
            ),
            old_url: page(old_url, "Tender: Repair of culvert at SH-7. Issued by PWD. Posted 2025-01-05. " + "Details. " * 60),
        }
    )

    def ext(title: str, buyer: str, posted: str, quote_title: str, quote_posted: str) -> dict[str, Any]:
        return {
            "leads": [
                {
                    "fields": {
                        "title": {"value": title, "evidence": quote_title, "confidence": 0.9},
                        "buyer_name": {"value": buyer, "evidence": f"Issued by {buyer}", "confidence": 0.9},
                        "posted_date": {"value": posted, "evidence": quote_posted, "confidence": 0.9},
                    }
                }
            ]
        }

    extractions = {
        fresh_url: ext(
            "Repair of culvert at NH-45 km 12", "Highways Dept", "2026-11-20", "Repair of culvert at NH-45 km 12", "Posted 2026-11-20"
        ),
        old_url: ext("Repair of culvert at SH-7", "PWD", "2025-01-05", "Repair of culvert at SH-7", "Posted 2025-01-05"),
    }
    await run(fake, Search({"culvert repair tender tamil nadu": [fresh_url, old_url]}), web, model_for(extractions), settings)
    titles = [l["fields"]["title"] for l in fake.tables["quarry_leads"]]
    assert titles == ["Repair of culvert at NH-45 km 12"]
    assert fake.tables["quarry_leads"][0]["fingerprint"].startswith("b:")
    _ = ACME_TEXT  # shared fixtures are imported for their helpers
