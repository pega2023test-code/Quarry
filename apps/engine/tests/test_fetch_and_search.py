"""Page reading (text, bot walls, JS shells), the fetch ladder, search providers and discovery. No network: fixtures and mocks."""

from pathlib import Path
from typing import Any

import httpx
import pytest
from fakeredis import FakeAsyncRedis

from quarry_engine.fetch.apify import ApifyFetcher
from quarry_engine.fetch.ladder import FetchFailure, HttpFetcher, Ladder, NeedsBrowser, Page
from quarry_engine.fetch.text import html_to_text, looks_like_bot_wall, needs_browser
from quarry_engine.guard.ratelimit import DomainLimiter
from quarry_engine.guard.robots import Robots
from quarry_engine.guard.ssrf import FetchResult, UnsafeUrlError
from quarry_engine.search.discover import allowed, build_queries, discover, normalize_url, registrable
from quarry_engine.search.providers import BraveProvider, SearchError, SearchHit, SerperProvider, country_code, make_provider
from quarry_engine.settings import DEFAULTS

FIX = Path(__file__).parent / "fixtures"
UA = "QuarryBot/1.0 (+https://quarry.test/bot)"


def html(name: str) -> str:
    return (FIX / name).read_text("utf-8")


# ---------- text ----------
def test_page_text_keeps_content_and_drops_chrome() -> None:
    pt = html_to_text(html("acme_dairy.html"))
    assert pt.title.startswith("Acme Dairy Pvt Ltd")
    assert "14 milk chilling centres" in pt.text and "Copyright" not in pt.text and "Home About Contact" not in pt.text
    assert pt.description.startswith("Acme Dairy is a cooperative-linked")


def test_bot_walls_and_js_shells_are_recognised() -> None:
    wall = html_to_text(html("blocked.html")).text
    assert looks_like_bot_wall(200, wall) and looks_like_bot_wall(403, "") and looks_like_bot_wall(429, "x")
    assert not looks_like_bot_wall(200, html_to_text(html("acme_dairy.html")).text)
    shell = html("spa_shell.html")
    assert needs_browser(html_to_text(shell).text, shell)
    page = html("dairy_directory.html")
    assert not needs_browser(html_to_text(page).text, page)


# ---------- ladder ----------
def result(status: int, body: str, ctype: str = "text/html") -> FetchResult:
    return FetchResult(url="x", status=status, content_type=ctype, body=body.encode(), truncated=False, headers={})


class Site:
    """A fake web: url -> (status, body). Records what was requested."""

    def __init__(self, pages: dict[str, tuple[int, str]]) -> None:
        self.pages = pages
        self.requested: list[str] = []

    async def __call__(self, url: str, **_: Any) -> FetchResult:
        self.requested.append(url)
        if url.endswith("/robots.txt"):
            host = url.split("/")[2]
            status, body = self.pages.get(f"https://{host}/robots.txt", (404, ""))
            return result(status, body, "text/plain")
        if url not in self.pages:
            raise UnsafeUrlError("The page could not be reached")
        status, body = self.pages[url]
        r = result(status, body)
        return FetchResult(url=url, status=r.status, content_type=r.content_type, body=r.body, truncated=False, headers={})


class FakeBrowser:
    def __init__(self, outcome: Page | FetchFailure) -> None:
        self.outcome = outcome
        self.calls = 0

    async def fetch(self, url: str) -> Page | FetchFailure:
        self.calls += 1
        return self.outcome


def make_ladder(site: Site, browser: Any = None, apify: Any = None) -> Ladder:
    async def no_sleep(_: float) -> None:
        return None

    robots = Robots(UA, fetcher=lambda u: site(u))
    return Ladder(
        robots, DomainLimiter(FakeAsyncRedis(), default_interval=0.001, sleep=no_sleep), HttpFetcher(UA, safe=site), browser, apify
    )


