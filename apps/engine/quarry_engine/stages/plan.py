"""Stage 4: build the plan the person approves: columns, sources, search queries, page budget, estimated credits.

The model writes the words (columns, queries, strategy); the engine computes every number from the settings, so a plan can
never promise more than the plan's limits or cost more than the cost formula says.
"""

from __future__ import annotations

import re
from typing import Any

from quarry_engine.estimate import estimate_plan
from quarry_engine.llm import Llm
from quarry_engine.models import ICP, BriefSpec, Column, Plan, PlanDraft, Segment

SYSTEM = """You are Quarry's planner. Produce the plan for a web research job that finds leads from PUBLIC web pages.
- columns: the fields each result row should have, in a sensible order (up to 12). Short snake_case key, a label, a type
  (text, url, number, date, email, boolean, list) and a one-line description. Include what the person needs to judge and contact the
  lead. Never add columns for a person's private email or phone number: those can only come from a data provider, not from pages.
- queries: 6 to 20 web search queries that would surface the target segments, varied in wording, including the MOST SPECIFIC place
  named (a city, not just its country). No quotes around entire queries unless needed.
  Search for the TARGET ITSELF: the kind of business the person wants to reach, as it describes itself, or directories and lists of them
  (for example "best restaurants in Hyderabad", "Hyderabad restaurants list"). Do NOT put the person's own product or what the target buys
  into the query ("that buy bottled water"): a search engine returns sellers and competitors of that product, not the buyers.
  Never search for suppliers, competitors, associations or news about the industry. Prefer pages of the targets and directories of them.
- source_strategy: how we will search: the kinds of sources (company sites, trade directories, tender portals, association member lists),
  specific directory or portal names worth searching if you know real ones (not big consumer sites that block crawlers, such as Zomato, Tripadvisor, Justdial, Yelp, Google Maps), domains to include or avoid.
- summary: two sentences telling the person what will be searched and what they will get.
- assumptions: short bullet strings stating any assumption you made."""

# Fields every use case needs, whatever the model chose.
REQUIRED: dict[str, list[Column]] = {
    "company_leads": [
        Column(key="company_name", label="Company", type="text", description="The company's name", required=True),
        Column(key="website", label="Website", type="url", description="The company's own website", required=True),
    ],
    "decision_makers": [
        Column(key="person_name", label="Name", type="text", description="The person's full name", required=True),
        Column(key="job_title", label="Title", type="text", description="Their role", required=True),
        Column(key="company_name", label="Company", type="text", description="Where they work", required=True),
    ],
    "buyer_requirements": [
        Column(key="title", label="Requirement", type="text", description="What is being asked for", required=True),
        Column(key="buyer_name", label="Buyer", type="text", description="Who is asking", required=False),
        Column(key="posted_date", label="Posted", type="date", description="When it was posted", required=False),
    ],
    "general_research": [Column(key="finding", label="Finding", type="text", description="A researched finding", required=True)],
}

_PERSONAL_CONTACT = re.compile(r"(email|e_mail|phone|mobile|whatsapp|linkedin)", re.IGNORECASE)
MAX_QUERIES = 20


def finish_columns(use_case: str, columns: list[Column]) -> list[Column]:
    """Required columns first, unique keys, and a person's contact fields marked as enrichment-only."""
    out: list[Column] = []
    seen: set[str] = set()
    for col in [*REQUIRED.get(use_case, []), *columns]:
        if col.key in seen:
            continue
        seen.add(col.key)
        c = col.model_copy()
        if use_case == "decision_makers" and _PERSONAL_CONTACT.search(c.key):
            c.from_enrichment = True
        out.append(c)
    return out[:20]


def clean_queries(queries: list[str]) -> list[str]:
    out: list[str] = []
    seen: set[str] = set()
    for q in queries:
        q = " ".join(q.split())[:200]
        if len(q) >= 3 and q.lower() not in seen:
            seen.add(q.lower())
            out.append(q)
    return out[:MAX_QUERIES]


async def build_plan(
    llm: Llm,
    settings: dict[str, Any],
    spec: BriefSpec,
    icp: ICP,
    segments: list[Segment],
    qa: list[tuple[str, str]],
    *,
    page_budget: int | None = None,
    target_leads: int | None = None,
) -> Plan:
    user = "BRIEF SPEC:\n" + spec.model_dump_json(indent=1) + "\n\nICP:\n" + icp.model_dump_json(indent=1)
    accepted = [s for s in segments if s.accepted]
    user += "\n\nTARGET SEGMENTS TO COVER:\n" + "\n".join(f"- {s.name}: {s.reason}" for s in accepted)
    if qa:
        user += "\n\nTHE PERSON ANSWERED:\n" + "\n".join(f"Q: {q}\nA: {a}" for q, a in qa if a)
    draft = await llm.complete_json("strong", SYSTEM, user, PlanDraft, max_tokens=3000)

    est = estimate_plan(settings, page_budget, target_leads)
    return Plan(
        use_case=spec.use_case,
        summary=draft.summary,
        icp=icp,
        segments=segments,
        columns=finish_columns(spec.use_case, draft.columns),
        queries=clean_queries(draft.queries) or [f"{spec.goal or spec.offer} {' '.join(spec.geography)}".strip()],
        source_strategy=draft.source_strategy,
        page_budget=est.pages,
        target_leads=est.target_leads,
        expected_leads=est.expected_leads,
        estimated_credits=est.estimated_credits,
        geography=spec.geography,
        assumptions=draft.assumptions,
    )
