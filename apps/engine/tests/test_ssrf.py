"""The same cases as packages/providers/src/net/safeFetch.test.ts, plus what only a crawler needs (http, redirects, pinning, caps)."""

import httpx
import pytest

from quarry_engine.guard.ssrf import (
    SafeTransport,
    UnsafeUrlError,
    assert_safe_url_shape,
    check_url,
    is_private_address,
    resolve_public,
    safe_fetch,
)

BLOCKED = [
    "127.0.0.1",
    "127.255.0.9",
    "10.1.2.3",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.1",
    "169.254.169.254",  # cloud metadata
    "100.64.0.1",  # CGNAT
    "0.0.0.0",
    "224.0.0.1",
    "255.255.255.255",
    "::1",
    "::",
    "fe80::1",
    "fd00::1",
    "fc12:3456::1",
    "::ffff:127.0.0.1",
    "::ffff:169.254.169.254",
    "::ffff:a9fe:a9fe",  # 169.254.169.254, hex form
    "64:ff9b::a00:1",
    "ff02::1",
    "not-an-ip",
]
ALLOWED = ["8.8.8.8", "1.1.1.1", "172.32.0.1", "192.169.0.1", "100.128.0.1", "2606:4700:4700::1111", "::ffff:8.8.8.8"]


@pytest.mark.parametrize("ip", BLOCKED)
def test_blocks_private_addresses(ip: str) -> None:
    assert is_private_address(ip) is True


@pytest.mark.parametrize("ip", ALLOWED)
def test_allows_public_addresses(ip: str) -> None:
    assert is_private_address(ip) is False


@pytest.mark.parametrize(
    "url",
    [
        "file:///etc/passwd",
        "gopher://example.com",
        "ftp://example.com/x",
        "http://127.0.0.1/x",
        "https://127.0.0.1/x",
        "https://[::1]/x",
        "http://169.254.169.254/latest/meta-data",
        "https://example.com:8443/x",
        "http://example.com:22/x",
        "https://user:pass@example.com/x",
        "https://localhost/x",
        "http://app.localhost/x",
        "https://metadata.google.internal/x",
        "http://printer.local/",
        "not a url",
        "http:///nohost",
    ],
)
def test_refuses_unsafe_shapes(url: str) -> None:
    with pytest.raises(UnsafeUrlError):
        assert_safe_url_shape(url)


def test_accepts_plain_public_http_and_https() -> None:
    assert assert_safe_url_shape("https://example.com/a").host == "example.com"
    assert assert_safe_url_shape("http://example.com/a").host == "example.com"
    assert assert_safe_url_shape("https://example.com:443/a").host == "example.com"


def fake_resolver(table: dict[str, list[str]]):
    async def resolve(host: str) -> list[str]:
        if host not in table:
            raise UnsafeUrlError("The address could not be found")
        return table[host]

    return resolve


async def test_refuses_names_that_resolve_to_private_addresses() -> None:
    r = fake_resolver({"evil.test": ["10.0.0.5"], "mixed.test": ["8.8.8.8", "169.254.169.254"], "ok.test": ["8.8.8.8"]})
    with pytest.raises(UnsafeUrlError):
        await resolve_public("evil.test", r)
    with pytest.raises(UnsafeUrlError):
        await resolve_public("mixed.test", r)  # one bad address refuses the host
    assert await resolve_public("ok.test", r) == ["8.8.8.8"]
    with pytest.raises(UnsafeUrlError):
        await check_url("https://evil.test/x", r)
    with pytest.raises(UnsafeUrlError):
        await resolve_public("127.0.0.1", r)


async def test_refuses_a_private_literal_before_any_network_access() -> None:
    def boom(request: httpx.Request) -> httpx.Response:  # pragma: no cover - must never run
        raise AssertionError("network was touched")

    t = SafeTransport(inner=httpx.MockTransport(boom), resolver=fake_resolver({}))
    with pytest.raises(UnsafeUrlError):
        await safe_fetch("http://10.0.0.5/secret", user_agent="t", transport=t)


async def test_connects_to_the_validated_address_with_the_real_host_name() -> None:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, text="hello", headers={"content-type": "text/html"})

    t = SafeTransport(inner=httpx.MockTransport(handler), resolver=fake_resolver({"site.test": ["93.184.216.34"]}))
    res = await safe_fetch("https://site.test/page", user_agent="QuarryBot/1.0", transport=t)
    assert res.status == 200 and res.body == b"hello"
    assert seen[0].url.host == "93.184.216.34"
    assert seen[0].headers["host"] == "site.test"
    assert seen[0].extensions["sni_hostname"] == "site.test"
    assert seen[0].headers["user-agent"] == "QuarryBot/1.0"


async def test_revalidates_every_redirect_hop() -> None:
    hops: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        hops.append(request.headers["host"])
        if request.headers["host"] == "site.test":
            return httpx.Response(302, headers={"location": "http://internal.test/admin"})
        return httpx.Response(200, text="secret")  # pragma: no cover - must never be reached

    r = fake_resolver({"site.test": ["93.184.216.34"], "internal.test": ["10.1.1.1"]})
    with pytest.raises(UnsafeUrlError):
        await safe_fetch("https://site.test/", user_agent="t", transport=SafeTransport(inner=httpx.MockTransport(handler), resolver=r))
    assert hops == ["site.test"]


async def test_refuses_a_redirect_to_a_metadata_literal_and_to_another_scheme() -> None:
    for location in ("http://169.254.169.254/latest/meta-data", "file:///etc/passwd", "gopher://x"):

        def handler(request: httpx.Request, loc: str = location) -> httpx.Response:
            return httpx.Response(301, headers={"location": loc})

        t = SafeTransport(inner=httpx.MockTransport(handler), resolver=fake_resolver({"site.test": ["93.184.216.34"]}))
        with pytest.raises(UnsafeUrlError):
            await safe_fetch("https://site.test/", user_agent="t", transport=t)


async def test_follows_a_safe_redirect() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/old":
            return httpx.Response(301, headers={"location": "/new"})
        return httpx.Response(200, text="new page")

    t = SafeTransport(inner=httpx.MockTransport(handler), resolver=fake_resolver({"site.test": ["93.184.216.34"]}))
    res = await safe_fetch("https://site.test/old", user_agent="t", transport=t)
    assert res.body == b"new page" and res.url == "https://site.test/new"


async def test_stops_after_too_many_redirects() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(302, headers={"location": "/loop"})

    t = SafeTransport(inner=httpx.MockTransport(handler), resolver=fake_resolver({"site.test": ["93.184.216.34"]}))
    with pytest.raises(UnsafeUrlError, match="redirects"):
        await safe_fetch("https://site.test/loop", user_agent="t", transport=t)


async def test_caps_the_body() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, content=b"x" * 10_000)

    t = SafeTransport(inner=httpx.MockTransport(handler), resolver=fake_resolver({"site.test": ["93.184.216.34"]}))
    res = await safe_fetch("https://site.test/", user_agent="t", transport=t, max_bytes=1000)
    assert len(res.body) == 1000 and res.truncated is True


async def test_a_network_failure_is_a_plain_error() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("connection refused to 10.0.0.1:5432")

    t = SafeTransport(inner=httpx.MockTransport(handler), resolver=fake_resolver({"site.test": ["93.184.216.34"]}))
    with pytest.raises(UnsafeUrlError) as err:
        await safe_fetch("https://site.test/", user_agent="t", transport=t)
    assert "10.0.0.1" not in str(err.value)
