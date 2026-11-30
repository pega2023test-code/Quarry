"""Quarry's settings cascade: platform -> plan -> org -> project -> job.

The platform level sets values freely (they replace the built-in defaults). Every level below can only narrow a limit,
switch a permission off, or pick among what the level above allows. Pricing keys are set by the platform and the plan only.

This mirrors packages/core/src/quarrySettings.ts. Both are tested against shared/quarry-settings-fixtures.json.
"""

from __future__ import annotations

import copy
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Literal

SCOPES = ("platform", "plan", "org", "project", "job")

DEFAULTS: dict[str, Any] = {
    "maxPagesPerJob": 100,
    "maxConcurrentJobs": 2,
    "maxLeadsPerJob": 100,
    "maxJobMinutes": 30,
    "enabledUseCases": ["company_leads", "decision_makers", "buyer_requirements", "general_research"],
    "fetchBackends": ["http", "browser"],
    "searchProvider": "serper",
    "modelStrong": "auto",
    "modelFast": "auto",
    "creditsPerQualifiedLead": 1,
    "minCreditsPerJob": 5,
    "unitCosts": {
        "pageFetch": 0.02,
        "browserFetch": 0.1,
        "searchCall": 0.2,
        "apifyCall": 1.0,
        "enrichmentCall": 1.0,
        "llmInputPer1k": 0.02,
        "llmOutputPer1k": 0.08,
    },
    "qualifiedScoreThreshold": 60,
    "freshnessCutoffDays": 365,
    "defaultGeography": "India",
    "domainAllow": None,
    "domainDeny": [],
    "retentionDays": 90,
    "schedulingAllowed": True,
    "webhookExportAllowed": True,
    "researchContextEnabled": False,
    "sourceDomains": {},
}


@dataclass(frozen=True)
class _Rule:
    kind: Literal["min", "max", "and", "intersect", "union", "pref", "locked-number", "locked-costs", "locked-lists"]
    max_value: int | None = None


RULES: dict[str, _Rule] = {
    "maxPagesPerJob": _Rule("min"),
    "maxConcurrentJobs": _Rule("min"),
    "maxLeadsPerJob": _Rule("min"),
    "maxJobMinutes": _Rule("min"),
    "enabledUseCases": _Rule("intersect"),
    "fetchBackends": _Rule("intersect"),
    "searchProvider": _Rule("pref"),
    "modelStrong": _Rule("pref"),
    "modelFast": _Rule("pref"),
    "creditsPerQualifiedLead": _Rule("locked-number"),
    "minCreditsPerJob": _Rule("locked-number"),
    "unitCosts": _Rule("locked-costs"),
    "qualifiedScoreThreshold": _Rule("max", 100),
    "freshnessCutoffDays": _Rule("min"),
    "defaultGeography": _Rule("pref"),
    "domainAllow": _Rule("intersect"),
    "domainDeny": _Rule("union"),
    "retentionDays": _Rule("min"),
    "schedulingAllowed": _Rule("and"),
    "webhookExportAllowed": _Rule("and"),
    "researchContextEnabled": _Rule("and"),
    "sourceDomains": _Rule("locked-lists"),
}


def _is_int(v: Any) -> bool:
    # JavaScript has one number type, so 12.0 is a whole number there; accept it here too so both resolvers agree.
    if isinstance(v, bool):
        return False
    if isinstance(v, float):
        return v.is_integer() and v >= 0
    return isinstance(v, int) and v >= 0


def _is_float_ok(v: Any) -> bool:
    return isinstance(v, int | float) and not isinstance(v, bool) and v >= 0 and v == v and v != float("inf")


def _is_str_list(v: Any) -> bool:
    return isinstance(v, list) and all(isinstance(x, str) for x in v)


def _is_str(v: Any) -> bool:
    return isinstance(v, str) and v.strip() != ""


def _apply_level(cur: dict[str, Any], scope: str, incoming: Mapping[str, Any] | None) -> None:
    if not isinstance(incoming, Mapping):
        return
    top = scope == "platform"
    may_price = scope in ("platform", "plan")

    for key, rule in RULES.items():
        if key not in incoming:
            continue
        v = incoming[key]
        before = cur[key]
        kind = rule.kind

        if kind in ("min", "max"):
            if not _is_int(v) or (rule.max_value is not None and v > rule.max_value):
                continue
            v = int(v)
            if top:
                cur[key] = v
            else:
                cur[key] = min(before, v) if kind == "min" else max(before, v)
        elif kind == "and":
            if not isinstance(v, bool):
                continue
            cur[key] = v if top else (before and v)
        elif kind == "intersect":
            if v is None and key == "domainAllow":
                if top:
                    cur[key] = None
                continue
            if not _is_str_list(v):
                continue
            if top or before is None:
                cur[key] = list(v)
            else:
                cur[key] = [x for x in before if x in v]
        elif kind == "union":
            if not _is_str_list(v):
                continue
            cur[key] = list(v) if top else list(dict.fromkeys([*before, *v]))
        elif kind == "pref":
            if _is_str(v):
                cur[key] = v
        elif kind == "locked-number":
            if may_price and _is_float_ok(v):
                cur[key] = v
        elif kind == "locked-lists":
            if not may_price or not isinstance(v, Mapping):
                continue
            nxt_lists = dict(before)
            for k, lst in v.items():
                if _is_str_list(lst):
                    nxt_lists[k] = list(lst)
            cur[key] = nxt_lists
        elif kind == "locked-costs":
            if not may_price or not isinstance(v, Mapping):
                continue
            nxt = dict(before)
            for k, val in v.items():
                if k in nxt and _is_float_ok(val):
                    nxt[k] = val
            cur[key] = nxt


def resolve_settings(levels: Sequence[Mapping[str, Any]]) -> dict[str, Any]:
    """The settings a job runs with, from the levels that exist ({"scope", "settings"}, any order)."""
    cur = copy.deepcopy(DEFAULTS)
    ordered = sorted(levels, key=lambda lv: SCOPES.index(lv["scope"]))
    for level in ordered:
        _apply_level(cur, level["scope"], level.get("settings"))
    return cur
