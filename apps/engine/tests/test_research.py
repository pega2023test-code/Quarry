"""General research: a written answer where every statement is tied to a numbered source the engine actually read."""

from typing import Any

from quarry_engine.models import ICP, BriefSpec, Column, FieldValue, LeadRecord, Plan, Segment, SourceStrategy
from quarry_engine.stages.planning import make_understand_handler
from quarry_engine.stages.research import NOT_ENOUGH, clean_markers, synthesize_answer
from quarry_engine.stages.verify import VerifiedLead

from .fakes import FakeDb
from .test_extract_verify_run import Script, Search, Web, ctx_parts, llm_with, model_for, page, run
from .test_planning import PLAN, PROFILE, SPEC, make_ctx


def finding(text: str, url: str, quote: str, score: int, qualified: bool = True) -> VerifiedLead:
    rec = LeadRecord(fields={"finding": FieldValue(value=text, source_url=url, evidence=quote, confidence=0.9)})
    return VerifiedLead(rec, [f"r:{text[:8]}"], score, "relevant", qualified)


def test_citation_numbers_that_do_not_exist_are_removed() -> None:
    clean, used = clean_markers("Milk is chilled at 4C [1]. Capacity is rising [3][7]. Also [2] and [1] again.", 3)
    assert clean == "Milk is chilled at 4C [1]. Capacity is rising [3]. Also [2] and [1] again."
    assert used == [1, 3, 2]
    assert clean_markers("No citations here.", 3) == ("No citations here.", [])


async def test_the_answer_cites_only_real_findings_and_carries_their_quotes() -> None:
    findings = [
        finding("Bulk milk must be cooled to 4C within 2 hours", "https://fssai.example/a", "cooled to 4C within two hours", 90),
        finding("India produces about 230 million tonnes of milk", "https://dairy.example/b", "230 million tonnes", 80),
        finding("An irrelevant aside", "https://x.example/c", "aside", 20, qualified=False),
    ]
    prompts: list[str] = []

    def fn(kw: dict[str, Any]) -> Any:
        prompts.append(kw["user"])
        return {
            "answer": "Milk must be cooled to 4C within 2 hours [1]. India produces about 230 million tonnes [2][9].",
            "caveats": ["Figures are annual."],
        }

    result = await synthesize_answer(llm_with(fn), "How fast must milk be chilled in India?", findings)
    assert result["answer"] == "Milk must be cooled to 4C within 2 hours [1]. India produces about 230 million tonnes [2]."
    assert result["citations"] == [
        {"n": 1, "url": "https://fssai.example/a", "quote": "cooled to 4C within two hours"},
        {"n": 2, "url": "https://dairy.example/b", "quote": "230 million tonnes"},
    ]
    assert "An irrelevant aside" not in prompts[0]  # findings that did not qualify are not evidence
    assert result["caveats"] == ["Figures are annual."]


async def test_with_no_evidence_it_says_so_without_asking_the_model_to_make_something_up() -> None:
    called: list[int] = []
    result = await synthesize_answer(
        llm_with(lambda kw: called.append(1) or {"answer": "made up [1]"}), "q", [finding("x", "https://x/", "x", 10, qualified=False)]
    )
    assert result["answer"] == NOT_ENOUGH and result["citations"] == [] and called == []


async def test_an_answer_that_cites_nothing_is_flagged_not_trusted() -> None:
    result = await synthesize_answer(
        llm_with(lambda kw: {"answer": "Milk is chilled quickly.", "caveats": []}), "q", [finding("a", "https://a/", "a", 80)]
    )
    assert result["citations"] == [] and any("could not be tied" in c for c in result["caveats"])


async def test_a_model_failure_is_plain_words_and_does_not_raise() -> None:
    result = await synthesize_answer(llm_with(lambda kw: "not json"), "q", [finding("a", "https://a/", "a", 80)])
    assert result["answer"] == "" and result["error"] is True and "could not use" in result["caveats"][0]


# ---------- a research job end to end ----------
def research_plan() -> Plan:
    return Plan(
        use_case="general_research",
        summary="How fast must milk be chilled after milking in India?",
        icp=ICP(summary="Authoritative statements on milk chilling"),
        segments=[Segment(id="r", name="Rules", reason="They answer it")],
        columns=[Column(key="finding", label="Finding", required=True)],
        queries=["milk chilling time after milking India"],
        source_strategy=SourceStrategy(approach="official sources"),
        page_budget=10,
        target_leads=5,
        expected_leads=3,
        estimated_credits=5,
        geography=["India"],
    )


URL1, URL2 = "https://fssai.example/rules", "https://dairy.example/guide"
TEXT1 = "Under the code, bulk milk must be cooled to 4C within two hours of milking at collection centres. " + "Background. " * 50
TEXT2 = "Industry guidance says chilling within three hours is acceptable for small producers. " + "Background. " * 50


