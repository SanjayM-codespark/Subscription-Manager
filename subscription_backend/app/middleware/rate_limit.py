"""In-memory fixed-window rate limiters (same windows/limits as the express-rate-limit setup)."""
from __future__ import annotations

import threading
import time

from fastapi import Request

from app.core.config import env
from app.core.errors import AppError


def client_ip(request: Request) -> str:
    """req.ip with `trust proxy` = 1: the right-most X-Forwarded-For hop, else the socket peer."""
    xff = request.headers.get("x-forwarded-for")
    if xff:
        return xff.split(",")[-1].strip()
    return request.client.host if request.client else ""


class Limiter:
    def __init__(self, window_ms: int, limit: int):
        self.window = window_ms / 1000.0
        self.limit = 10000 if env.NODE_ENV == "test" else limit
        self.hits: dict[str, tuple[float, int]] = {}
        self.lock = threading.Lock()

    def __call__(self, request: Request) -> None:
        ip = client_ip(request)
        now = time.monotonic()
        with self.lock:
            start, n = self.hits.get(ip, (now, 0))
            if now - start >= self.window:
                start, n = now, 0
            n += 1
            self.hits[ip] = (start, n)
            if len(self.hits) > 50_000:
                self.hits = {k: v for k, v in self.hits.items() if now - v[0] < self.window}
        if n > self.limit:
            raise AppError(429, "RATE_LIMITED", "Too many requests, try again later")


auth_limiter = Limiter(15 * 60 * 1000, 20)
sensitive_limiter = Limiter(60 * 60 * 1000, 10)
api_limiter = Limiter(60 * 1000, 300)
