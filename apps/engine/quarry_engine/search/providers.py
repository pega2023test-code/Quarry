"""Web search providers behind one interface. Default: Serper. Also: Brave.

Brave's request and response shapes were checked against its official documentation. Serper's endpoint and header are the
widely used ones (POST https://google.serper.dev/search with an X-API-KEY header and {q, gl, num}) but its own reference pages
could not be fetched when this was written: confirm them on first live use (the base URL is overridable for that reason).
"""

from __future__ import annotations

import logging
from dataclasses import dataclass
from typing import Protocol

import httpx

log = logging.getLogger("quarry.search")


class SearchError(Exception):
    """A search call failed. `fatal` means do not keep trying other queries (out of credit, bad key)."""

    def __init__(self, message: str, *, fatal: bool = False) -> None:
        super().__init__(message)
        self.fatal = fatal


@dataclass(frozen=True)
class SearchHit:
    url: str
    title: str
    snippet: str


class SearchProvider(Protocol):
    name: str

    async def search(self, query: str, *, count: int = 10, country: str | None = None) -> list[SearchHit]: ...


_COUNTRY_CODES = {
    "india": "in",
    "united states": "us",
    "usa": "us",
    "united kingdom": "gb",
    "uk": "gb",
    "united arab emirates": "ae",
    "uae": "ae",
    "singapore": "sg",
    "australia": "au",
    "canada": "ca",
    "germany": "de",
    "france": "fr",
    "saudi arabia": "sa",
    "south africa": "za",
    "indonesia": "id",
    "malaysia": "my",
    "bangladesh": "bd",
    "sri lanka": "lk",
    "nepal": "np",
}


def country_code(geography: str | None) -> str | None:
    """A two-letter code for a country name, or None when we are not sure (then the search is not narrowed by country)."""
    if not geography:
        return None
    g = geography.strip().lower()
    if len(g) == 2 and g.isalpha():
        return g
    return _COUNTRY_CODES.get(g)


def _fail(status: int, provider: str) -> SearchError:
    if status in (401, 403):
        return SearchError(f"The {provider} key was not accepted. Check it under Integrations.", fatal=True)
    if status == 402:
        return SearchError(f"The {provider} account is out of credit.", fatal=True)
    if status == 429:
        return SearchError(f"{provider} is limiting requests right now.", fatal=False)
    return SearchError(f"{provider} did not answer properly.", fatal=False)


class SerperProvider:
    name = "serper"

    def __init__(self, api_key: str, client: httpx.AsyncClient | None = None, base_url: str = "https://google.serper.dev/search") -> None:
        self._key = api_key
        self._client = client or httpx.AsyncClient(timeout=20.0)
        self._url = base_url

    async def search(self, query: str, *, count: int = 10, country: str | None = None) -> list[SearchHit]:
        body: dict[str, object] = {"q": query, "num": min(max(count, 1), 100)}
        if country:
            body["gl"] = country
        try:
            resp = await self._client.post(self._url, json=body, headers={"X-API-KEY": self._key})
        except httpx.HTTPError as exc:
            log.error("serper unreachable: %s", type(exc).__name__)
            raise SearchError("The search service could not be reached.") from exc
        if resp.status_code != 200:
            log.error("serper answered %s", resp.status_code)
            raise _fail(resp.status_code, "Serper")
        out: list[SearchHit] = []
        for item in resp.json().get("organic", []) or []:
            if isinstance(item, dict) and item.get("link"):
                out.append(SearchHit(url=str(item["link"]), title=str(item.get("title", "")), snippet=str(item.get("snippet", ""))))
        return out


class BraveProvider:
    name = "brave"

    def __init__(
        self, api_key: str, client: httpx.AsyncClient | None = None, base_url: str = "https://api.search.brave.com/res/v1/web/search"
    ) -> None:
        self._key = api_key
        self._client = client or httpx.AsyncClient(timeout=20.0)
        self._url = base_url

    async def search(self, query: str, *, count: int = 10, country: str | None = None) -> list[SearchHit]:
        params: dict[str, str | int] = {"q": query, "count": min(max(count, 1), 20)}  # Brave's maximum is 20 per page
        if country:
            params["country"] = country.upper()
        try:
            resp = await self._client.get(
                self._url, params=params, headers={"X-Subscription-Token": self._key, "Accept": "application/json"}
            )
        except httpx.HTTPError as exc:
            log.error("brave unreachable: %s", type(exc).__name__)
            raise SearchError("The search service could not be reached.") from exc
        if resp.status_code != 200:
            code = ""
            try:
                code = str(resp.json().get("error", {}).get("code", ""))
            except ValueError:
                pass
            log.error("brave answered %s %s", resp.status_code, code)
            if code == "RATE_LIMITED":  # per-second limit: try again shortly, not fatal
                raise SearchError("Brave is limiting requests right now.")
            if code in ("QUOTA_LIMITED", "CREDIT_EXHAUSTED", "USAGE_LIMIT_EXCEEDED"):
                raise SearchError("The Brave account is out of credit or quota.", fatal=True)
            raise _fail(resp.status_code, "Brave")
        results = (resp.json().get("web") or {}).get("results") or []
        return [
            SearchHit(url=str(r["url"]), title=str(r.get("title", "")), snippet=str(r.get("description", "")))
            for r in results
            if isinstance(r, dict) and r.get("url")
        ]


def make_provider(name: str, api_key: str, client: httpx.AsyncClient | None = None) -> SearchProvider:
    if name == "brave":
        return BraveProvider(api_key, client)
    if name == "serper":
        return SerperProvider(api_key, client)
    raise SearchError("That search provider is not supported.", fatal=True)
