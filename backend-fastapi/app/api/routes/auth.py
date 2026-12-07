from __future__ import annotations

from fastapi import APIRouter, Depends, Request

from app.services import runtime_settings as rs
from app.middleware.auth import SESSION_COOKIE, AuthCtx, require_auth
from app.middleware.rate_limit import auth_limiter, client_ip, sensitive_limiter
from app.schemas.auth import (ChangePasswordBody, DeactivateBody, EmailBody, LoginBody, OtpBody, OtpResendBody, ProfileBody,
                              RegisterBody, ResetBody, TokenBody)
from app.schemas.billing import RegisterPendingBody
from app.services import auth_service as svc
from app.services.registration import register_pending
from app.services.trial_service import register_trial
from app.services.workspace_service import preview_invitation
from app.utils.http import created, ok
from app.utils.validation import UuidPath, query_params
from pydantic import BaseModel
from typing import Annotated
from pydantic import StringConstraints

router = APIRouter(prefix="/auth", tags=["auth"])


def _set_cookie(res, token: str) -> None:
    res.set_cookie(SESSION_COOKIE, token, httponly=True, samesite="lax",
                   secure=rs.cookie_secure(),
                   path="/", max_age=int(rs.get("SESSION_TTL_DAYS")) * 86400)


def _clear_cookie(res) -> None:
    res.delete_cookie(SESSION_COOKIE, path="/")


@router.post("/register", dependencies=[Depends(auth_limiter)])
def register(request: Request, body: RegisterBody):
    user = svc.register(email=body.email, password=body.password, fullName=body.fullName, phone=body.phone, timezone=body.timezone,
                        currency=body.currency, inviteToken=body.inviteToken, ip=client_ip(request))
    return created({"user": user})


# The only way for a new customer to sign up: pick a plan, then pay. Creates a pending registration, never a user.
@router.post("/register-pending", dependencies=[Depends(auth_limiter)])
def register_pending_route(request: Request, body: RegisterPendingBody):
    return created(register_pending(body.model_dump(), client_ip(request)))


# Start Free Trial: creates the account and a pending trial. No payment, no Razorpay order; the trial starts at email verification.
@router.post("/register-trial", dependencies=[Depends(auth_limiter)])
def register_trial_route(request: Request, body: RegisterPendingBody):
    return created(register_trial(body.model_dump(), client_ip(request)))


@router.post("/verify-email", dependencies=[Depends(auth_limiter)])
def verify_email(body: TokenBody):
    svc.verify_email(body.token)
    return ok({"verified": True})


@router.post("/resend-verification-email", dependencies=[Depends(sensitive_limiter)])
def resend_verification_email(body: EmailBody):
    svc.resend_verification_by_email(body.email)
    return ok({"message": "If that account is waiting for verification, a new link has been sent."})


@router.post("/login", dependencies=[Depends(auth_limiter)])
def login(request: Request, body: LoginBody):
    r = svc.login(email=body.email, password=body.password, ip=client_ip(request), user_agent=request.headers.get("user-agent"))
    if r.get("otpRequired"):  # password accepted, no session yet: the emailed code comes next
        return ok(dict(r))
    res = ok({"user": r["user"], "csrfToken": r["csrf"]})
    _set_cookie(res, r["token"])
    return res


@router.post("/login/verify-otp", dependencies=[Depends(auth_limiter)])
def verify_login_otp(request: Request, body: OtpBody):
    r = svc.verify_login_otp(challenge=body.challenge, code=body.code, ip=client_ip(request), user_agent=request.headers.get("user-agent"))
    res = ok({"user": r["user"], "csrfToken": r["csrf"]})
    _set_cookie(res, r["token"])
    return res


@router.post("/login/resend-otp", dependencies=[Depends(auth_limiter)])
def resend_login_otp(request: Request, body: OtpResendBody):
    return ok(svc.resend_login_otp(body.challenge, client_ip(request)))


class _InvQ(BaseModel):
    token: Annotated[str, StringConstraints(min_length=10, max_length=200)]


@router.get("/invitation-preview", dependencies=[Depends(auth_limiter)])
def invitation_preview(q: _InvQ = Depends(query_params(_InvQ))):
    return ok(preview_invitation(q.token))


@router.post("/forgot-password", dependencies=[Depends(sensitive_limiter)])
def forgot_password(body: EmailBody):
    svc.forgot_password(body.email)
    return ok({"message": "If that email is registered, a reset link has been sent."})


@router.post("/reset-password", dependencies=[Depends(sensitive_limiter)])
def reset_password(request: Request, body: ResetBody):
    svc.reset_password(body.token, body.password, client_ip(request))
    return ok({"reset": True})


# ---- authenticated
@router.get("/me")
def me(auth: AuthCtx = Depends(require_auth)):
    return ok(svc.me(auth.user.id, auth.session_id))


@router.post("/logout")
def logout(auth: AuthCtx = Depends(require_auth)):
    svc.logout(auth.session_id)
    res = ok({"loggedOut": True})
    _clear_cookie(res)
    return res


@router.post("/resend-verification", dependencies=[Depends(sensitive_limiter)])
def resend_verification(auth: AuthCtx = Depends(require_auth)):
    svc.resend_verification(auth.user.id)
    return ok({"sent": True})


@router.post("/change-password", dependencies=[Depends(sensitive_limiter)])
def change_password(request: Request, body: ChangePasswordBody, auth: AuthCtx = Depends(require_auth)):
    svc.change_password(auth.user.id, auth.session_id, body.currentPassword, body.newPassword, client_ip(request))
    return ok({"changed": True})


@router.patch("/profile")
def update_profile(body: ProfileBody, auth: AuthCtx = Depends(require_auth)):
    provided = "phone" in body.model_fields_set
    extra = {k: getattr(body, k) for k in ("whatsapp", "signature") if k in body.model_fields_set}
    return ok({"user": svc.update_profile(auth.user.id, body.fullName, body.phone, provided, extra)})


@router.get("/sessions")
def sessions(auth: AuthCtx = Depends(require_auth)):
    return ok(svc.list_sessions(auth.user.id, auth.session_id))


@router.delete("/sessions/{id}")
def revoke_session(id: UuidPath, auth: AuthCtx = Depends(require_auth)):
    svc.revoke_session(auth.user.id, id)
    return ok({"revoked": True})


@router.post("/deactivate", dependencies=[Depends(sensitive_limiter)])
def deactivate(request: Request, body: DeactivateBody, auth: AuthCtx = Depends(require_auth)):
    svc.deactivate_account(auth.user.id, body.password, client_ip(request))
    res = ok({"deactivated": True})
    _clear_cookie(res)
    return res
