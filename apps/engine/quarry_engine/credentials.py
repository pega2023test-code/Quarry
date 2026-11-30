"""Credentials for one job, fetched from the API (which holds the vault key) and kept in memory only.

The engine never decrypts anything itself and never receives a key through Redis. The API checks the job is running or planning
and returns the credential the job is allowed to use: the organization's own key first, else the platform's within the
organization's allowance. Credentials live in this object for the life of the job and nowhere else (not in logs, events or the
database); `clear()` wipes them when the job ends.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass, field
from typing import Any

import httpx

log = logging.getLogger("quarry.credentials")


class CredentialError(Exception):
    """No usable credential. The message is plain words for the person watching the job."""


@dataclass(frozen=True)
class Credential:
    kind: str
    provider: str
    source: str  # "org" | "platform"
    secret: dict[str, str] = field(repr=False)
    model: str | None = None

    def __repr__(self) -> str:
        return f"Credential(kind={self.kind!r}, provider={self.provider!r}, source={self.source!r})"


class CredentialClient:
    def __init__(self, api_url: str, token: str, job_id: str, client: httpx.AsyncClient | None = None) -> None:
        self._url = f"{api_url.rstrip('/')}/internal/v1/engine/credentials"
        self._token = token
        self._job_id = job_id
        self._client = client or httpx.AsyncClient(timeout=20.0)
        self._cache: dict[str, Credential] = {}

    def __repr__(self) -> str:
        return f"CredentialClient(job={self._job_id})"

    async def get(self, kind: str, *, role: str | None = None, provider: str | None = None, refresh: bool = False) -> Credential:
        """kind: "llm", "search", "apify" or "enrichment:<provider>". role (llm only): "strong" or "fast"."""
        cache_key = f"{kind}|{role or ''}|{provider or ''}"
        if not refresh and cache_key in self._cache:
            return self._cache[cache_key]
        body: dict[str, Any] = {"job_id": self._job_id, "kind": kind}
        if role:
            body["role"] = role
        if provider:
            body["provider"] = provider
        try:
            resp = await self._client.post(self._url, json=body, headers={"Authorization": f"Bearer {self._token}"})
        except httpx.HTTPError as exc:
            log.error("credentials endpoint unreachable: %s", type(exc).__name__)
            raise CredentialError("Could not get the keys this job needs. Please try again.") from exc
        if resp.status_code == 404:
            raise CredentialError(_message_for(kind))
        if resp.status_code != 200:
            log.error("credentials endpoint answered %s", resp.status_code)
            raise CredentialError("Could not get the keys this job needs. Please try again.")
        data = resp.json()
        cred = Credential(
            kind=kind,
            provider=str(data["provider"]),
            source=str(data.get("source", "org")),
            secret={str(k): str(v) for k, v in (data.get("credentials") or {}).items()},
            model=data.get("model"),
        )
        self._cache[cache_key] = cred
        return cred

    def clear(self) -> None:
        self._cache.clear()

    async def aclose(self) -> None:
        self.clear()
        await self._client.aclose()


def _message_for(kind: str) -> str:
    if kind == "llm":
        return "No AI key is connected. Add one under Integrations."
    if kind == "search":
        return "No search key is connected. Add one under Integrations, or ask your administrator."
    if kind == "apify":
        return "Apify is not connected for this organization."
    return "The data provider is not connected for this organization."
