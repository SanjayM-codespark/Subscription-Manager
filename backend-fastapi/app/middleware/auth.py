"""Session + CSRF authentication for customers and operators (middleware/auth.js, operator-auth.js)."""
from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Callable

from fastapi import Request

from app.core.errors import AppError, email_not_verified, forbidden, unauthorized
from app.core.security import sha256
from app.database.session import query

SESSION_COOKIE = "sid"
OPERATOR_COOKIE = "osid"
SAFE = {"GET", "HEAD", "OPTIONS"}
# everything an account that has not verified its email may still do
UNVERIFIED_OK = re.compile(r"/(auth/(me|logout|resend-verification)|workspaces/invitations/accept)$")


@dataclass
class AuthUser:
    id: str
    email: str
    fullName: str
    emailVerified: bool


@dataclass
class AuthCtx:
    user: AuthUser
    session_id: str


def require_auth(request: Request) -> AuthCtx:
    raw = request.cookies.get(SESSION_COOKIE)
    if not raw:
        raise unauthorized()
    rows = query(
        """SELECT s.id AS session_id, s.csrf_token, u.id, u.email, u.full_name, u.status, u.email_verified_at
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now()""",
        [sha256(raw)],
    ).rows
    row = rows[0] if rows else None
    if not row or row["status"] != "active":
        raise unauthorized()
    # CSRF: state-changing requests must echo the per-session token in a header
    if request.method not in SAFE and request.headers.get("x-csrf-token") != row["csrf_token"]:
        raise forbidden("Invalid CSRF token")
    if not row["email_verified_at"] and not UNVERIFIED_OK.search(request.url.path):
        raise email_not_verified()
    return AuthCtx(
        user=AuthUser(id=row["id"], email=row["email"], fullName=row["full_name"], emailVerified=bool(row["email_verified_at"])),
        session_id=row["session_id"],
    )


@dataclass
class OperatorUser:
    id: str
    email: str
    fullName: str
    mustChangePassword: bool


@dataclass
class OperatorCtx:
    operator: OperatorUser
    session_id: str


def _operator_dep(allow_password_change: bool) -> Callable[[Request], OperatorCtx]:
    def dep(request: Request) -> OperatorCtx:
        raw = request.cookies.get(OPERATOR_COOKIE)
        if not raw:
            raise unauthorized()
        rows = query(
            """SELECT s.id AS session_id, s.csrf_token, o.id, o.email, o.full_name, o.status, o.must_change_password
       FROM operator_sessions s JOIN operators o ON o.id = s.operator_id
      WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now()""",
            [sha256(raw)],
        ).rows
        row = rows[0] if rows else None
        if not row or row["status"] != "active":
            raise unauthorized()
        if request.method not in SAFE and request.headers.get("x-csrf-token") != row["csrf_token"]:
            raise forbidden("Invalid CSRF token")
        if row["must_change_password"] and not allow_password_change:
            raise AppError(403, "PASSWORD_CHANGE_REQUIRED", "Change your temporary password to continue")
        return OperatorCtx(
            operator=OperatorUser(id=row["id"], email=row["email"], fullName=row["full_name"], mustChangePassword=row["must_change_password"]),
            session_id=row["session_id"],
        )

    return dep


require_operator = _operator_dep(False)
require_operator_pw = _operator_dep(True)
