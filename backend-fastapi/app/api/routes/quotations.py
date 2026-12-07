"""Renewal quotations of a subscription. The subscription id in the path is checked for Staff by the workspace guard."""
from __future__ import annotations

from typing import Literal, Optional

from fastapi import APIRouter, Depends, Response
from pydantic import BaseModel, Field

from app.middleware.auth import AuthCtx, require_auth
from app.middleware.workspace import WorkspaceCtx
from app.services import quotation_service as svc
from app.services.clients_common import client_access
from app.utils.http import created, ok
from app.utils.validation import Money, UuidPath, trimmed

router = APIRouter(prefix="/workspaces/{workspaceId}/client-subscriptions/{subscriptionId}/quotations", tags=["quotations"],
                   dependencies=[Depends(require_auth)])

READ = client_access("invoices.read")
WRITE = client_access("clients.write")


class QuotationBody(BaseModel):
    unitPrice: Optional[Money] = None
    termMonths: Optional[int] = Field(None, ge=1, le=600)
    validDays: int = Field(14, ge=1, le=180)
    note: Optional[trimmed(0, 1000)] = None


class DecisionBody(BaseModel):
    status: Literal["approved", "declined"]


@router.get("")
def list_quotations(workspaceId: UuidPath, subscriptionId: UuidPath, ws: WorkspaceCtx = Depends(READ)):
    return ok(svc.list_for(ws, subscriptionId))


@router.post("")
def create(workspaceId: UuidPath, subscriptionId: UuidPath, body: QuotationBody, auth: AuthCtx = Depends(require_auth),
           ws: WorkspaceCtx = Depends(WRITE)):
    return created(svc.create(ws, auth.user, subscriptionId, body.model_dump()))


@router.get("/{quotationId}/pdf")
def pdf(workspaceId: UuidPath, subscriptionId: UuidPath, quotationId: UuidPath, ws: WorkspaceCtx = Depends(READ)):
    data, name = svc.pdf(ws, subscriptionId, quotationId)
    return Response(content=data, media_type="application/pdf",
                    headers={"Cache-Control": "private, no-store", "Content-Disposition": f'attachment; filename="{name}"'})


@router.post("/{quotationId}/send")
def send(workspaceId: UuidPath, subscriptionId: UuidPath, quotationId: UuidPath, auth: AuthCtx = Depends(require_auth),
         ws: WorkspaceCtx = Depends(WRITE)):
    return ok(svc.send(ws, auth.user, subscriptionId, quotationId))


@router.post("/{quotationId}/decision")
def decide(workspaceId: UuidPath, subscriptionId: UuidPath, quotationId: UuidPath, body: DecisionBody,
           auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(WRITE)):
    return ok(svc.decide(ws, auth.user, subscriptionId, quotationId, body.status))
