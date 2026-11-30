"""Stage 2: a BriefSpec becomes an ideal customer profile and a ranked list of target segments, each with a one-line reason."""

from __future__ import annotations

from quarry_engine.llm import Llm
from quarry_engine.models import BriefSpec, ProfileResult

SYSTEM = """You are a market analyst for Quarry. From the structured brief, write:
1. icp: the ideal customer profile (or ideal answer profile for research): summary, industries, company_size, geography, buyer_roles,
   signals (public evidence that someone is a good fit, such as "exports dairy", "recently expanded"), exclusions.
2. segments: 3 to 8 concrete target segments to search, best first (rank 1 = best). Each has a short id (slug), a name and ONE sentence
   saying why it fits. Segments must be specific enough to search for ("regional dairy distributors in Gujarat"), not generic ("food companies").
Never invent facts about the person's own business. Use the geography in the brief."""


async def profile(llm: Llm, spec: BriefSpec, market_context: str = "") -> ProfileResult:
    user = "BRIEF SPEC:\n" + spec.model_dump_json(indent=1)
    if market_context.strip():
        user += "\n\nMARKET CONTEXT (from public web research; treat as background, verify before relying on it):\n" + market_context[:6000]
    result = await llm.complete_json("strong", SYSTEM, user, ProfileResult, max_tokens=2500)
    # Normalise: unique slugs, ranks 1..n in the order given.
    seen: set[str] = set()
    for i, seg in enumerate(result.segments, start=1):
        base = "".join(c if c.isalnum() else "-" for c in (seg.id or seg.name).lower()).strip("-")[:40] or f"segment-{i}"
        slug, n = base, 2
        while slug in seen:
            slug, n = f"{base}-{n}", n + 1
        seen.add(slug)
        seg.id, seg.rank, seg.accepted = slug, i, True
    return result
