"""A tiny health server (GET / and GET /health), like the Node worker's, so Render and uptime monitors can check the engine.

No framework: the engine only has to answer "are you there" and "are the queue workers running".
"""

from __future__ import annotations

import asyncio
import json
import time
from collections.abc import Callable


class HealthServer:
    def __init__(self, port: int, is_ready: Callable[[], bool], host: str = "0.0.0.0") -> None:  # noqa: S104 - a container must listen on all interfaces
        self._port = port
        self._host = host
        self._ready = is_ready
        self._started = time.monotonic()
        self._server: asyncio.Server | None = None

    @property
    def port(self) -> int:
        if self._server and self._server.sockets:
            return int(self._server.sockets[0].getsockname()[1])
        return self._port

    async def start(self) -> None:
        self._server = await asyncio.start_server(self._handle, self._host, self._port)

    async def stop(self) -> None:
        if self._server:
            self._server.close()
            await self._server.wait_closed()

    async def _handle(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            line = await asyncio.wait_for(reader.readline(), timeout=5)
            parts = line.decode("latin-1").split()
            method, path = (parts + ["", ""])[:2]
            # Drain the headers; nothing in them matters.
            while True:
                h = await asyncio.wait_for(reader.readline(), timeout=5)
                if h in (b"\r\n", b"\n", b""):
                    break
            body: dict[str, object]
            if method not in ("GET", "HEAD"):
                status, body = 405, {"error": "method_not_allowed"}
            elif path.split("?")[0] == "/":
                status, body = 200, {"ok": True, "service": "quarry-engine"}
            elif path.split("?")[0] == "/health":
                ready = self._ready()
                status = 200 if ready else 503
                body = {"ok": ready, "service": "quarry-engine", "uptimeSeconds": int(time.monotonic() - self._started)}
            else:
                status, body = 404, {"error": "not_found"}
            payload = json.dumps(body).encode()
            reason = {200: "OK", 404: "Not Found", 405: "Method Not Allowed", 503: "Service Unavailable"}[status]
            head = (
                f"HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\n"
                f"Content-Length: {len(payload)}\r\nConnection: close\r\n\r\n"
            )
            writer.write(head.encode() + (b"" if method == "HEAD" else payload))
            await writer.drain()
        except (TimeoutError, ConnectionError, OSError):
            pass
        finally:
            writer.close()
