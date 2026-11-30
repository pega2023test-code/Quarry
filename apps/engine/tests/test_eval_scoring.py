import json
from pathlib import Path

import pytest
from quarry_eval.runner import pick_answer
from quarry_eval.scoring import CaseResult, Expect, is_good, lead_key, precision_at_k, report_markdown, score_case, summarize

GOLDEN = json.loads((Path(__file__).resolve().parents[3] / "eval" / "golden" / "briefs.json").read_text("utf-8"))


def lead(qualified: bool = True, **fields: str) -> dict:
    return {"fields": fields, "qualified": qualified, "fit_score": 80}


EXPECT = Expect.from_json(
    {
        "min_leads": 2,
        "require_fields": ["company_name", "website"],
        "must_match_any": [{"field": "*", "pattern": "dairy|milk"}],
        "must_not_match": [{"field": "*", "pattern": "recipe"}],
    }
)


def test_the_golden_file_is_well_formed() -> None:
    cases = GOLDEN["cases"]
    assert len(cases) == 10 and len({c["id"] for c in cases}) == 10
    for c in cases:
        assert len(c["brief"]) > 40 and c["expect"]["min_leads"] >= 1
        e = Expect.from_json(c["expect"])
        assert e.must_match_any, c["id"]  # a case with no positive rule would call everything good
        for rule in e.must_match_any + e.must_not_match:
            import re

            re.compile(rule["pattern"])  # every pattern is a valid regex


def test_a_good_lead_has_its_fields_matches_a_rule_and_avoids_the_bad_ones() -> None:
    good = lead(company_name="Acme Dairy", website="https://acmedairy.example")
    assert is_good(good, EXPECT)
    assert not is_good(lead(company_name="Acme Dairy"), EXPECT)  # website missing
    assert not is_good(lead(company_name="Steel Works", website="https://steel.example"), EXPECT)  # no match
    assert not is_good(lead(company_name="Dairy recipe blog", website="https://blog.example"), EXPECT)  # excluded


def test_a_persons_label_overrides_the_rules() -> None:
    e = Expect.from_json({**{"must_match_any": [{"pattern": "dairy"}]}, "labels": {"acmedairy.example": False, "blog.example": True}})
    assert not is_good(lead(company_name="Acme Dairy", website="https://www.acmedairy.example/about"), e)
    assert is_good(lead(company_name="Totally unrelated", website="blog.example"), e)


def test_lead_keys_prefer_the_website_domain() -> None:
    assert lead_key(lead(website="https://www.Acme.example/x")) == "acme.example"
    assert lead_key(lead(website="acme.example")) == "acme.example"
    assert lead_key(lead(company_name=" Acme Dairy ")) == "acme dairy"
    assert lead_key(lead(finding="Milk is cooled")) == "milk is cooled"


def test_precision_counts_only_the_first_twenty_in_the_order_shown() -> None:
    good = lead(company_name="Dairy", website="https://d.example")
    bad = lead(company_name="Steel", website="https://s.example")
    leads = [good] * 10 + [bad] * 10 + [good] * 30  # the 30 good ones after position 20 do not count
    assert precision_at_k(leads, EXPECT) == 0.5
    assert precision_at_k([good, good, bad], EXPECT) == pytest.approx(2 / 3)
    assert precision_at_k([], EXPECT) is None


def result(
    case: str,
    status: str = "completed",
    seconds: float = 60,
    leads: int = 10,
    qualified: int = 5,
    precision: float | None = 0.8,
    cost: float | None = 25.0,
) -> CaseResult:
    return CaseResult(case, status, seconds, leads, qualified, precision, cost, qualified, leads >= 2)


def test_a_case_is_scored_from_its_leads() -> None:
    leads = [lead(True, company_name="Dairy", website="https://d.example"), lead(False, company_name="Steel", website="https://s.example")]
    r = score_case("c1", EXPECT, status="completed", seconds=42.0, leads=leads, cost=10.0, credits_used=1)
    d = r.as_dict()
    assert (d["leads"], d["qualified"], d["precision_at_20"], d["qualified_rate"], d["cost_per_qualified"], d["enough_leads"]) == (
        2,
        1,
        0.5,
        0.5,
        10.0,
        True,
    )
    assert (
        score_case("c2", EXPECT, status="completed", seconds=1, leads=[], cost=None, credits_used=0).as_dict()["cost_per_qualified"] is None
    )


def test_the_summary_reports_the_four_numbers_and_counts_what_went_wrong() -> None:
    results = [
        result("a", seconds=30, leads=10, qualified=5, precision=0.8, cost=20.0),
        result("b", seconds=90, leads=10, qualified=3, precision=0.6, cost=10.0),
        result("c", status="failed", seconds=5, leads=0, qualified=0, precision=None, cost=None),
        result("d", seconds=60, leads=0, qualified=0, precision=None, cost=2.0),
    ]
    s = summarize(results)
    assert (s["briefs"], s["finished"], s["failed"], s["empty"]) == (4, 3, 1, 1)
    assert s["precision_at_20"] == 0.7 and s["qualified_rate"] == 0.4
    assert s["cost_per_qualified"] == 4.0  # (20 + 10 + 2) / 8
    assert s["seconds_median"] == 60.0
    md = report_markdown(results, s)
    assert "3 of 4 briefs finished" in md and "| a | completed |" in md and "Precision@20: 0.7" in md


def test_an_empty_run_summarises_without_dividing_by_zero() -> None:
    s = summarize([result("x", status="failed", leads=0, qualified=0, precision=None, cost=None)])
    assert s["precision_at_20"] is None and s["qualified_rate"] is None and s["cost_per_qualified"] is None and s["seconds_median"] is None


def test_clarifying_questions_get_the_golden_answer_whose_keyword_they_mention() -> None:
    answers = {"region": "Gujarat", "size": "Any"}
    assert pick_answer("Which region should we focus on?", answers) == "Gujarat"
    assert pick_answer("Preferred company SIZE?", answers) == "Any"
    assert pick_answer("Anything else?", answers) == ""
