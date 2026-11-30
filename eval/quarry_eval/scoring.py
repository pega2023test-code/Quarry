"""Scoring for the evaluation set. Pure functions: no network, no clock, so the numbers are reproducible and testable.

A lead is "good" when it satisfies the case's expectations (rules written in the golden file), or when a person has labelled it.
The headline numbers, per brief and overall:
  precision@20       of the first 20 leads shown (best fit first), the share that are good
  qualified rate     of all leads found, the share Quarry itself marked as fitting the profile
  cost per qualified lead   what the run cost (from the cost ledger) divided by qualified leads
  time per job       seconds from starting the search to it finishing
"""

from __future__ import annotations

import re
import statistics
from dataclasses import dataclass, field
from typing import Any

K = 20


@dataclass
class Expect:
    min_leads: int = 1
    require_fields: list[str] = field(default_factory=list)
    # Each rule: {"field": "<column key or *>", "pattern": "<regex, case-insensitive>"}
    must_match_any: list[dict[str, str]] = field(default_factory=list)
    must_not_match: list[dict[str, str]] = field(default_factory=list)
    # Human labels override the rules: {"<lead key>": true|false}. A lead key is its website domain, else its company name, lower-cased.
    labels: dict[str, bool] = field(default_factory=dict)

    @classmethod
    def from_json(cls, raw: dict[str, Any] | None) -> Expect:
        raw = raw or {}
        return cls(
            min_leads=int(raw.get("min_leads", 1)),
            require_fields=list(raw.get("require_fields", [])),
            must_match_any=list(raw.get("must_match_any", [])),
            must_not_match=list(raw.get("must_not_match", [])),
            labels={str(k).lower(): bool(v) for k, v in (raw.get("labels") or {}).items()},
        )


def _text(lead: dict[str, Any], field_name: str) -> str:
    fields = lead.get("fields") or {}
    if field_name == "*":
        return " ".join(str(v) for v in fields.values() if v is not None)
    v = fields.get(field_name)
    return "" if v is None else str(v)


def lead_key(lead: dict[str, Any]) -> str:
    fields = lead.get("fields") or {}
    site = str(fields.get("website") or "").lower()
    m = re.search(r"//(?:www\.)?([^/\s]+)", site) or re.match(r"^(?:www\.)?([^/\s]+)$", site)
    if m:
        return m.group(1)
    return str(fields.get("company_name") or fields.get("title") or fields.get("finding") or "").strip().lower()


def is_good(lead: dict[str, Any], expect: Expect) -> bool:
    key = lead_key(lead)
    if key in expect.labels:
        return expect.labels[key]
    fields = lead.get("fields") or {}
    if any(not str(fields.get(f) or "").strip() for f in expect.require_fields):
        return False
    if expect.must_match_any and not any(re.search(r["pattern"], _text(lead, r.get("field", "*")), re.IGNORECASE) for r in expect.must_match_any):
        return False
    return not any(re.search(r["pattern"], _text(lead, r.get("field", "*")), re.IGNORECASE) for r in expect.must_not_match)


def precision_at_k(leads: list[dict[str, Any]], expect: Expect, k: int = K) -> float | None:
    """Of the first k leads (in the order shown), the share that are good. None when there are no leads at all."""
    top = leads[:k]
    if not top:
        return None
    return sum(1 for lead in top if is_good(lead, expect)) / len(top)


@dataclass
class CaseResult:
    case_id: str
    status: str
    seconds: float
    leads: int
    qualified: int
    precision_at_20: float | None
    cost: float | None
    credits_used: int
    enough_leads: bool

    @property
    def qualified_rate(self) -> float | None:
        return self.qualified / self.leads if self.leads else None

    @property
    def cost_per_qualified(self) -> float | None:
        return self.cost / self.qualified if self.cost is not None and self.qualified else None

    def as_dict(self) -> dict[str, Any]:
        return {
            "case": self.case_id, "status": self.status, "seconds": round(self.seconds, 1), "leads": self.leads, "qualified": self.qualified,
            "precision_at_20": None if self.precision_at_20 is None else round(self.precision_at_20, 3),
            "qualified_rate": None if self.qualified_rate is None else round(self.qualified_rate, 3),
            "cost": None if self.cost is None else round(self.cost, 2),
            "cost_per_qualified": None if self.cost_per_qualified is None else round(self.cost_per_qualified, 2),
            "credits_used": self.credits_used, "enough_leads": self.enough_leads,
        }


def score_case(case_id: str, expect: Expect, *, status: str, seconds: float, leads: list[dict[str, Any]], cost: float | None, credits_used: int) -> CaseResult:
    return CaseResult(
        case_id=case_id, status=status, seconds=seconds, leads=len(leads), qualified=sum(1 for lead in leads if lead.get("qualified")),
        precision_at_20=precision_at_k(leads, expect), cost=cost, credits_used=credits_used, enough_leads=len(leads) >= expect.min_leads,
    )


def summarize(results: list[CaseResult]) -> dict[str, Any]:
    """Overall numbers. Precision is the mean over briefs that found anything (so one empty brief does not hide the rest: it is counted in `empty`)."""
    done = [r for r in results if r.status in ("completed", "partial")]
    precisions = [r.precision_at_20 for r in done if r.precision_at_20 is not None]
    total_leads = sum(r.leads for r in done)
    total_qualified = sum(r.qualified for r in done)
    costs = [r.cost for r in done if r.cost is not None]
    total_cost = sum(costs) if costs else None
    secs = sorted(r.seconds for r in done)
    return {
        "briefs": len(results),
        "finished": len(done),
        "failed": sum(1 for r in results if r.status == "failed"),
        "empty": sum(1 for r in done if r.leads == 0),
        "short_of_target": sum(1 for r in done if not r.enough_leads),
        "precision_at_20": None if not precisions else round(statistics.mean(precisions), 3),
        "qualified_rate": None if not total_leads else round(total_qualified / total_leads, 3),
        "cost_per_qualified": None if total_cost is None or not total_qualified else round(total_cost / total_qualified, 2),
        "seconds_median": None if not secs else round(statistics.median(secs), 1),
        "seconds_p90": None if not secs else round(secs[min(len(secs) - 1, int(len(secs) * 0.9))], 1),
    }


def report_markdown(results: list[CaseResult], summary: dict[str, Any]) -> str:
    def f(v: object, suffix: str = "") -> str:
        return "-" if v is None else f"{v}{suffix}"

    rows = ["| Brief | Status | Leads | Qualified | Precision@20 | Cost / qualified | Seconds |", "|---|---|---|---|---|---|---|"]
    for r in results:
        d = r.as_dict()
        rows.append(f"| {d['case']} | {d['status']} | {d['leads']} | {d['qualified']} | {f(d['precision_at_20'])} | {f(d['cost_per_qualified'])} | {d['seconds']} |")
    head = (
        f"**{summary['finished']} of {summary['briefs']} briefs finished** ({summary['failed']} failed, {summary['empty']} empty, "
        f"{summary['short_of_target']} short of their lead minimum)\n\n"
        f"- Precision@20: {f(summary['precision_at_20'])}\n- Qualified rate: {f(summary['qualified_rate'])}\n"
        f"- Cost per qualified lead: {f(summary['cost_per_qualified'])}\n- Time per job: median {f(summary['seconds_median'], 's')}, p90 {f(summary['seconds_p90'], 's')}\n\n"
    )
    return head + "\n".join(rows) + "\n"
