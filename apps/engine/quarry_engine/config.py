"""Engine configuration, read once from the environment."""

from __future__ import annotations

import os
from dataclasses import dataclass


class ConfigError(Exception):
    """A required setting is missing. The message names the setting, never its value."""


def _required(env: dict[str, str], key: str) -> str:
    value = env.get(key, "").strip()
    if not value:
        raise ConfigError(f"{key} is not set")
    return value


def _int(env: dict[str, str], key: str, default: int, low: int, high: int) -> int:
    raw = env.get(key, "").strip()
    if not raw:
        return default
    try:
        value = int(raw)
    except ValueError as exc:
        raise ConfigError(f"{key} must be a whole number") from exc
    if not low <= value <= high:
        raise ConfigError(f"{key} must be between {low} and {high}")
    return value


@dataclass(frozen=True)
class Config:
    supabase_url: str
    supabase_service_role_key: str = ""
    redis_url: str = ""
    api_internal_url: str = ""
    engine_internal_token: str = ""
    web_public_url: str = ""
    concurrency: int = 2
    port: int = 8080
    sentry_dsn: str = ""
    log_level: str = "INFO"

    @property
    def user_agent(self) -> str:
        """Identifies the crawler to site owners, with a page that says who runs it and how to ask us to stop."""
        return f"QuarryBot/1.0 (+{self.web_public_url.rstrip('/')}/bot)" if self.web_public_url else "QuarryBot/1.0"

    @classmethod
    def from_env(cls, env: dict[str, str] | None = None) -> Config:
        e = dict(os.environ) if env is None else env
        return cls(
            supabase_url=_required(e, "SUPABASE_URL").rstrip("/"),
            supabase_service_role_key=_required(e, "SUPABASE_SERVICE_ROLE_KEY"),
            redis_url=_required(e, "REDIS_URL"),
            api_internal_url=_required(e, "API_INTERNAL_URL").rstrip("/"),
            engine_internal_token=_required(e, "ENGINE_INTERNAL_TOKEN"),
            web_public_url=e.get("WEB_PUBLIC_URL", "").strip(),
            concurrency=_int(e, "ENGINE_CONCURRENCY", 2, 1, 32),
            port=_int(e, "PORT", 8080, 1, 65535),
            sentry_dsn=e.get("SENTRY_DSN", "").strip(),
            log_level=e.get("LOG_LEVEL", "INFO").strip().upper() or "INFO",
        )
