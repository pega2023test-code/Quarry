"""robots.txt: fetched once per host (through the same SSRF-safe fetch), cached, and obeyed.

Rules we follow
  * a missing robots.txt (404 and other 4xx) means everything is allowed;
  * a robots.txt we could not read (5xx, network error) means NOT allowed for a short while: when in doubt, do not crawl;
  * Disallow/Allow are matched for our user agent first, then for "*";
  * Crawl-delay is returned so the rate limiter can honour it.
"""

from __future__ import annotations

import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from urllib.parse import urlsplit
from urllib.robotparser import RobotFileParser

from quarry_engine.guard.ssrf import FetchResult, UnsafeUrlError, safe_fetch

Fetcher = Callable[[str], Awaitable[FetchResult]]

OK_TTL_SECONDS = 3600.0
FAILED_TTL_SECONDS = 300.0
MAX_ROBOTS_BYTES = 500_000


@dataclass
class _Entry:
    parser: RobotFileParser | None  # None = could not read: nothing is allowed
    expires: float


class Robots:
    def __init__(self, user_agent: str, fetcher: Fetcher | None = None, clock: Callable[[], float] = time.monotonic) -> None:
        self._ua = user_agent
        self._token = user_agent.split("/")[0]  # "QuarryBot"
        self._fetch = fetcher or self._default_fetch
        self._clock = clock
        self._cache: dict[str, _Entry] = {}

    async def _default_fetch(self, url: str) -> FetchResult:
        return await safe_fetch(url, user_agent=self._ua, max_bytes=MAX_ROBOTS_BYTES, timeout=10.0)

    async def _entry(self, url: str) -> _Entry:
        parts = urlsplit(url)
        origin = f"{parts.scheme}://{parts.netloc}"
        hit = self._cache.get(origin)
        if hit and hit.expires > self._clock():
            return hit
        entry = await self._load(origin)
        self._cache[origin] = entry
        return entry

    async def _load(self, origin: str) -> _Entry:
        try:
            res = await self._fetch(f"{origin}/robots.txt")
        except UnsafeUrlError:
            return _Entry(None, self._clock() + FAILED_TTL_SECONDS)
        if 500 <= res.status < 600:
            return _Entry(None, self._clock() + FAILED_TTL_SECONDS)
        parser = RobotFileParser()
        if res.status >= 400:
            parser.parse([])  # no robots.txt: allow all
        else:
            parser.parse(res.body.decode("utf-8", errors="replace").splitlines())
        return _Entry(parser, self._clock() + OK_TTL_SECONDS)

    async def allowed(self, url: str) -> bool:
        entry = await self._entry(url)
        if entry.parser is None:
            return False
        return entry.parser.can_fetch(self._token, url)

    async def crawl_delay(self, url: str) -> float | None:
        entry = await self._entry(url)
        if entry.parser is None:
            return None
        delay = entry.parser.crawl_delay(self._token)
        return float(delay) if delay is not None else None
