"""Politeness and concurrency limits, backed by Redis so every engine instance shares them.

* DomainLimiter: at most one request to a host per `interval` (raised to the site's Crawl-delay).
* Slots: a counting semaphore (a global cap on simultaneous fetches; a per-organization cap on running jobs).
  Each slot expires on its own, so a crashed engine cannot hold capacity forever.
"""

from __future__ import annotations

import asyncio
import time
import uuid
from collections.abc import Awaitable, Callable
from typing import Any

SleepFn = Callable[[float], Awaitable[None]]


class DomainLimiter:
    def __init__(self, redis: Any, default_interval: float = 1.0, sleep: SleepFn = asyncio.sleep, max_wait: float = 60.0) -> None:
        self._redis = redis
        self._default = default_interval
        self._sleep = sleep
        self._max_wait = max_wait

    async def acquire(self, host: str, crawl_delay: float | None = None) -> None:
        """Waits until this host may be requested again, then claims the next turn. Raises TimeoutError after max_wait."""
        interval = max(self._default, crawl_delay or 0.0)
        key = f"quarry:domain:{host.lower()}"
        px = max(1, int(interval * 1000))
        waited = 0.0
        step = min(0.25, interval)
        while True:
            if await self._redis.set(key, "1", nx=True, px=px):
                return
            if waited >= self._max_wait:
                raise TimeoutError("waited too long for a turn on this site")
            await self._sleep(step)
            waited += step


class Slots:
    """At most `limit` holders at once. Use `async with slots.hold(name, limit):` or acquire/release."""

    def __init__(self, redis: Any, ttl_seconds: int = 900) -> None:
        self._redis = redis
        self._ttl = ttl_seconds

    @staticmethod
    def _key(name: str) -> str:
        return f"quarry:slots:{name}"

    async def try_acquire(self, name: str, limit: int) -> str | None:
        """Returns a token if a slot was free, else None."""
        key = self._key(name)
        now = time.time()
        token = uuid.uuid4().hex
        await self._redis.zremrangebyscore(key, "-inf", now)  # drop expired holders
        await self._redis.zadd(key, {token: now + self._ttl})
        rank = await self._redis.zrank(key, token)
        if rank is not None and rank < limit:
            await self._redis.expire(key, self._ttl * 2)
            return token
        await self._redis.zrem(key, token)
        return None

    async def release(self, name: str, token: str) -> None:
        await self._redis.zrem(self._key(name), token)

    async def renew(self, name: str, token: str) -> None:
        await self._redis.zadd(self._key(name), {token: time.time() + self._ttl}, xx=True)

    async def acquire(self, name: str, limit: int, sleep: SleepFn = asyncio.sleep, max_wait: float = 60.0) -> str:
        waited = 0.0
        while True:
            token = await self.try_acquire(name, limit)
            if token:
                return token
            if waited >= max_wait:
                raise TimeoutError("no free slot")
            await sleep(0.2)
            waited += 0.2
