"""Entry point: `python -m quarry_engine.main`."""

from __future__ import annotations

import asyncio
import logging
import signal

import redis.asyncio as aioredis

from quarry_engine.config import Config
from quarry_engine.db import Rest
from quarry_engine.health import HealthServer
from quarry_engine.stages.planning import make_understand_handler
from quarry_engine.stages.run import make_run_handler
from quarry_engine.stages.run_deps import make_production_deps
from quarry_engine.worker import RUN_QUEUE, UNDERSTAND_QUEUE, Engine


def _init_sentry(dsn: str) -> None:
    if not dsn:
        return
    try:
        import sentry_sdk
    except ImportError:  # optional
        return
    sentry_sdk.init(dsn=dsn, send_default_pii=False, traces_sample_rate=0.0)


async def run() -> None:
    cfg = Config.from_env()
    logging.basicConfig(level=cfg.log_level, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    _init_sentry(cfg.sentry_dsn)

    redis = aioredis.from_url(cfg.redis_url, decode_responses=True)  # type: ignore[no-untyped-call]
    deps = make_production_deps(cfg, redis)
    engine = Engine(
        cfg,
        Rest(cfg.supabase_url, cfg.supabase_service_role_key),
        redis,
        {UNDERSTAND_QUEUE: make_understand_handler(deps_factory=deps), RUN_QUEUE: make_run_handler(deps)},
    )
    health = HealthServer(cfg.port, lambda: engine.ready)
    await health.start()
    await engine.start()
    logging.getLogger("quarry").info("engine started (concurrency %s)", cfg.concurrency)

    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, stop.set)
        except NotImplementedError:  # Windows
            signal.signal(sig, lambda *_: loop.call_soon_threadsafe(stop.set))
    await stop.wait()

    await engine.stop()
    await health.stop()
    await redis.aclose()


def main() -> None:
    asyncio.run(run())


if __name__ == "__main__":
    main()
