import httpx
import pytest
from fakeredis import FakeAsyncRedis

from quarry_engine.guard.browser import make_route_handler
from quarry_engine.guard.ratelimit import DomainLimiter, Slots
from quarry_engine.guard.robots import Robots
from quarry_engine.guard.ssrf import FetchResult, UnsafeUrlError

UA = "QuarryBot/1.0 (+https://quarry.test/bot)"


def result(status: int, body: str = "") -> FetchResult:
    return FetchResult(url="x", status=status, content_type="text/plain", body=body.encode(), truncated=False, headers={})


# ---------- robots ----------


async def test_robots_disallow_and_allow_rules() -> None:
    txt = "User-agent: *\nDisallow: /private/\nCrawl-delay: 5\n\nUser-agent: QuarryBot\nDisallow: /nobots/\nAllow: /\n"
    calls: list[str] = []

    async def fetch(url: str) -> FetchResult:
        calls.append(url)
        return result(200, txt)

    r = Robots(UA, fetcher=fetch)
    assert await r.allowed("https://s.test/page") is True
    assert await r.allowed("https://s.test/nobots/x") is False
    assert await r.allowed("https://s.test/private/x") is True  # the QuarryBot group replaces "*"
    assert calls == ["https://s.test/robots.txt"]  # fetched once, then cached


async def test_robots_star_group_and_crawl_delay() -> None:
    async def fetch(url: str) -> FetchResult:
        return result(200, "User-agent: *\nDisallow: /private/\nCrawl-delay: 5\n")

    r = Robots(UA, fetcher=fetch)
    assert await r.allowed("https://s.test/private/a") is False
    assert await r.allowed("https://s.test/public") is True
    assert await r.crawl_delay("https://s.test/public") == 5.0


async def test_missing_robots_allows_everything_but_unreadable_robots_allows_nothing() -> None:
    async def missing(url: str) -> FetchResult:
        return result(404)

    async def broken(url: str) -> FetchResult:
        return result(503)

    async def unsafe(url: str) -> FetchResult:
        raise UnsafeUrlError("The page could not be reached")

    assert await Robots(UA, fetcher=missing).allowed("https://a.test/x") is True
    assert await Robots(UA, fetcher=broken).allowed("https://a.test/x") is False
    assert await Robots(UA, fetcher=unsafe).allowed("https://a.test/x") is False


async def test_robots_cache_expires() -> None:
    now = [0.0]
    count = [0]

    async def fetch(url: str) -> FetchResult:
        count[0] += 1
        return result(200, "User-agent: *\nAllow: /\n")

    r = Robots(UA, fetcher=fetch, clock=lambda: now[0])
    await r.allowed("https://s.test/a")
    await r.allowed("https://s.test/b")
    assert count[0] == 1
    now[0] = 4000.0
    await r.allowed("https://s.test/c")
    assert count[0] == 2


# ---------- rate limit ----------


async def test_domain_limiter_makes_the_second_request_wait() -> None:
    redis = FakeAsyncRedis()
    slept: list[float] = []

    async def fake_sleep(s: float) -> None:
        slept.append(s)
        await redis.delete("quarry:domain:s.test")  # time passes: the turn is free again

    lim = DomainLimiter(redis, default_interval=2.0, sleep=fake_sleep)
    await lim.acquire("s.test")
    assert slept == []
    await lim.acquire("S.test")  # host names are case-insensitive
    assert len(slept) == 1


async def test_domain_limiter_honours_a_longer_crawl_delay_and_gives_up() -> None:
    redis = FakeAsyncRedis()

    async def no_sleep(s: float) -> None:
        return None

    lim = DomainLimiter(redis, default_interval=1.0, sleep=no_sleep, max_wait=1.0)
    await lim.acquire("s.test", crawl_delay=10.0)
    assert 1000 < await redis.pttl("quarry:domain:s.test") <= 10_000
    with pytest.raises(TimeoutError):
        await lim.acquire("s.test", crawl_delay=10.0)


async def test_slots_cap_concurrency_and_release() -> None:
    slots = Slots(FakeAsyncRedis())
    a = await slots.try_acquire("org:1", 2)
    b = await slots.try_acquire("org:1", 2)
    c = await slots.try_acquire("org:1", 2)
    assert a and b and c is None
    assert await slots.try_acquire("org:2", 2)  # another organization has its own slots
    await slots.release("org:1", a)
    assert await slots.try_acquire("org:1", 2)


async def test_slots_expire_so_a_crash_cannot_hold_capacity() -> None:
    redis = FakeAsyncRedis()
    slots = Slots(redis, ttl_seconds=-1)  # already expired when taken
    assert await slots.try_acquire("g", 1)
    assert await slots.try_acquire("g", 1)  # the expired holder was dropped


# ---------- browser route guard ----------


class FakeRoute:
    def __init__(self) -> None:
        self.aborted: str | None = None
        self.continued = False

    async def abort(self, error_code: str | None = None) -> None:
        self.aborted = error_code or "failed"

    async def continue_(self) -> None:
        self.continued = True


class FakeRequest:
    def __init__(self, url: str) -> None:
        self.url = url


async def test_browser_guard_blocks_every_internal_request_including_subresources() -> None:
    table = {"site.test": ["93.184.216.34"], "cdn.test": ["93.184.216.35"], "rebind.test": ["10.0.0.9"]}

    async def resolver(host: str) -> list[str]:
        return table[host]

    blocked: list[tuple[str, str]] = []
    handler = make_route_handler(lambda u, why: blocked.append((u, why)), resolver)

    ok = FakeRoute()
    await handler(ok, FakeRequest("https://site.test/app.js"))
    assert ok.continued and ok.aborted is None

    for bad in (
        "http://169.254.169.254/latest/meta-data/",
        "http://127.0.0.1:8080/admin",
        "https://rebind.test/pixel.gif",
        "file:///etc/passwd",
        "ftp://site.test/x",
        "http://localhost/",
        "https://site.test:6379/",
    ):
        route = FakeRoute()
        await handler(route, FakeRequest(bad))
        assert route.aborted == "blockedbyclient", bad
        assert not route.continued, bad
    assert len(blocked) == 7

    for local in ("data:text/plain,hi", "blob:https://site.test/1", "about:blank"):
        route = FakeRoute()
        await handler(route, FakeRequest(local))
        assert route.continued, local


def test_httpx_is_importable() -> None:
    assert httpx.__version__
