"""Cost ledger: every page fetch, search, Apify call, enrichment call and LLM token the job uses, priced from the settings.

This is the operator's view of what a job cost (the customer is billed in credits per qualified lead, separately).
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from quarry_engine.db import DbError, JobDb

# ledger kind -> (unit cost key in settings["unitCosts"], divisor)
_PRICING: dict[str, tuple[str, float]] = {
    "page_fetch": ("pageFetch", 1.0),
    "browser_fetch": ("browserFetch", 1.0),
    "search_call": ("searchCall", 1.0),
    "apify_call": ("apifyCall", 1.0),
    "enrichment_call": ("enrichmentCall", 1.0),
    "llm_input_tokens": ("llmInputPer1k", 1000.0),
    "llm_output_tokens": ("llmOutputPer1k", 1000.0),
}


class CostRecorder:
    def __init__(self, db: JobDb, unit_costs: Mapping[str, float], flush_every: int = 20) -> None:
        self._db = db
        self._unit_costs = unit_costs
        self._pending: list[dict[str, Any]] = []
        self._flush_every = flush_every
        self.total = 0.0
        self.counts: dict[str, float] = {}

    def price(self, kind: str, units: float) -> tuple[float, float]:
        """(unit_cost per single unit, total) for a number of units."""
        key, divisor = _PRICING[kind]
        unit = float(self._unit_costs.get(key, 0.0)) / divisor
        return unit, unit * units

    async def record(self, kind: str, units: float, provider: str | None = None) -> None:
        if kind not in _PRICING:
            raise ValueError(f"unknown cost kind {kind}")
        if units <= 0:
            return
        unit, total = self.price(kind, units)
        self.total += total
        self.counts[kind] = self.counts.get(kind, 0.0) + units
        self._pending.append({"kind": kind, "provider": provider, "units": units, "unit_cost": unit, "total": round(total, 6)})
        if len(self._pending) >= self._flush_every:
            await self.flush()

    async def record_llm(self, provider: str, input_tokens: int, output_tokens: int) -> None:
        await self.record("llm_input_tokens", input_tokens, provider)
        await self.record("llm_output_tokens", output_tokens, provider)

    async def flush(self) -> None:
        if not self._pending:
            return
        batch, self._pending = self._pending, []
        try:
            await self._db.insert("quarry_cost_ledger", batch, returning=False)
        except DbError:
            # Keep the rows for the next flush rather than lose the accounting.
            self._pending = batch + self._pending