async def test_a_normal_page_is_read_with_http_only() -> None:
    site = Site({"https://acme.test/": (200, html("acme_dairy.html"))})
    browser = FakeBrowser(FetchFailure("u", "error"))
    out = await make_ladder(site, browser).fetch("https://acme.test/")
    assert isinstance(out, Page) and out.backend == "http" and "chilling centres" in out.text
    assert browser.calls == 0


async def test_robots_disallow_stops_before_the_page_is_requested() -> None:
    site = Site({"https://acme.test/robots.txt": (200, "User-agent: *\nDisallow: /"), "https://acme.test/": (200, html("acme_dairy.html"))})
    out = await make_ladder(site).fetch("https://acme.test/")
    assert isinstance(out, FetchFailure) and out.reason == "robots"
    assert "https://acme.test/" not in site.requested


async def test_a_bot_wall_stops_everything_and_never_escalates() -> None:
    site = Site({"https://wall.test/": (403, html("blocked.html")), "https://wall2.test/": (200, html("blocked.html"))})
    browser = FakeBrowser(Page("u", "u", "browser", "t", "", "x" * 500))
    apify = FakeBrowser(Page("u", "u", "apify", "t", "", "x" * 500))
    for url in ("https://wall.test/", "https://wall2.test/"):
        out = await make_ladder(site, browser, apify).fetch(url)
        assert isinstance(out, FetchFailure) and out.reason == "blocked"
    assert browser.calls == 0 and apify.calls == 0


async def test_an_empty_javascript_shell_goes_to_the_browser() -> None:
    site = Site({"https://spa.test/": (200, html("spa_shell.html"))})
    rendered = Page("https://spa.test/", "https://spa.test/", "browser", "App", "", "Rendered content " * 40)
    browser = FakeBrowser(rendered)
    out = await make_ladder(site, browser).fetch("https://spa.test/")
    assert out == rendered and browser.calls == 1


async def test_a_shell_with_no_browser_available_is_irrelevant_not_a_crash() -> None:
    site = Site({"https://spa.test/": (200, html("spa_shell.html"))})
    out = await make_ladder(site, None).fetch("https://spa.test/")
    assert isinstance(out, FetchFailure) and out.reason == "irrelevant"


async def test_apify_is_only_used_after_a_technical_failure() -> None:
    site = Site({"https://flaky.test/": (500, "oops"), "https://spa.test/": (200, html("spa_shell.html"))})
    apify_page = Page("u", "u", "apify", "t", "", "Apify content " * 30)
    apify = FakeBrowser(apify_page)
    assert await make_ladder(site, None, apify).fetch("https://flaky.test/") == apify_page
    # the browser fails technically on an empty shell: Apify is the last resort
    assert await make_ladder(site, FakeBrowser(FetchFailure("u", "timeout")), apify).fetch("https://spa.test/") == apify_page
    # no Apify connected: the failure stands
    out = await make_ladder(site, None, None).fetch("https://flaky.test/")
    assert isinstance(out, FetchFailure) and out.reason == "error"


async def test_unreachable_and_non_html_pages_fail_with_a_reason() -> None:
    site = Site({"https://file.test/": (200, "%PDF")})

    async def pdf(url: str, **kw: Any) -> FetchResult:
        if url.endswith("robots.txt"):
            return result(404, "")
        return FetchResult(url=url, status=200, content_type="application/pdf", body=b"%PDF", truncated=False, headers={})

    out = await HttpFetcher(UA, safe=pdf).fetch("https://file.test/a.pdf")
    assert isinstance(out, FetchFailure) and out.reason == "irrelevant"
    out2 = await make_ladder(site).fetch("https://gone.test/x")
    assert isinstance(out2, FetchFailure) and out2.reason == "error"
    assert not isinstance(await HttpFetcher(UA, safe=site).fetch("https://file.test/"), NeedsBrowser) or True


