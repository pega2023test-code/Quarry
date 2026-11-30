"""Discovery: run the plan's search queries (plus the configured directories and portals for the use case), and return a de-duplicated,
filtered list of candidate pages to read."""

from __future__ import annotations

import re
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from quarry_engine.search.providers import SearchError, SearchHit, SearchProvider, country_code

# Pages that need a login or are not a company's own public page: never candidates (also keeps us on the public-pages-only rule).
SKIP_DOMAINS = frozenset(
    {
        "facebook.com",
        "instagram.com",
        "linkedin.com",
        "twitter.com",
        "x.com",
        "youtube.com",
        "tiktok.com",
        "pinterest.com",
        "reddit.com",
        "quora.com",
        "wikipedia.org",
        "play.google.com",
        "apps.apple.com",
        "amazon.com",
        "amazon.in",
        "flipkart.com",
    }
)
_TRACKING = re.compile(r"^(utm_|fbclid|gclid|mc_|ref$|source$)", re.IGNORECASE)
_SKIP_EXT = re.compile(r"\.(pdf|jpe?g|png|gif|svg|webp|mp4|mp3|zip|rar|exe|docx?|xlsx?|pptx?)$", re.IGNORECASE)


@dataclass(frozen=True)
class Candidate:
    url: str
    title: str
    snippet: str
    query: str


def registrable(host: str) -> str:
    """example.co.in-style hosts reduced to their last two or three labels. Good enough to match deny/allow lists and group duplicates."""
    host = host.lower().removeprefix("www.")
    parts = host.split(".")
    if len(parts) >= 3 and parts[-2] in {"co", "com", "org", "net", "gov", "ac", "edu"} and len(parts[-1]) == 2:
        return ".".join(parts[-3:])
    return ".".join(parts[-2:]) if len(parts) >= 2 else host


def normalize_url(raw: str) -> str | None:
    """Same page, same key: no fragment, no tracking parameters, no trailing slash, lower-case host. None if not a plain web page."""
    try:
        p = urlsplit(raw.strip())
    except ValueError:
        return None
    if p.scheme not in ("http", "https") or not p.hostname or _SKIP_EXT.search(p.path):
        return None
    query = urlencode([(k, v) for k, v in parse_qsl(p.query) if not _TRACKING.match(k)])
    path = p.path.rstrip("/") or "/"
    return urlunsplit((p.scheme, p.hostname.lower().removeprefix("www."), path, query, ""))


def _host_matches(host: str, domains: list[str]) -> bool:
    reg = registrable(host)
    return any(reg == registrable(d) or host.endswith("." + d.lower()) for d in domains)


def allowed(url: str, settings: dict[str, Any]) -> bool:
    host = (urlsplit(url).hostname or "").lower()
    if not host or _host_matches(host, list(SKIP_DOMAINS)) or _host_matches(host, settings["domainDeny"]):
        return False
    allow = settings["domainAllow"]
    return allow is None or _host_matches(host, allow)


def build_queries(plan_queries: list[str], use_case: str, settings: dict[str, Any], segment_names: list[str], limit: int) -> list[str]:
    """The plan's own queries first, then one site-restricted query per configured directory/portal for this use case."""
    out = list(plan_queries)
    domains = settings["sourceDomains"].get(use_case, [])
    topic = segment_names[0] if segment_names else (plan_queries[0] if plan_queries else "")
    for d in domains:
        out.append(f"site:{d} {topic}".strip())
    unique: list[str] = []
    for q in out:
        if q.lower() not in {u.lower() for u in unique}:
            unique.append(q)
    return unique[:limit]


async def discover(
    provider: SearchProvider,
    queries: list[str],
    settings: dict[str, Any],
    geography: str | None,
    *,
    want: int,
    on_search: Callable[[str, int], Any] | None = None,
) -> tuple[list[Candidate], str | None]:
    """Candidates (at most `want`, best-ranked first, round-robin across queries) and an error message if searching had to stop early."""
    seen: set[str] = set()
    per_query: list[list[Candidate]] = []
    problem: str | None = None
    for q in queries:
        try:
            hits: list[SearchHit] = await provider.search(q, count=10, country=country_code(geography))
        except SearchError as exc:
            problem = str(exc)
            if exc.fatal:
                break
            continue
        if on_search:
            await on_search(q, len(hits))
        cands: list[Candidate] = []
        for h in hits:
            key = normalize_url(h.url)
            if key and key not in seen and allowed(key, settings):
                seen.add(key)
                cands.append(Candidate(url=key, title=h.title, snippet=h.snippet, query=q))
        per_query.append(cands)
    # Round-robin so one very productive query does not crowd out the others.
    out: list[Candidate] = []
    depth = 0
    while len(out) < want and any(depth < len(c) for c in per_query):
        for c in per_query:
            if depth < len(c) and len(out) < want:
                out.append(c[depth])
        depth += 1
    return out, (problem if not out else None)
