"""FastAPI application with Jinja2 templates (pure Python, no Node.js)."""
from __future__ import annotations

import os
from pathlib import Path

from fastapi import APIRouter, FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import HTMLResponse
from fastapi.templating import Jinja2Templates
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
        docs_url="/docs",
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
        allow_headers=["*"],
    )

    install_error_handlers(app)

    templates_dir = Path(__file__).resolve().parent.parent / "app" / "templates"
    templates = Jinja2Templates(directory=str(templates_dir))

    # Setup static files for assets (css, js, images) if deployed
    static_dir = Path(env.STATIC_DIR).resolve() if hasattr(env, "STATIC_DIR") else None
    if static_dir and static_dir.is_dir():
        app.mount("/static", StaticFiles(directory=str(static_dir)), name="static")

    # Route for Jinja2 templates
    @app.get("/", response_class=HTMLResponse)
    @app.get("/{path:path}", response_class=HTMLResponse)
    def spa(request: Request, path: str = ""):
        # API routes are handled by the API router, not here
        if path.startswith("api/") or path in ("docs", "openapi.json"):
            raise AppError(404, "NOT_FOUND", "Route not found")
        # If path has a dot, likely a file request (css, js, etc.)
        if "." in path.split("/")[-1]:
            if static_dir and (static_dir / path).exists():
                return HTMLResponse(content="", status_code=404)
            raise AppError(404, "NOT_FOUND", "File not found")
        return templates.TemplateResponse("base.html", {"request": request, "base_path": env.BASE_PATH})

    # Include the rest of your API routes
    app.include_router(api_router)

    return app


app = create_app()