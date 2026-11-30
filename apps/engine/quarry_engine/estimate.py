"""Page budget, lead target and credits for a plan. Mirrors estimatePlan in packages/core/src/quarrySettings.ts
(both are tested against shared/quarry-estimate-fixtures.json)."""

from __future__ import annotations

import math
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any

# About 3 leads for every 10 pages fetched: a planning assumption, shown to the person as an estimate, never a promise.
LEADS_PER_PAGE = 0.3


@dataclass(frozen=True)
class PlanEstimate:
    pages: int
    target_leads: int
    expected_leads: int
    estimated_credits: int


def estimate_plan(settings: Mapping[str, Any], page_budget: int | None = None, target_leads: int | None = None) -> PlanEstimate:
    pages = max(1, min(page_budget if page_budget is not None else settings["maxPagesPerJob"], settings["maxPagesPerJob"]))
    target = max(1, min(target_leads if target_leads is not None else settings["maxLeadsPerJob"], settings["maxLeadsPerJob"]))
    expected = min(target, math.floor(pages * LEADS_PER_PAGE))
    credits = max(int(settings["minCreditsPerJob"]), math.ceil(target * float(settings["creditsPerQualifiedLead"])))
    return PlanEstimate(pages=pages, target_leads=target, expected_leads=expected, estimated_credits=credits)
