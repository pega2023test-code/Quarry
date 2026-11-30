"""SSRF guard for the headless browser (Playwright / crawl4ai).

The browser does its own DNS and connections, so the transport pinning used for httpx is not possible here. Instead EVERY
request the page makes (the document, redirects, scripts, images, XHR, iframes) is intercepted and checked first; anything that
fails is aborted. Only http and https leave the machine; data:, blob: and about: never touch the network.

This leaves a small DNS-rebinding window between our check and the browser's own lookup. Close it with network-level egress
rules on the engine's host (block private ranges and the metadata address). The guard here is the first layer, not the only one.
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from typing import Any, Protocol

from quarry_engine.guard.ssrf import Resolver, UnsafeUrlError, check_url, system_resolver

_LOCAL_SCHEMES = ("data:", "blob:", "about:")


class RouteLike(Protocol):
    async def abort(self, error_code: str | None = None) -> None: ...
    async def continue_(self) -> None: ...


class RequestLike(Protocol):
    @property
    def url(self) -> str: ...


BlockedCallback = Callable[[str, str], None]


def make_route_handler(
    on_blocked: BlockedCallback | None = None, resolver: Resolver = system_resolver
) -> Callable[[RouteLike, RequestLike], Awaitable[None]]:
    """A handler for `page.route("**/*", handler)` / `context.route(...)`."""

    async def handler(route: RouteLike, request: RequestLike) -> None:
        url = request.url
        if url.lower().startswith(_LOCAL_SCHEMES):
            await route.continue_()
            return
        try:
            await check_url(url, resolver)
        except UnsafeUrlError as exc:
            if on_blocked:
                on_blocked(url, str(exc))
            await route.abort("blockedbyclient")
            return
        await route.continue_()

    return handler


async def install_route_guard(target: Any, on_blocked: BlockedCallback | None = None, resolver: Resolver = system_resolver) -> None:
    """Install the guard on a Playwright page or browser context (it is checked on every request, subresources included)."""
    await target.route("**/*", make_route_handler(on_blocked, resolver))
    await block_websockets(target, on_blocked)


async def block_websockets(target: Any, on_blocked: BlockedCallback | None = None) -> None:
    """A page has no business opening a WebSocket in a crawl, and route() does not see them: refuse every one (blind internal port probing)."""

    async def refuse(ws: Any) -> None:
        if on_blocked:
            on_blocked(str(ws.url), "websockets are not allowed")
        await ws.close()

    await target.route_web_socket("**/*", refuse)
