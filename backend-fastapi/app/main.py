"""FastAPI application (port of backend/src/app.js + server.js)."""
from __future__ import annotations

import os
import uuid
from pathlib import Path

from fastapi import APIRouter, FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from starlette.middleware.base import BaseHTTPMiddleware

from app.api.router import api_router
from app.core.config import env
from app.core.errors import AppError
from app.database.session import pool
from app.middleware.errors import SECURITY_HEADERS, install_error_handlers
from app.services import runtime_settings as rs
from app.utils.http import JSONResp, ok


class SecurityHeaders(BaseHTTPMiddleware):
    async def dispatch(self, request: Request, call_next):
        res = await call_next(request)
        for k, v in SECURITY_HEADERS.items():
            res.headers.setdefault(k, v)
        return res


class DynamicCORS:
    """CORS whose allowed origins are read per request (System configuration), so changing them needs no restart."""
    def __init__(self, app):
        self.app, self._key, self._inner = app, None, None

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        origins = tuple(rs.cors_origins())
        if origins != self._key:
            self._inner = CORSMiddleware(self.app, allow_origins=list(origins), allow_credentials=True,
                                         allow_methods=["GET", "HEAD", "PUT", "PATCH", "POST", "DELETE"], allow_headers=["*"])
            self._key = origins
        return await self._inner(scope, receive, send)


def create_app() -> FastAPI:
    base = env.BASE_PATH
    app = FastAPI(
        title="Subscription Manager API",
        version="1.0.0",
        description="Python/FastAPI backend of Subscription Manager.",
        docs_url=f"{base}/docs", redoc_url=None, openapi_url=f"{base}/openapi.json",
        default_response_class=JSONResp,
    )
    app.add_middleware(SecurityHeaders)
    app.add_middleware(DynamicCORS)
    install_error_handlers(app)

    root = APIRouter(prefix=base)

    # Razorpay signs the exact bytes it sends, so this route reads the raw body itself.
    @root.post("/api/v1/payments/webhook", tags=["payments"])
    async def webhook(request: Request):
        from starlette.concurrency import run_in_threadpool
        from app.services.payments_service import handle_webhook
        body = await request.body()
        if len(body) > 1024 * 1024:
            raise AppError(413, "PAYLOAD_TOO_LARGE", "Request too large")
        r = await run_in_threadpool(handle_webhook, body, request.headers.get("x-razorpay-signature"), request.headers.get("x-razorpay-event-id"))
        return JSONResp({"received": True, "duplicate": r["duplicate"]})

    @root.post("/api/v1/portal/razorpay/webhook/{workspace_id}", tags=["client portal"])
    async def client_payment_webhook(workspace_id: uuid.UUID, request: Request):
        from starlette.concurrency import run_in_threadpool
        from app.services.client_online_payment_service import webhook as handle
        body = await request.body()
        if len(body) > 1024 * 1024:
            raise AppError(413, "PAYLOAD_TOO_LARGE", "Request too large")
        await run_in_threadpool(handle, str(workspace_id), body, request.headers.get("x-razorpay-signature"))
        return JSONResp({"received": True})

    @root.get("/health", tags=["health"])
    def health():
        try:
            pool.query("SELECT 1")
            return JSONResp({"status": "ok"})
        except Exception:
            return JSONResp({"status": "degraded"}, 503)

    root.include_router(api_router)

    # serve the built web app (and its index.html fallback for client-side routes) when it is deployed alongside
    static = Path(env.STATIC_DIR).resolve()
    if (static / "index.html").exists():
        @root.get("/{path:path}", include_in_schema=False)
        def spa(path: str):
            if path.startswith("api/") or path in ("docs", "openapi.json"):
                raise AppError(404, "NOT_FOUND", "Route not found")
            f = (static / path).resolve()
            if path and static in f.parents and f.is_file():
                return FileResponse(f)
            return FileResponse(static / "index.html")

    app.include_router(root)
    return app


app = create_app()
