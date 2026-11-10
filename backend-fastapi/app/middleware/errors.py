"""Error envelope + security headers (middleware/error.js and helmet)."""
from __future__ import annotations

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from sqlalchemy.exc import DBAPIError
from starlette.exceptions import HTTPException as StarletteHTTPException

from app.core.errors import AppError
from app.core.logging import logger
from app.utils.http import JSONResp
from app.utils.validation import error_fields


def _resp(e: AppError) -> JSONResp:
    err = {"code": e.code, "message": e.message}
    if e.details:
        err["details"] = e.details
    return JSONResp({"success": False, "error": err}, e.status)


def install_error_handlers(app: FastAPI) -> None:
    @app.exception_handler(AppError)
    async def _app_error(_req: Request, exc: AppError):
        return _resp(exc)

    @app.exception_handler(RequestValidationError)
    async def _validation(_req: Request, exc: RequestValidationError):
        errs = exc.errors()
        if any(e.get("type") == "json_invalid" for e in errs):
            return _resp(AppError(400, "BAD_REQUEST", "Malformed JSON"))
        route = _req.scope.get("route")
        model = None
        try:
            bp = route.dependant.body_params[0] if route and route.dependant.body_params else None
            ann = getattr(bp.field_info, "annotation", None) if bp is not None else None
            model = ann if isinstance(ann, type) else None
        except Exception:
            model = None
        return _resp(AppError(400, "BAD_REQUEST", "Validation failed", error_fields(errs, model)))

    @app.exception_handler(StarletteHTTPException)
    async def _http(_req: Request, exc: StarletteHTTPException):
        if exc.status_code == 413:
            return _resp(AppError(413, "PAYLOAD_TOO_LARGE", "Request too large"))
        if exc.status_code in (404, 405):
            return _resp(AppError(404, "NOT_FOUND", "Route not found"))
        return _resp(AppError(exc.status_code, "BAD_REQUEST", str(exc.detail)))

    @app.exception_handler(DBAPIError)
    async def _db(req: Request, exc: DBAPIError):
        code = getattr(exc.orig, "sqlstate", None)
        if code == "23505":
            return _resp(AppError(409, "CONFLICT", "A record with these values already exists"))
        if code in ("23514", "23503"):
            return _resp(AppError(400, "BAD_REQUEST", "Invalid reference or value"))
        logger.error("unhandled db error on %s: %s", req.url.path, exc)
        return _resp(AppError(500, "INTERNAL", "Something went wrong"))

    @app.exception_handler(Exception)
    async def _any(req: Request, exc: Exception):
        logger.error("unhandled error on %s: %r", req.url.path, exc, exc_info=exc)
        return _resp(AppError(500, "INTERNAL", "Something went wrong"))


_CSP = ("default-src 'self';base-uri 'self';font-src 'self' https: data:;form-action 'self';frame-ancestors 'self';"
        "img-src 'self' data:;object-src 'none';script-src 'self' https://checkout.razorpay.com;script-src-attr 'none';"
        "style-src 'self' https: 'unsafe-inline';upgrade-insecure-requests;"
        "connect-src 'self' https://api.country.is https://api.razorpay.com https://lumberjack.razorpay.com;"
        "frame-src 'self' https://api.razorpay.com https://checkout.razorpay.com")

SECURITY_HEADERS = {
    "Content-Security-Policy": _CSP,
    "Cross-Origin-Opener-Policy": "same-origin-allow-popups",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
    "X-Content-Type-Options": "nosniff",
    "X-DNS-Prefetch-Control": "off",
    "X-Download-Options": "noopen",
    "X-Frame-Options": "SAMEORIGIN",
    "X-Permitted-Cross-Domain-Policies": "none",
    "X-XSS-Protection": "0",
}
