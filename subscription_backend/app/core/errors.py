from __future__ import annotations

from typing import Any


class AppError(Exception):
    def __init__(self, status: int, code: str, message: str, details: Any = None):
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        self.details = details


def bad_request(m: str = "Bad request", d: Any = None) -> AppError:
    return AppError(400, "BAD_REQUEST", m, d)


def unauthorized(m: str = "Authentication required") -> AppError:
    return AppError(401, "UNAUTHORIZED", m)


def forbidden(m: str = "You do not have permission to do this") -> AppError:
    return AppError(403, "FORBIDDEN", m)


def not_found(m: str = "Not found") -> AppError:
    """404 is used for both 'missing' and 'other tenant's' so existence is never leaked."""
    return AppError(404, "NOT_FOUND", m)


def email_not_verified(m: str = "Please verify your email address to continue.") -> AppError:
    return AppError(403, "EMAIL_NOT_VERIFIED", m)


def conflict(m: str = "Conflict", d: Any = None) -> AppError:
    return AppError(409, "CONFLICT", m, d)
