"""A client's statement of account and deposits."""
from __future__ import annotations

from typing import Literal, Optional

from fastapi import APIRouter, Depends, Response
from pydantic import BaseModel, Field

from app.middleware.auth import AuthCtx, require_auth
from app.middleware.workspace import WorkspaceCtx
from app.services import deposit_service as deposits
from app.services import statement_service as statements
from app.services.clients_common import client_access
from app.utils.http import created, ok
from app.utils.validation import IsoDate, Money, Uuid, UuidPath, query_params, trimmed

router = APIRouter(prefix="/workspaces/{workspaceId}", tags=["client money"], dependencies=[Depends(require_auth)])

READ = client_access("invoices.read")
WRITE = client_access("invoices.write")
MANAGE = client_access("invoices.manage")


class PeriodQ(BaseModel):
    dateFrom: Optional[IsoDate] = Field(None, alias="from")
    to: Optional[IsoDate] = None
    format: Literal["json", "pdf"] = "json"


class PeriodBody(BaseModel):
    dateFrom: Optional[IsoDate] = Field(None, alias="from")
    to: Optional[IsoDate] = None


class DepositListQ(BaseModel):
    clientId: Uuid


class DepositBody(BaseModel):
    clientId: Uuid
    subscriptionId: Optional[Uuid] = None
    receivedOn: IsoDate
    amount: Money
    method: Literal["bank_transfer", "duitnow", "fpx", "upi", "cash", "cheque", "card", "other"]
    reference: Optional[trimmed(0, 200)] = None
    notes: Optional[trimmed(0, 1000)] = None


class MovementBody(BaseModel):
    kind: Literal["refund", "deduction"]
    amount: Money
    date: IsoDate
    reason: trimmed(1, 500)


@router.get("/client-statements/{clientId}")
def statement(workspaceId: UuidPath, clientId: UuidPath, q: PeriodQ = Depends(query_params(PeriodQ)), ws: WorkspaceCtx = Depends(READ)):
    if q.format == "json":
        return ok(statements.build(ws, clientId, q.dateFrom, q.to))
    return Response(content=statements.pdf(ws, clientId, q.dateFrom, q.to), media_type="application/pdf",
                    headers={"Cache-Control": "private, no-store", "Content-Disposition": 'attachment; filename="statement.pdf"'})


@router.post("/client-statements/{clientId}/send")
def send_statement(workspaceId: UuidPath, clientId: UuidPath, body: PeriodBody, auth: AuthCtx = Depends(require_auth),
                   ws: WorkspaceCtx = Depends(WRITE)):
    return ok(statements.send(ws, auth.user, clientId, body.dateFrom, body.to))


@router.get("/client-deposits")
def list_deposits(workspaceId: UuidPath, q: DepositListQ = Depends(query_params(DepositListQ)), ws: WorkspaceCtx = Depends(READ)):
    return ok(deposits.list_deposits(ws, q.clientId))


@router.post("/client-deposits")
def create_deposit(workspaceId: UuidPath, body: DepositBody, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(WRITE)):
    return created(deposits.create(ws, auth.user, body.model_dump()))


@router.post("/client-deposits/{depositId}/movements")
def move_deposit(workspaceId: UuidPath, depositId: UuidPath, body: MovementBody, auth: AuthCtx = Depends(require_auth),
                 ws: WorkspaceCtx = Depends(WRITE)):
    return created(deposits.move(ws, auth.user, depositId, body.model_dump()))


@router.delete("/client-deposits/{depositId}")
def delete_deposit(workspaceId: UuidPath, depositId: UuidPath, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(MANAGE)):
    deposits.remove(ws, auth.user, depositId)
    return ok({"deleted": True})
