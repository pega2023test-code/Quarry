"""BrowserFetcher: renders a JavaScript page with crawl4ai (Playwright underneath).

Every request the page makes (the document, redirects, scripts, images, XHR, iframes) goes through the SSRF route guard
(guard/browser.py) before it leaves the machine. robots.txt was already checked by the ladder; here we also tell crawl4ai
to identify as QuarryBot.
"""

from __future__ import annotations

import asyncio
import logging
from typing import Any

from quarry_engine.fetch.ladder import FetchFailure, Page
from quarry_engine.fetch.text import looks_like_bot_wall
from quarry_engine.guard.browser import block_websockets, make_route_handler
from quarry_engine.guard.ssrf import UnsafeUrlError, assert_safe_url_shape

log = logging.getLogger("quarry.browser")


class BrowserFetcher:
    def __init__(self, user_agent: str, timeout: float = 45.0, max_chars: int = 20_000) -> None:
        self._ua = user_agent
        self._timeout = timeout
        self._max_chars = max_chars
        self._crawler: Any = None
        self._lock = asyncio.Lock()

    async def _get_crawler(self) -> Any:
        async with self._lock:
            if self._crawler is None:
                from crawl4ai import AsyncWebCrawler, BrowserConfig

                crawler = AsyncWebCrawler(config=BrowserConfig(headless=True, user_agent=self._ua, verbose=False, java_script_enabled=True))

                async def on_context(page: Any, context: Any, **_: Any) -> Any:
                    # EVERY request from this browser, subresources included, is checked first.
                    await context.route("**/*", make_route_handler(lambda url, why: log.warning("browser request blocked: %s", why)))
                    await block_websockets(context)
                    return page

                crawler.crawler_strategy.set_hook("on_page_context_created", on_context)
                await crawler.start()
                self._crawler = crawler
            return self._crawler

    async def fetch(self, url: str) -> Page | FetchFailure:
        try:
            assert_safe_url_shape(url)
        except UnsafeUrlError as exc:
            return FetchFailure(url, "error", str(exc))
        try:
            from crawl4ai import CacheMode, CrawlerRunConfig

            crawler = await self._get_crawler()
            cfg = CrawlerRunConfig(
                cache_mode=CacheMode.BYPASS, page_timeout=int(self._timeout * 1000), wait_until="domcontentloaded", user_agent=self._ua
            )
            async with asyncio.timeout(self._timeout + 15):
                result = await crawler.arun(url=url, config=cfg)
        except TimeoutError:
            return FetchFailure(url, "timeout", "the page took too long to render")
        except Exception as exc:  # noqa: BLE001 - browser failures vary; never show their text
            log.error("browser fetch failed: %s", type(exc).__name__)
            return FetchFailure(url, "error", "the page could not be rendered")
        text = str(result.markdown or "")[: self._max_chars]
        status = int(result.status_code or 0)
        if looks_like_bot_wall(status, text):
            return FetchFailure(url, "blocked", "the site asks visitors to prove they are human")
        if not result.success or len(text.strip()) < 100:
            return FetchFailure(url, "error" if not result.success else "irrelevant", "the page has no readable text")
        title = ""
        meta = getattr(result, "metadata", None) or {}
        if isinstance(meta, dict):
            title = str(meta.get("title") or "")[:300]
        return Page(url, str(result.redirected_url or url), "browser", title, "", text)

    async def aclose(self) -> None:
        if self._crawler is not None:
            await self._crawler.close()
            self._crawler = None
