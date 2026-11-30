"""ApifyFetcher: the last rung, only used when the plan and the organization allow it and our own fetchers failed technically.

Uses Apify's synchronous "run Actor and get dataset items" endpoint with the official Website Content Crawler
(apify/website-content-crawler), confirmed against Apify's documentation: POST /v2/actors/apify~website-content-crawler/
run-sync-get-dataset-items, bearer-token auth, input startUrls + maxCrawlDepth + maxCrawlPages + saveMarkdown, output items with
`url`, `text` and `markdown`. A call is limited to 300 seconds by Apify (408 after that).
"""

from __future__ import annotations

import logging

import httpx

from quarry_engine.fetch.ladder import FetchFailure, Page
from quarry_engine.fetch.text import looks_like_bot_wall

log = logging.getLogger("quarry.apify")
ACTOR = "apify~website-content-crawler"


class ApifyFetcher:
    def __init__(
        self, token: str, client: httpx.AsyncClient | None = None, base_url: str = "https://api.apify.com", max_chars: int = 20_000
    ) -> None:
        self._token = token
        self._client = client or httpx.AsyncClient(timeout=130.0)
        self._base = base_url.rstrip("/")
        self._max = max_chars

    async def fetch(self, url: str) -> Page | FetchFailure:
        body = {"startUrls": [{"url": url}], "maxCrawlDepth": 0, "maxCrawlPages": 1, "saveMarkdown": True}
        try:
            resp = await self._client.post(
                f"{self._base}/v2/actors/{ACTOR}/run-sync-get-dataset-items",
                params={"timeout": 120, "limit": 1},
                json=body,
                headers={"Authorization": f"Bearer {self._token}"},
            )
        except httpx.TimeoutException:
            return FetchFailure(url, "timeout", "the page took too long")
        except httpx.HTTPError as exc:
            log.error("apify unreachable: %s", type(exc).__name__)
            return FetchFailure(url, "error", "the page could not be fetched")
        if resp.status_code == 408:
            return FetchFailure(url, "timeout", "the page took too long")
        if resp.status_code not in (200, 201):
            log.error("apify answered %s", resp.status_code)
            return FetchFailure(url, "error", "the page could not be fetched")
        items = resp.json()
        if not isinstance(items, list) or not items or not isinstance(items[0], dict):
            return FetchFailure(url, "irrelevant", "the page has no readable text")
        item = items[0]
        text = str(item.get("markdown") or item.get("text") or "")[: self._max]
        if looks_like_bot_wall(200, text):
            return FetchFailure(url, "blocked", "the site asks visitors to prove they are human")
        if len(text.strip()) < 100:
            return FetchFailure(url, "irrelevant", "the page has no readable text")
        meta = item.get("metadata") or {}
        title = str(meta.get("title") or "")[:300] if isinstance(meta, dict) else ""
        return Page(url, str(item.get("url") or url), "apify", title, "", text)
