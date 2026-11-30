"""The fetch ladder. For each URL, the cheapest way that works:

  1. robots.txt (skip if the site asks not to be crawled)          -> failure "robots"
  2. HttpFetcher   (httpx, SSRF-guarded)                           -> most pages
  3. BrowserFetcher (crawl4ai / Playwright) when the page is an    -> JavaScript-rendered pages
     empty shell
  4. ApifyFetcher, only if enabled for the plan and the org, and only when our own fetchers failed for a technical reason

Every failure has a reason (blocked, timeout, robots, irrelevant, error) that is recorded as an event. A bot wall stops us: we
never escalate to get past a block, solve a CAPTCHA, or log in.
"""

from __future__ import annotations

import logging
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any, Literal, Protocol
from urllib.parse import urlsplit

from quarry_engine.fetch.text import PageText, html_to_text, looks_like_bot_wall, needs_browser
from quarry_engine.guard.ratelimit import DomainLimiter
from quarry_engine.guard.robots import Robots
from quarry_engine.guard.ssrf import UnsafeUrlError, safe_fetch

log = logging.getLogger("quarry.fetch")

FailReason = Literal["blocked", "timeout", "robots", "irrelevant", "error"]
Backend = Literal["http", "browser", "apify"]


@dataclass(frozen=True)
class Page:
    url: str
    final_url: str
    backend: Backend
    title: str
    description: str
    text: str


@dataclass(frozen=True)
class FetchFailure:
    url: str
    reason: FailReason
    detail: str = ""


@dataclass(frozen=True)
class NeedsBrowser:
    """The plain fetch worked but the page is an empty JavaScript shell: the ladder should render it in a browser."""

    thin: Page


FetchOutcome = Page | FetchFailure | NeedsBrowser


class Fetcher(Protocol):
    async def fetch(self, url: str) -> FetchOutcome: ...


class HttpFetcher:
    def __init__(
        self, user_agent: str, max_bytes: int = 2_000_000, timeout: float = 20.0, safe: Callable[..., Awaitable[Any]] = safe_fetch
    ) -> None:
        self._ua = user_agent
        self._max = max_bytes
        self._timeout = timeout
        self._safe = safe

    async def fetch(self, url: str) -> FetchOutcome:
        try:
            res = await self._safe(url, user_agent=self._ua, max_bytes=self._max, timeout=self._timeout)
        except UnsafeUrlError as exc:
            msg = str(exc)
            reason: FailReason = "timeout" if "too long" in msg else "error"
            return FetchFailure(url, reason, msg)
        ctype = res.content_type.lower()
        if res.status >= 400 and res.status not in (401, 403, 407, 429):
            return FetchFailure(url, "error", f"HTTP {res.status}")
        if ctype and "html" not in ctype and "text" not in ctype:
            return FetchFailure(url, "irrelevant", "not a web page")
        html = res.body.decode("utf-8", errors="replace")
        pt: PageText = html_to_text(html)
        if looks_like_bot_wall(res.status, pt.text):
            return FetchFailure(url, "blocked", "the site asks visitors to prove they are human")
        page = Page(url, res.url, "http", pt.title, pt.description, pt.text)
        if needs_browser(pt.text, html):
            return NeedsBrowser(page)
        return page


class Ladder:
    def __init__(
        self,
        robots: Robots,
        limiter: DomainLimiter,
        http: Fetcher,
        browser: Fetcher | None = None,
        apify: Fetcher | None = None,
    ) -> None:
        self._robots = robots
        self._limiter = limiter
        self._http = http
        self._browser = browser
        self._apify = apify

    async def fetch(self, url: str) -> Page | FetchFailure:
        host = urlsplit(url).hostname or ""
        try:
            if not await self._robots.allowed(url):
                return FetchFailure(url, "robots", "the site asks not to be crawled")
            await self._limiter.acquire(host, await self._robots.crawl_delay(url))
        except TimeoutError:
            return FetchFailure(url, "timeout", "waited too long for a turn on this site")

        first = await self._http.fetch(url)
        if isinstance(first, Page):
            return first
        if isinstance(first, NeedsBrowser):
            thin = first.thin
            if self._browser is None:
                return thin if len(thin.text) >= 200 else FetchFailure(url, "irrelevant", "the page has no readable text")
            second = await self._browser.fetch(url)
            if isinstance(second, Page):
                return second
            failure = second if isinstance(second, FetchFailure) else FetchFailure(url, "error")
            if failure.reason == "blocked":
                return failure
            if len(thin.text) >= 200:
                return thin  # the plain version had some content: better than nothing
            return await self._apify_or(failure, url)
        if first.reason in ("blocked", "robots", "irrelevant"):
            return first  # never escalate past a block
        return await self._apify_or(first, url)

    async def _apify_or(self, failure: FetchFailure, url: str) -> Page | FetchFailure:
        if self._apify is None:
            return failure
        res = await self._apify.fetch(url)
        return res if isinstance(res, Page) else failure
