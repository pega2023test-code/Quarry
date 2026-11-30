"""Builds a run's real dependencies from the job's credentials: the search provider, and the fetch ladder with the backends the plan allows."""

from __future__ import annotations

from typing import Any

from quarry_engine.config import Config
from quarry_engine.credentials import CredentialError
from quarry_engine.enrich.base import registered_providers
from quarry_engine.fetch.apify import ApifyFetcher
from quarry_engine.fetch.browser import BrowserFetcher
from quarry_engine.fetch.ladder import HttpFetcher, Ladder
from quarry_engine.guard.ratelimit import DomainLimiter
from quarry_engine.guard.robots import Robots
from quarry_engine.jobctl import JobContext
from quarry_engine.search.providers import SearchError, make_provider
from quarry_engine.stages.run import DepsFactory, RunDeps, frozen_settings


def make_production_deps(cfg: Config, redis: Any) -> DepsFactory:
    browser: BrowserFetcher | None = None  # one Chromium for the whole process, started on first use

    async def factory(ctx: JobContext) -> RunDeps:
        nonlocal browser
        settings = frozen_settings(ctx)
        name = str(settings["searchProvider"])
        cred = await ctx.creds.get("search", provider=name)
        try:
            search = make_provider(name, cred.secret.get("apiKey", ""))
        except SearchError as exc:
            raise CredentialError(str(exc)) from exc

        backends = settings["fetchBackends"]
        if "browser" in backends and browser is None:
            browser = BrowserFetcher(cfg.user_agent)
        apify = None
        if "apify" in backends:
            try:
                apify = ApifyFetcher((await ctx.creds.get("apify")).secret.get("apiKey", ""))
            except CredentialError:
                apify = None  # allowed by the plan but not connected: carry on without it
        ladder = Ladder(
            Robots(cfg.user_agent),
            DomainLimiter(redis),
            HttpFetcher(cfg.user_agent),
            browser if "browser" in backends else None,
            apify,
        )
        enrichers = []
        if ctx.job.get("use_case") == "decision_makers":
            for name, build in registered_providers().items():
                try:
                    enrichers.append(build((await ctx.creds.get(f"enrichment:{name}")).secret.get("apiKey", "")))
                except CredentialError:
                    continue  # not connected for this organization: skip it
        return RunDeps(search=search, ladder=ladder, enrichers=enrichers)

    return factory
