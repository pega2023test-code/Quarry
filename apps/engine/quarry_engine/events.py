"""Progress events: what the person watching a job sees, one row per step in quarry_job_events (streamed by Realtime).

Info events are throttled so a fast loop cannot flood the table (and the browser); warnings and errors always get through.
Nothing secret ever goes in an event: values under keys that look like secrets are replaced, long values are cut.
"""

from __future__ import annotations

import re
import time
from collections.abc import Callable
from typing import Any

from quarry_engine.db import DbError, JobDb

_SECRET_KEY = re.compile(r"pass|token|secret|key|authorization|cookie|session|credential", re.IGNORECASE)
_MAX_VALUE = 300


def sanitize(value: Any, depth: int = 0) -> Any:
    if depth > 4:
        return "…"
    if isinstance(value, dict):
        return {str(k): ("[hidden]" if _SECRET_KEY.search(str(k)) else sanitize(v, depth + 1)) for k, v in list(value.items())[:30]}
    if isinstance(value, list | tuple):
        return [sanitize(v, depth + 1) for v in list(value)[:30]]
    if isinstance(value, str):
        return value if len(value) <= _MAX_VALUE else value[:_MAX_VALUE] + "…"
    if isinstance(value, bool | int | float) or value is None:
        return value
    return str(value)[:_MAX_VALUE]


class EventWriter:
    def __init__(
        self, db: JobDb, *, max_info_per_window: int = 20, window_seconds: float = 5.0, clock: Callable[[], float] = time.monotonic
    ) -> None:
        self._db = db
        self._max = max_info_per_window
        self._window = window_seconds
        self._clock = clock
        self._window_start = clock()
        self._in_window = 0
        self._suppressed = 0

    async def emit(self, stage: str, message: str, *, level: str = "info", data: dict[str, Any] | None = None, force: bool = False) -> None:
        if level not in ("info", "warn", "error"):
            level = "info"
        now = self._clock()
        if now - self._window_start >= self._window:
            self._window_start, self._in_window = now, 0
        if level == "info" and not force:
            if self._in_window >= self._max:
                self._suppressed += 1
                return
            self._in_window += 1
        payload = sanitize(data) if data else {}
        if self._suppressed:
            payload = {**(payload or {}), "suppressed": self._suppressed}
            self._suppressed = 0
        try:
            await self._db.insert(
                "quarry_job_events",
                {"stage": stage[:40], "level": level, "message": message[:500], "data": payload or None},
                returning=False,
            )
        except DbError:
            # A lost progress line must never stop the job.
            return