async def test_a_research_job_stores_the_cited_answer_and_the_evidence_it_rests_on() -> None:
    fake = FakeDb()
    settings = ctx_parts(
        fake, research_plan(), use_case="general_research", instruction="How fast must milk be chilled after milking in India?"
    )
    web = Web({URL1: page(URL1, TEXT1), URL2: page(URL2, TEXT2)})
    extractions = {
        URL1: {
            "leads": [
                {
                    "fields": {
                        "finding": {
                            "value": "Bulk milk must be cooled to 4C within two hours",
                            "evidence": "bulk milk must be cooled to 4C within two hours of milking",
                            "confidence": 0.9,
                        }
                    }
                }
            ]
        },
        URL2: {
            "leads": [
                {
                    "fields": {
                        "finding": {
                            "value": "Chilling within three hours is acceptable for small producers",
                            "evidence": "chilling within three hours is acceptable for small producers",
                            "confidence": 0.8,
                        }
                    }
                }
            ]
        },
    }
    inner = model_for(extractions, score=85)

    def fn(kw: dict[str, Any]) -> Any:
        if "write the answer to a research question" in kw["system"]:
            return {
                "answer": "Large collection centres must cool milk to 4C within two hours [1]; small producers may take three hours [2].",
                "caveats": ["Rules differ by scale."],
            }
        if "judge how well each candidate fits" in kw["system"]:
            return {"scores": [{"index": i, "score": 85, "reason": "answers the question"} for i in range(10)]}
        return inner(kw)

    await run(fake, Search({"milk chilling time after milking India": [URL1, URL2]}), web, fn, settings)
    job = fake.tables["quarry_jobs"][0]
    assert job["status"] == "completed"
    result = job["result"]
    assert [c["n"] for c in result["citations"]] == [1, 2] and {c["url"] for c in result["citations"]} == {URL1, URL2}
    assert all(c["quote"] for c in result["citations"])
    assert result["caveats"] == ["Rules differ by scale."]
    # The evidence is stored as findings with their sources, like any other result.
    assert len(fake.tables["quarry_leads"]) == 2 and {s["url"] for s in fake.tables["quarry_lead_sources"]} == {URL1, URL2}


async def test_a_cancelled_research_job_writes_no_answer() -> None:
    fake = FakeDb()
    settings = ctx_parts(fake, research_plan(), use_case="general_research", cancel_requested=True)
    await run(fake, Search({"milk chilling time after milking India": [URL1]}), Web({URL1: page(URL1, TEXT1)}), model_for({}), settings)
    assert "result" not in fake.tables["quarry_jobs"][0] and fake.tables["quarry_jobs"][0]["status"] == "cancelled"


# ---------- optional market background while profiling ----------
async def test_market_background_is_read_only_when_the_setting_allows_and_is_capped() -> None:
    from quarry_engine.search.providers import SearchHit

    class CountingSearch(Search):
        def __init__(self) -> None:
            super().__init__({})
            self.queries: list[str] = []

        async def search(self, query: str, *, count: int = 10, country: str | None = None) -> list[SearchHit]:
            self.queries.append(query)
            return [SearchHit(f"https://news.example/{i}-{len(self.queries)}", "t", "s") for i in range(10)]

    seen_prompts: list[str] = []

    for enabled in (False, True):
        fake = FakeDb()
        ctx = await make_ctx(fake)
        ctx.settings = {**ctx.settings, "researchContextEnabled": enabled}
        search = CountingSearch()
        web = Web({})

        class AnyWeb:
            async def fetch(self, url: str) -> Any:
                return page(url, "Dairy market note. " * 40)

        from quarry_engine.stages.run import RunDeps

        async def factory(c: Any, s: CountingSearch = search) -> RunDeps:
            return RunDeps(search=s, ladder=AnyWeb())  # type: ignore[arg-type]

        def reply(kw: dict[str, Any]) -> Any:
            seen_prompts.append(kw["user"])
            if "Summarise the background" in kw["system"]:
                return {"summary": "Dairy cooperatives dominate collection."}
            return (
                {
                    "use_case": "company_leads",
                    "user_profile": "",
                    "offer": "",
                    "goal": "dairy equipment",
                    "geography": [],
                    "filters": [],
                    "exclusions": [],
                    "unknowns": [],
                }
                if "intake analyst" in kw["system"]
                else (PROFILE if "market analyst" in kw["system"] else PLAN)
            )

        _ = (web, SPEC)
        await make_understand_handler(Script(reply), deps_factory=factory)(ctx)
        assert fake.tables["quarry_jobs"][0]["status"] == "awaiting_approval"
        if enabled:
            assert 0 < len(search.queries) <= 3  # capped
            assert any("MARKET CONTEXT" in p and "Dairy cooperatives dominate collection." in p for p in seen_prompts)
            assert (
                sum(1 for r in fake.tables["quarry_cost_ledger"] if r["kind"] == "page_fetch") <= 5
                if "quarry_cost_ledger" in fake.tables
                else True
            )
        else:
            assert search.queries == []
    _ = BriefSpec