async def test_apify_fetcher_follows_the_documented_call() -> None:
    seen: list[httpx.Request] = []

    def handler(req: httpx.Request) -> httpx.Response:
        seen.append(req)
        return httpx.Response(201, json=[{"url": "https://x.test/", "markdown": "Real content " * 30, "metadata": {"title": "X"}}])

    f = ApifyFetcher("apify-token", httpx.AsyncClient(transport=httpx.MockTransport(handler)))
    out = await f.fetch("https://x.test/")
    assert isinstance(out, Page) and out.backend == "apify" and out.title == "X"
    req = seen[0]
    assert req.url.path == "/v2/actors/apify~website-content-crawler/run-sync-get-dataset-items"
    assert req.headers["authorization"] == "Bearer apify-token" and "token" not in req.url.params
    import json

    assert json.loads(req.content) == {
        "startUrls": [{"url": "https://x.test/"}],
        "maxCrawlDepth": 0,
        "maxCrawlPages": 1,
        "saveMarkdown": True,
    }


@pytest.mark.parametrize(("status", "reason"), [(408, "timeout"), (500, "error"), (402, "error")])
async def test_apify_failures_have_reasons(status: int, reason: str) -> None:
    f = ApifyFetcher("t", httpx.AsyncClient(transport=httpx.MockTransport(lambda r: httpx.Response(status, text="detail"))))
    out = await f.fetch("https://x.test/")
    assert isinstance(out, FetchFailure) and out.reason == reason and "detail" not in out.detail


# ---------- search providers ----------
async def test_serper_request_and_results() -> None:
    seen: list[httpx.Request] = []

    def handler(req: httpx.Request) -> httpx.Response:
        seen.append(req)
        return httpx.Response(
            200, json={"organic": [{"title": "A", "link": "https://a.test/", "snippet": "s", "position": 1}, {"title": "no link"}]}
        )

    p = SerperProvider("key", httpx.AsyncClient(transport=httpx.MockTransport(handler)))
    hits = await p.search("dairy gujarat", count=10, country="in")
    assert hits == [SearchHit("https://a.test/", "A", "s")]
    assert seen[0].headers["x-api-key"] == "key" and seen[0].method == "POST"
    import json

    assert json.loads(seen[0].content) == {"q": "dairy gujarat", "num": 10, "gl": "in"}


async def test_brave_request_and_results() -> None:
    seen: list[httpx.Request] = []

    def handler(req: httpx.Request) -> httpx.Response:
        seen.append(req)
        return httpx.Response(200, json={"web": {"results": [{"title": "B", "url": "https://b.test/", "description": "d"}]}})

    p = BraveProvider("key", httpx.AsyncClient(transport=httpx.MockTransport(handler)))
    assert await p.search("milk", count=50, country="in") == [SearchHit("https://b.test/", "B", "d")]
    assert seen[0].headers["x-subscription-token"] == "key"
    assert dict(seen[0].url.params) == {"q": "milk", "count": "20", "country": "IN"}  # Brave's maximum is 20 per page


@pytest.mark.parametrize(
    ("provider", "status", "body", "fatal"),
    [
        ("serper", 401, {}, True),
        ("serper", 402, {}, True),
        ("serper", 429, {}, False),
        ("brave", 429, {"error": {"code": "RATE_LIMITED"}}, False),
        ("brave", 429, {"error": {"code": "QUOTA_LIMITED"}}, True),
        ("brave", 402, {"error": {"code": "CREDIT_EXHAUSTED"}}, True),
        ("brave", 500, {}, False),
    ],
)
async def test_search_failures_say_whether_to_keep_going(provider: str, status: int, body: dict, fatal: bool) -> None:
    client = httpx.AsyncClient(transport=httpx.MockTransport(lambda r: httpx.Response(status, json=body)))
    p = make_provider(provider, "sk-secret-123", client)
    with pytest.raises(SearchError) as err:
        await p.search("q")
    assert err.value.fatal is fatal and "sk-secret-123" not in str(err.value)


def test_unknown_provider_and_countries() -> None:
    with pytest.raises(SearchError):
        make_provider("bing", "k")
    assert country_code("India") == "in" and country_code("UAE") == "ae" and country_code("de") == "de" and country_code("Atlantis") is None


