"""Page budget, lead target and credits for a plan. Mirrors estimatePlan in packages/core/src/quarrySettings.ts
(both are tested against shared/quarry-estimate-fixtures.json)."""

from __future__ import annotations

import math
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any

# About 3 leads for every 10 pages fetched: a planning assumption, shown to the person as an estimate, never a promise.
LEADS_PER_PAGE = 0.3


# What a plan starts with when nothing else is asked: a small first run. The limits in settings still cap anything bigger.
DEFAULT_PAGE_BUDGET = 10
DEFAULT_TARGET_LEADS = 5


@dataclass(frozen=True)
class PlanEstimate:
    pages: int
    target_leads: int
    expected_leads: int
    estimated_credits: int


def estimate_plan(settings: Mapping[str, Any], page_budget: int | None = None, target_leads: int | None = None) -> PlanEstimate:
    pages = max(1, min(page_budget if page_budget is not None else DEFAULT_PAGE_BUDGET, settings["maxPagesPerJob"]))
    target = max(1, min(target_leads if target_leads is not None else DEFAULT_TARGET_LEADS, settings["maxLeadsPerJob"]))
    expected = min(target, math.floor(pages * LEADS_PER_PAGE))
    credits = max(int(settings["minCreditsPerJob"]), math.ceil(target * float(settings["creditsPerQualifiedLead"])))
    return PlanEstimate(pages=pages, target_leads=target, expected_leads=expected, estimated_credits=credits)
