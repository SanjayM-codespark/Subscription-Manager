"""Online payment: the company's Razorpay keys (staff) and paying an invoice (client portal)."""
from __future__ import annotations

from typing import Annotated, Optional

from fastapi import APIRouter, Depends
from pydantic import BaseModel, StringConstraints

from app.api.routes.client_portal import portal_session
from app.middleware.auth import AuthCtx, require_auth
from app.middleware.workspace import WorkspaceCtx
from app.services import client_online_payment_service as svc
from app.services import client_portal_service as portal
from app.services.clients_common import client_access
from app.utils.http import ok
from app.utils.validation import UuidPath

router = APIRouter(prefix="/portal", tags=["client portal"])
admin_router = APIRouter(prefix="/workspaces/{workspaceId}/online-payments", tags=["online payments"], dependencies=[Depends(require_auth)])

MANAGE = client_access("invoices.manage")
Secret = Annotated[str, StringConstraints(strip_whitespace=True, max_length=200)]


class SettingsBody(BaseModel):
    enabled: bool = False
    keyId: Optional[Annotated[str, StringConstraints(strip_whitespace=True, pattern=r"^(rzp_(test|live)_[A-Za-z0-9]{6,40})?$")]] = None
    keySecret: Optional[Secret] = None
    webhookSecret: Optional[Secret] = None


class VerifyBody(BaseModel):
    razorpay_order_id: Annotated[str, StringConstraints(min_length=5, max_length=64)]
    razorpay_payment_id: Annotated[str, StringConstraints(min_length=5, max_length=64)]
    razorpay_signature: Annotated[str, StringConstraints(min_length=10, max_length=200)]


@admin_router.get("")
def get_settings(workspaceId: UuidPath, ws: WorkspaceCtx = Depends(MANAGE)):
    return ok(svc.settings(ws))


@admin_router.put("")
def save(workspaceId: UuidPath, body: SettingsBody, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(MANAGE)):
    return ok(svc.save(ws, auth.user, body.model_dump()))


@admin_router.post("/test")
def test_keys(workspaceId: UuidPath, ws: WorkspaceCtx = Depends(MANAGE)):
    return ok(svc.check(ws))


@router.post("/invoices/{invoiceId}/pay")
def pay(invoiceId: UuidPath, s: dict = Depends(portal_session)):
    return ok(svc.start(s, invoiceId))


@router.post("/payments/verify")
def verify(body: VerifyBody, s: dict = Depends(portal_session)):
    svc.confirm(s, body.razorpay_order_id, body.razorpay_payment_id, body.razorpay_signature)
    return ok(portal.overview(s))
