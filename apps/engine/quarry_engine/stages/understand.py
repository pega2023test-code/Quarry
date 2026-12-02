"""Stage 1: a free-form brief becomes a BriefSpec, and Quarry (not the user) decides which kind of search it is."""

from __future__ import annotations

from typing import Any

from quarry_engine.llm import Llm
from quarry_engine.models import BriefSpec

SYSTEM = """You are the intake analyst for Quarry, a tool that researches the public web for people who need leads or answers.
Read the person's brief and fill in the form. Decide the use case yourself:
- company_leads: they want companies to approach (customers, partners, suppliers, distributors). "Find restaurants that buy my product" is this: the person wants the BUYERS AS COMPANIES, not a list of purchase notices.
- decision_makers: they want specific PEOPLE (roles, titles) at target companies.
- buyer_requirements: ONLY when they ask for live, dated buying signals themselves, never just because the word "buy" appears: tenders, RFQs, buy requests, project postings, "looking for supplier" posts.
- general_research: an open question that needs a researched, cited answer, not a list of leads.
Rules:
- Use only what the brief says or clearly implies. Never invent facts about the person or their offer.
- geography: places the person wants to target, as specific as the brief says (a city stays a city: "Hyderabad", not "India"). If the brief names none, use the default geography given below.
- filters: things results must satisfy. exclusions: things to avoid (competitors, regions, sizes).
- unknowns: facts the brief leaves open that would CHANGE which companies or sources we search (for example target size, which region, product variant). Leave the list empty when the brief is clear enough to plan. Do not list trivia."""


def build_user_prompt(brief_text: str, qa: list[tuple[str, str]], default_geography: str) -> str:
    parts = [f"Default geography: {default_geography}", "", "BRIEF:", brief_text.strip()]
    if qa:
        parts += ["", "THE PERSON ANSWERED OUR QUESTIONS:"]
        parts += [f"Q: {q}\nA: {a}" for q, a in qa]
    return "\n".join(parts)


async def understand(llm: Llm, settings: dict[str, Any], brief_text: str, qa: list[tuple[str, str]]) -> BriefSpec:
    spec = await llm.complete_json(
        "strong", SYSTEM, build_user_prompt(brief_text, qa, str(settings["defaultGeography"])), BriefSpec, max_tokens=1500
    )
    if not spec.geography:
        spec.geography = [str(settings["defaultGeography"])]
    return spec
