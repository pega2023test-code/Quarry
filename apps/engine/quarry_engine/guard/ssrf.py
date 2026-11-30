"""SSRF guard: nothing the engine fetches may reach a private, loopback, link-local or otherwise internal address.

Mirrors packages/providers/src/net/safeFetch.ts (same blocked ranges, same shape rules) with the differences a crawler needs:
http and https are both allowed (crawled sites are what they are), on ports 80 and 443 only.

Layers
  1. shape: scheme, port, credentials, literal IPs, obviously internal host names (no DNS needed);
  2. resolution: EVERY address a host resolves to must be public;
  3. pinning: the httpx transport connects to the address it validated (no DNS-rebinding window between check and connect);
  4. redirects: followed by hand, each hop validated again;
  5. caps: response size and total time.
For the browser see guard/browser.py. Deployment should ALSO restrict egress at the network level (defense in depth).
"""

from __future__ import annotations

import asyncio
import ipaddress
import re
import socket
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from urllib.parse import urljoin, urlsplit

import httpx


class UnsafeUrlError(Exception):
    """The address is not one the engine may fetch. The message is safe to show to a person."""


_BLOCKED_V4 = [
    ipaddress.ip_network(n)
    for n in (
        "0.0.0.0/8",  # "this" network
        "10.0.0.0/8",  # private
        "100.64.0.0/10",  # CGNAT
        "127.0.0.0/8",  # loopback
        "169.254.0.0/16",  # link-local, incl. the cloud metadata address 169.254.169.254
        "172.16.0.0/12",  # private
        "192.0.0.0/24",  # IETF protocol assignments
        "192.0.2.0/24",  # TEST-NET-1
        "192.88.99.0/24",  # 6to4 relay
        "192.168.0.0/16",  # private
        "198.18.0.0/15",  # benchmarking
        "198.51.100.0/24",  # TEST-NET-2
        "203.0.113.0/24",  # TEST-NET-3
        "224.0.0.0/4",  # multicast
        "240.0.0.0/4",  # reserved + broadcast
    )
]

_BLOCKED_V6 = [
    ipaddress.ip_network(n)
    for n in (
        "::/128",  # unspecified
        "::1/128",  # loopback
        "64:ff9b::/96",  # NAT64 (can reach v4 internals)
        "64:ff9b:1::/48",  # local-use NAT64
        "2002::/16",  # 6to4 (embeds an IPv4 address)
        "2001::/32",  # Teredo (embeds an IPv4 address)
        "fc00::/7",  # unique-local
        "fe80::/10",  # link-local
        "ff00::/8",  # multicast
        "2001:db8::/32",  # documentation
    )
]

_INTERNAL_NAME = re.compile(r"^(localhost|.*\.localhost|.*\.local|.*\.internal|.*\.localdomain)$", re.IGNORECASE)
_ALLOWED_PORTS = {None, 80, 443}


def is_private_address(ip: str) -> bool:
    """True for any address a server-side fetch must never reach. Anything that is not an IP at all counts as private."""
    try:
        addr = ipaddress.ip_address(ip.split("%")[0])
    except ValueError:
        return True
    if isinstance(addr, ipaddress.IPv6Address):
        # IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible (::a.b.c.d): judge the embedded v4 address.
        if addr.ipv4_mapped is not None:
            return _blocked_v4(addr.ipv4_mapped)
        packed = addr.packed
        if packed[:12] == b"\x00" * 12:
            return _blocked_v4(ipaddress.IPv4Address(packed[12:]))
        return any(addr in net for net in _BLOCKED_V6)
    return _blocked_v4(addr)


def _blocked_v4(addr: ipaddress.IPv4Address) -> bool:
    return any(addr in net for net in _BLOCKED_V4)


def assert_safe_url_shape(raw: str) -> httpx.URL:
    """Static checks that need no DNS: scheme, port, credentials, literal IPs, internal names."""
    try:
        parts = urlsplit(raw)
        port = parts.port
        host = parts.hostname
    except ValueError as exc:
        raise UnsafeUrlError("Invalid URL") from exc
    if parts.scheme not in ("http", "https"):
        raise UnsafeUrlError("Only http and https addresses are allowed")
    if not host:
        raise UnsafeUrlError("Invalid URL")
    if port not in _ALLOWED_PORTS:
        raise UnsafeUrlError("Only the default web ports are allowed")
    if parts.username or parts.password:
        raise UnsafeUrlError("Addresses with credentials are not allowed")
    if _is_ip_literal(host):
        if is_private_address(host):
            raise UnsafeUrlError("The address points at a private network")
    elif _INTERNAL_NAME.match(host):
        raise UnsafeUrlError("The address points at an internal host")
    return httpx.URL(raw)


