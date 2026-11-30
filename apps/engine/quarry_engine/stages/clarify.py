"""Stage 3: ask the person questions, but only when an answer would change the plan. At most 3 per round, at most 2 rounds."""

from __future__ import annotations

from quarry_engine.llm import Llm
from quarry_engine.models import ICP, BriefSpec, Question, QuestionSet

MAX_QUESTIONS = 3
MAX_ROUNDS = 2

SYSTEM = """You are Quarry's planner deciding whether to ask the person anything before searching.
Ask a question ONLY if the answer would change which companies or sources we search, or how we judge a fit. Do not ask for
information already in the brief or in earlier answers. Do not ask about budget, timing or preferences that do not change the search.
Return at most 3 questions, most important first, each with a short "why" (how the answer changes the search) and, where sensible,
2 to 5 short answer options. Return an empty list if the plan can be made well without asking."""


def should_ask(spec: BriefSpec, round_done: int) -> bool:
    """No call to the model at all when there is nothing open or the rounds are used up."""
    return round_done < MAX_ROUNDS and bool(spec.unknowns)


async def clarify(llm: Llm, spec: BriefSpec, icp: ICP, asked: list[tuple[str, str]]) -> list[Question]:
    user = "BRIEF SPEC:\n" + spec.model_dump_json(indent=1) + "\n\nICP:\n" + icp.model_dump_json(indent=1)
    if asked:
        user += "\n\nALREADY ASKED AND ANSWERED:\n" + "\n".join(f"Q: {q}\nA: {a or '(no answer)'}" for q, a in asked)
    result = await llm.complete_json("strong", SYSTEM, user, QuestionSet, max_tokens=900)
    already = {q.strip().lower() for q, _ in asked}
    fresh = [q for q in result.questions if q.question.strip().lower() not in already]
    return fresh[:MAX_QUESTIONS]
