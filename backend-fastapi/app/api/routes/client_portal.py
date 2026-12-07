"""Client portal. `router` is opened by clients with the secret from their emailed link; `admin_router` is for staff."""
from __future__ import annotations

from typing import Literal
from urllib.parse import quote

from fastapi import APIRouter, Depends, Header, Response
from pydantic import BaseModel

from app.middleware.auth import AuthCtx, require_auth
from app.middleware.workspace import WorkspaceCtx
from app.services import client_portal_service as svc
from app.services.clients_common import client_access
from app.utils.http import ok
from app.utils.validation import UuidPath

router = APIRouter(prefix="/portal", tags=["client portal"])
admin_router = APIRouter(prefix="/workspaces/{workspaceId}/clients/{clientId}/portal", tags=["client portal"],
                         dependencies=[Depends(require_auth)])

WRITE = client_access("clients.write")


def portal_session(x_portal_token: str = Header("", max_length=200)) -> dict:
    return svc.session(x_portal_token)


def _file(data: bytes, name: str, mime: str = "application/pdf") -> Response:
    # always a download: a shared file must never run as a page on this site
    return Response(content=data, media_type=mime, headers={"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
                                                          "Content-Disposition": f"attachment; filename*=UTF-8''{quote(name)}"})


class AnswerBody(BaseModel):
    status: Literal["approved", "declined"]


class ShareBody(BaseModel):
    visible: bool


@router.get("")
def overview(s: dict = Depends(portal_session)):
    return ok(svc.overview(s))


@router.get("/invoices/{invoiceId}/pdf")
def invoice(invoiceId: UuidPath, s: dict = Depends(portal_session)):
    return _file(*svc.invoice_pdf(s, invoiceId))


@router.get("/receipts/{paymentId}/pdf")
def receipt(paymentId: UuidPath, s: dict = Depends(portal_session)):
    return _file(*svc.receipt_pdf(s, paymentId))


@router.get("/documents/{documentId}/file")
def document(documentId: UuidPath, s: dict = Depends(portal_session)):
    data, mime, name = svc.document_file(s, documentId)
    return _file(data, name, mime)


@router.get("/quotations/{quotationId}/pdf")
def quotation(quotationId: UuidPath, s: dict = Depends(portal_session)):
    return _file(*svc.quotation_pdf(s, quotationId))


@router.post("/quotations/{quotationId}/decision")
def answer(quotationId: UuidPath, body: AnswerBody, s: dict = Depends(portal_session)):
    return ok(svc.answer_quotation(s, quotationId, body.status))


@admin_router.get("")
def status(workspaceId: UuidPath, clientId: UuidPath, ws: WorkspaceCtx = Depends(WRITE)):
    return ok(svc.status(ws, clientId))


@admin_router.post("/send")
def send(workspaceId: UuidPath, clientId: UuidPath, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(WRITE)):
    return ok(svc.send_link(ws, auth.user, clientId))


@admin_router.delete("")
def revoke(workspaceId: UuidPath, clientId: UuidPath, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(WRITE)):
    return ok(svc.revoke(ws, auth.user, clientId))


@admin_router.put("/documents/{documentId}")
def share(workspaceId: UuidPath, clientId: UuidPath, documentId: UuidPath, body: ShareBody, auth: AuthCtx = Depends(require_auth),
          ws: WorkspaceCtx = Depends(WRITE)):
    return ok(svc.share_document(ws, auth.user, clientId, documentId, body.visible))