def _is_ip_literal(host: str) -> bool:
    try:
        ipaddress.ip_address(host.split("%")[0])
    except ValueError:
        return False
    return True


Resolver = Callable[[str], Awaitable[list[str]]]


async def system_resolver(host: str) -> list[str]:
    loop = asyncio.get_running_loop()
    try:
        infos = await loop.getaddrinfo(host, None, type=socket.SOCK_STREAM)
    except socket.gaierror as exc:
        raise UnsafeUrlError("The address could not be found") from exc
    return sorted({str(info[4][0]) for info in infos})


async def resolve_public(host: str, resolver: Resolver = system_resolver) -> list[str]:
    """All addresses of `host`, each checked. One private address among them refuses the whole host."""
    if _is_ip_literal(host):
        addresses = [host.split("%")[0]]
    else:
        addresses = await resolver(host)
    if not addresses:
        raise UnsafeUrlError("The address could not be found")
    for a in addresses:
        if is_private_address(a):
            raise UnsafeUrlError("The address points at a private network")
    return addresses


async def check_url(raw: str, resolver: Resolver = system_resolver) -> httpx.URL:
    """Shape plus DNS. Used where the connection itself cannot be pinned (the browser's request interception)."""
    url = assert_safe_url_shape(raw)
    await resolve_public(url.host, resolver)
    return url


class SafeTransport(httpx.AsyncBaseTransport):
    """Connects only to an address it has just validated, whatever the URL's host name says.

    The request is rewritten to the validated IP, with the original Host header and TLS server name, so the certificate is
    still checked against the real host name.
    """

    def __init__(self, inner: httpx.AsyncBaseTransport | None = None, resolver: Resolver = system_resolver) -> None:
        self._inner = inner or httpx.AsyncHTTPTransport(retries=0)
        self._resolver = resolver

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        url = assert_safe_url_shape(str(request.url))
        addresses = await resolve_public(url.host, self._resolver)
        host = url.host
        ip = addresses[0]
        target = ip if ":" not in ip else f"[{ip}]"
        request.headers["Host"] = request.headers.get("Host", host if url.port is None else f"{host}:{url.port}")
        request.url = request.url.copy_with(host=target.strip("[]"))
        request.extensions = {**request.extensions, "sni_hostname": host}
        return await self._inner.handle_async_request(request)

    async def aclose(self) -> None:
        await self._inner.aclose()


@dataclass
class FetchResult:
    url: str
    status: int
    content_type: str
    body: bytes
    truncated: bool
    headers: dict[str, str]


MAX_REDIRECTS = 5


async def safe_fetch(
    url: str,
    *,
    user_agent: str,
    max_bytes: int = 2_000_000,
    timeout: float = 20.0,  # noqa: ASYNC109 - passed to asyncio.timeout below
    transport: httpx.AsyncBaseTransport | None = None,
    resolver: Resolver = system_resolver,
    extra_headers: dict[str, str] | None = None,
) -> FetchResult:
    """GET a public web page. Redirects are followed by hand (each hop validated), the body and the time are capped."""
    headers = {"User-Agent": user_agent, "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.5"}
    headers.update(extra_headers or {})
    current = url
    try:
        async with asyncio.timeout(timeout):
            async with httpx.AsyncClient(
                transport=transport or SafeTransport(resolver=resolver), follow_redirects=False, timeout=timeout
            ) as client:
                for _ in range(MAX_REDIRECTS + 1):
                    assert_safe_url_shape(current)
                    async with client.stream("GET", current, headers=headers) as resp:
                        if resp.is_redirect and resp.headers.get("location"):
                            current = urljoin(current, resp.headers["location"])
                            continue
                        body = bytearray()
                        truncated = False
                        async for chunk in resp.aiter_bytes():
                            body.extend(chunk)
                            if len(body) > max_bytes:
                                del body[max_bytes:]
                                truncated = True
                                break
                        return FetchResult(
                            url=current,
                            status=resp.status_code,
                            content_type=resp.headers.get("content-type", ""),
                            body=bytes(body),
                            truncated=truncated,
                            headers={k.lower(): v for k, v in resp.headers.items()},
                        )
                raise UnsafeUrlError("Too many redirects")
    except TimeoutError as exc:
        raise UnsafeUrlError("The page took too long to answer") from exc
    except httpx.HTTPError as exc:
        raise UnsafeUrlError("The page could not be reached") from exc
