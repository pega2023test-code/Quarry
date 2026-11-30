"""Enrichment: contact details for individuals come ONLY from a data provider the organization has connected, never from web pages.

An EnrichmentProvider turns "this person at this company" into the contact fields the plan asks for. Providers are registered by
name; the run asks the credentials endpoint for `enrichment:<name>` (the organization's own key, then the platform's) and silently
skips a provider that has no key. No provider ships yet: the interface and the step that uses it are in place, and each concrete
provider is added behind it (see register_provider).
"""

from __future__ import annotations

import logging
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Protocol

from quarry_engine.models import FieldValue, LeadRecord, Plan

log = logging.getLogger("quarry.enrich")


@dataclass(frozen=True)
class PersonQuery:
    person_name: str
    company_name: str
    company_domain: str


@dataclass(frozen=True)
class EnrichedValue:
    value: str
    # Where the provider says it came from (a profile address, or its own record id). Shown as the source of the value.
    source: str
    confidence: float


@dataclass
class EnrichmentResult:
    values: dict[str, EnrichedValue] = field(default_factory=dict)


class EnrichmentProvider(Protocol):
    name: str

    async def enrich(self, person: PersonQuery, wanted: list[str]) -> EnrichmentResult | None:
        """Contact values for `wanted` column keys, or None if the provider knows nothing. Raise nothing a person should see."""
        ...


ProviderFactory = Callable[[str], EnrichmentProvider]
_REGISTRY: dict[str, ProviderFactory] = {}


def register_provider(name: str, factory: ProviderFactory) -> None:
    """Adds a provider. `factory(api_key)` builds it."""
    _REGISTRY[name] = factory


def registered_providers() -> dict[str, ProviderFactory]:
    return dict(_REGISTRY)


def enrichment_columns(plan: Plan) -> list[str]:
    return [c.key for c in plan.columns if c.from_enrichment]


def person_query(record: LeadRecord, company_domain: str = "") -> PersonQuery | None:
    def val(k: str) -> str:
        f = record.fields.get(k)
        return str(f.value) if f and f.value is not None else ""

    person = val("person_name")
    if not person:
        return None
    return PersonQuery(person_name=person, company_name=val("company_name"), company_domain=company_domain or val("company_website"))


async def enrich_record(
    record: LeadRecord,
    wanted: list[str],
    providers: list[EnrichmentProvider],
    on_call: Callable[[str], Awaitable[None]] | None = None,
    company_domain: str = "",
) -> LeadRecord:
    """Fills the wanted contact fields from the first provider that has them. A provider that fails is skipped, never fatal."""
    query = person_query(record, company_domain)
    if query is None or not wanted:
        return record
    fields = dict(record.fields)
    missing = [k for k in wanted if k not in fields]
    for provider in providers:
        if not missing:
            break
        if on_call:
            await on_call(provider.name)
        try:
            result = await provider.enrich(query, missing)
        except Exception as exc:  # noqa: BLE001 - provider errors vary; log the type only
            log.warning("enrichment provider %s failed: %s", provider.name, type(exc).__name__)
            continue
        if result is None:
            continue
        for key, ev in result.values.items():
            if key in missing and ev.value.strip():
                fields[key] = FieldValue(
                    value=ev.value.strip(),
                    source_url=ev.source,
                    evidence=f"Provided by {provider.name}",
                    confidence=min(ev.confidence, 0.95),
                )
        missing = [k for k in wanted if k not in fields]
    return LeadRecord(fields=fields)
