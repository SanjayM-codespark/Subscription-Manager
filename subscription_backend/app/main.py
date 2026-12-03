"""FastAPI application."""
from __future__ import annotations

import os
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
from app.utils.http import JSONResp, ok


class SecurityHeaders(BaseHTTPMiddleware):
    async def dispatch(self, request: Request, call_next):
        res = await call_next(request)
        for k, v in SECURITY_HEADERS.items():
            res.headers.setdefault(k, v)
        return res


def create_app() -> FastAPI:
    app = FastAPI(
        title="Subscription Manager API",
        version="1.0.0",
        description="Python/FastAPI backend of Subscription Manager.",
        docs_url="/docs",  # Served directly at /docs
        redoc_url=None, 
        openapi_url="/openapi.json",
        default_response_class=JSONResp,
    )
    app.add_middleware(SecurityHeaders)
    
    # Allow your frontend to connect
    app.add_middleware(
        CORSMiddleware, 
        allow_origins=["https://spidercrm.in", "http://localhost:5173"], 
        allow_credentials=True,
        allow_methods=["GET", "HEAD", "PUT", "PATCH", "POST", "DELETE"], 
        allow_headers=["*"]
    )
    
    install_error_handlers(app)

    # Direct route instead of APIRouter to avoid prefix confusion
    @app.post("/api/v1/payments/webhook", tags=["payments"])
    async def webhook(request: Request):
        from starlette.concurrency import run_in_threadpool
        from app.services.payments_service import handle_webhook
        body = await request.body()
        if len(body) > 1024 * 1024:
            raise AppError(413, "PAYLOAD_TOO_LARGE", "Request too large")
        r = await run_in_threadpool(handle_webhook, body, request.headers.get("x-razorpay-signature"), request.headers.get("x-razorpay-event-id"))
        return JSONResp({"received": True, "duplicate": r["duplicate"]})

    @app.get("/health", tags=["health"])
    def health():
        try:
            pool.query("SELECT 1")
            return JSONResp({"status": "ok"})
        except Exception:
            return JSONResp({"status": "degraded"}, 503)

    # Include the rest of your API routes
    app.include_router(api_router)

    # Serve static frontend files if deployed alongside
    static = Path(env.STATIC_DIR).resolve()
    if (static / "index.html").exists():
        @app.get("/{path:path}", include_in_schema=False)
        def spa(path: str):
            if path.startswith("api/") or path in ("docs", "openapi.json"):
                raise AppError(404, "NOT_FOUND", "Route not found")
            f = (static / path).resolve()
            if path and static in f.parents and f.is_file():
                return FileResponse(f)
            return FileResponse(static / "index.html")

    return app


app = create_app()