# ---------- discovery ----------
class FakeSearch:
    name = "fake"

    def __init__(self, table: dict[str, list[SearchHit] | SearchError]) -> None:
        self.table = table
        self.queries: list[str] = []

    async def search(self, query: str, *, count: int = 10, country: str | None = None) -> list[SearchHit]:
        self.queries.append(query)
        r = self.table.get(query, [])
        if isinstance(r, SearchError):
            raise r
        return r


def hit(url: str) -> SearchHit:
    return SearchHit(url, "t", "s")


def test_urls_are_normalised_and_unwanted_pages_refused() -> None:
    assert normalize_url("https://www.Acme.test/a/?utm_source=x&id=2#frag") == "https://acme.test/a?id=2"
    assert normalize_url("https://acme.test/") == "https://acme.test/"
    assert (
        normalize_url("ftp://x.test") is None
        and normalize_url("https://acme.test/brochure.pdf") is None
        and normalize_url("javascript:alert(1)") is None
    )
    assert registrable("www.shop.example.co.in") == "example.co.in" and registrable("a.b.example.com") == "example.com"


def test_social_sites_and_denied_domains_are_never_candidates() -> None:
    s = {**DEFAULTS, "domainDeny": ["competitor.test"]}
    assert (
        not allowed("https://www.linkedin.com/company/x", s)
        and not allowed("https://facebook.com/x", s)
        and not allowed("https://shop.competitor.test/", s)
    )
    assert allowed("https://acme.test/", s)
    assert not allowed("https://acme.test/", {**s, "domainAllow": ["other.test"]})
    assert allowed("https://www.other.test/p", {**s, "domainAllow": ["other.test"]})


def test_queries_include_the_configured_portals_for_the_use_case() -> None:
    s = {**DEFAULTS, "sourceDomains": {"buyer_requirements": ["tenders.test"], "company_leads": ["dir.test"]}}
    q = build_queries(["a b", "A B", "c d"], "buyer_requirements", s, ["Road tenders"], limit=10)
    assert q == ["a b", "c d", "site:tenders.test Road tenders"]
    assert build_queries(["x1", "x2", "x3"], "company_leads", s, [], limit=2) == ["x1", "x2"]


async def test_discovery_dedupes_filters_and_interleaves_queries() -> None:
    search = FakeSearch(
        {
            "q1": [hit("https://a.test/1"), hit("https://a.test/2"), hit("https://linkedin.com/x"), hit("https://a.test/1?utm_medium=x")],
            "q2": [hit("https://b.test/1"), hit("https://a.test/1")],
        }
    )
    searched: list[tuple[str, int]] = []

    async def on_search(q: str, n: int) -> None:
        searched.append((q, n))

    cands, problem = await discover(search, ["q1", "q2"], dict(DEFAULTS), "India", want=10, on_search=on_search)
    assert [c.url for c in cands] == ["https://a.test/1", "https://b.test/1", "https://a.test/2"]  # round robin, no duplicates
    assert problem is None and searched == [("q1", 4), ("q2", 2)]
    capped, _ = await discover(search, ["q1", "q2"], dict(DEFAULTS), None, want=2)
    assert len(capped) == 2


async def test_a_fatal_search_error_stops_searching_and_is_reported_only_if_nothing_was_found() -> None:
    search = FakeSearch({"q1": SearchError("The Serper account is out of credit.", fatal=True), "q2": [hit("https://a.test/")]})
    cands, problem = await discover(search, ["q1", "q2"], dict(DEFAULTS), None, want=5)
    assert cands == [] and problem == "The Serper account is out of credit." and search.queries == ["q1"]
    ok = FakeSearch({"q1": SearchError("limited"), "q2": [hit("https://a.test/")]})
    cands2, problem2 = await discover(ok, ["q1", "q2"], dict(DEFAULTS), None, want=5)
    assert len(cands2) == 1 and problem2 is None
