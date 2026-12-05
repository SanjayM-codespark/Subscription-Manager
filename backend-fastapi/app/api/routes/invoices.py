"""Invoice Management (company workspaces): invoices for our clients' renewals, their PDFs, emails and payments.

Permissions: everyone in the workspace can read invoices; owners, admins and managers create, edit drafts, issue, email
and record payments; only owners and admins cancel an issued invoice or change the invoice settings.
"""
from __future__ import annotations

from typing import Literal

from fastapi import APIRouter, Depends, Request
from starlette.concurrency import run_in_threadpool
from starlette.responses import Response

from app.core.errors import AppError
from app.middleware.auth import AuthCtx, require_auth
from app.middleware.workspace import WorkspaceCtx
from app.schemas import invoices as S
from app.services import invoice_service as svc
from app.services import client_payment_service as pay
from app.services import runtime_settings as rs
from app.services.clients_common import client_access
from app.utils.http import created, ok
from app.utils.permissions import can
from app.utils.validation import UuidPath, query_params

router = APIRouter(prefix="/workspaces/{workspaceId}", tags=["invoices"], dependencies=[Depends(require_auth)])

READ = client_access("invoices.read")
WRITE = client_access("invoices.write")
MANAGE = client_access("invoices.manage")

_PRIVATE = {"X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-store"}


async def _body(request: Request, types, limit_bytes=None) -> bytes | None:
    ctype = (request.headers.get("content-type") or "").split(";")[0].strip().lower()
    if ctype not in types:
        return None
    data = await request.body()
    if len(data) > (limit_bytes or int(rs.get("MAX_UPLOAD_MB")) * 1024 * 1024):
        raise AppError(413, "PAYLOAD_TOO_LARGE", "Request too large")
    return data


# ------------------------------------------------------------------ settings
@router.get("/invoice-settings")
def get_settings(workspaceId: UuidPath, ws: WorkspaceCtx = Depends(READ)):
    return ok(svc.settings_dto(svc.get_settings(svc.pool, ws.id)))


@router.put("/invoice-settings")
def put_settings(workspaceId: UuidPath, body: S.SettingsBody, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(MANAGE)):
    return ok(svc.save_settings(ws, auth.user, body.model_dump()))


@router.put("/invoice-settings/{kind}")
async def put_image(workspaceId: UuidPath, kind: Literal["logo", "signature"], request: Request, auth: AuthCtx = Depends(require_auth),
                    ws: WorkspaceCtx = Depends(MANAGE)):
    data = await _body(request, svc.IMAGE_TYPES, svc.IMAGE_MAX_BYTES + 1)
    return ok(await run_in_threadpool(svc.save_image, ws, auth.user, kind, data, request.headers.get("content-type", "")))


@router.delete("/invoice-settings/{kind}")
def delete_image(workspaceId: UuidPath, kind: Literal["logo", "signature"], auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(MANAGE)):
    return ok(svc.remove_image(ws, auth.user, kind))


@router.get("/invoice-settings/{kind}")
def get_image(workspaceId: UuidPath, kind: Literal["logo", "signature"], ws: WorkspaceCtx = Depends(READ)):
    data, mime = svc.read_image(ws, kind)
    return Response(content=data, media_type=mime, headers=_PRIVATE)


# ------------------------------------------------------------------ invoices
@router.get("/invoices")
def list_invoices(workspaceId: UuidPath, q: S.InvoiceListQ = Depends(query_params(S.InvoiceListQ)), ws: WorkspaceCtx = Depends(READ)):
    out = svc.list_invoices(ws, q.model_dump())
    return ok({"items": out["items"], "totals": out["totals"]}, out["meta"])


@router.get("/invoices/billable-terms")
def billable_terms(workspaceId: UuidPath, q: S.BillableQ = Depends(query_params(S.BillableQ)), ws: WorkspaceCtx = Depends(READ)):
    return ok(svc.billable_terms(ws, q.clientId))


@router.post("/invoices")
def create_invoice(workspaceId: UuidPath, body: S.InvoiceCreate, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(WRITE)):
    d = body.model_dump(exclude_unset=True)
    d["items"] = [i.model_dump() for i in body.items]
    d["clientId"] = body.clientId
    return created(svc.create(ws, auth.user, d))


@router.post("/service-renewals/{termId}/invoice")
def invoice_from_term(workspaceId: UuidPath, termId: UuidPath, body: S.FromTermBody, auth: AuthCtx = Depends(require_auth),
                      ws: WorkspaceCtx = Depends(WRITE)):
    return created(svc.from_term(ws, auth.user, termId, body.issue))


@router.post("/billing-schedules/{rowId}/invoice")
def invoice_from_billing_row(workspaceId: UuidPath, rowId: UuidPath, body: S.FromTermBody, auth: AuthCtx = Depends(require_auth),
                             ws: WorkspaceCtx = Depends(WRITE)):
    return ok(svc.from_billing_row(ws, auth.user, rowId, body.issue))


@router.get("/client-payments")
def list_client_payments(workspaceId: UuidPath, q: S.ClientPaymentListQ = Depends(query_params(S.ClientPaymentListQ)), ws: WorkspaceCtx = Depends(READ)):
    items, meta = pay.list_payments(ws, q.model_dump())
    return ok(items, meta)


@router.get("/client-payments/open")
def client_open_invoices(workspaceId: UuidPath, q: S.ClientQ = Depends(query_params(S.ClientQ)), ws: WorkspaceCtx = Depends(READ)):
    return ok(pay.open_for_client(ws, q.clientId))


@router.post("/client-payments")
def receive_payment(workspaceId: UuidPath, body: S.ClientPaymentBody, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(WRITE)):
    return created(pay.receive(ws, auth.user, body.model_dump()))


@router.get("/client-payments/{paymentId}/receipt")
def receipt(workspaceId: UuidPath, paymentId: UuidPath, q: S.PdfQ = Depends(query_params(S.PdfQ)), ws: WorkspaceCtx = Depends(READ)):
    data, name = pay.get_receipt(ws, paymentId)
    return Response(content=data, media_type="application/pdf",
                    headers={**_PRIVATE, "Content-Disposition": f'{q.disposition}; filename="{name}"'})


@router.post("/client-payments/{paymentId}/send")
def send_receipt(workspaceId: UuidPath, paymentId: UuidPath, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(WRITE)):
    return ok(pay.send_receipt(ws, auth.user, paymentId))


@router.put("/client-payments/{paymentId}/attachment")
async def put_client_payment_attachment(workspaceId: UuidPath, paymentId: UuidPath, request: Request,
                                        auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(WRITE)):
    data = await _body(request, svc.ATTACHMENT_TYPES)
    await run_in_threadpool(pay.save_attachment, ws, auth.user, paymentId, data)
    return ok({"saved": True})


@router.get("/client-payments/{paymentId}/attachment")
def get_client_payment_attachment(workspaceId: UuidPath, paymentId: UuidPath, ws: WorkspaceCtx = Depends(READ)):
    data, mime = pay.read_attachment(ws, paymentId)
    return Response(content=data, media_type=mime, headers={**_PRIVATE, "Content-Disposition": "attachment"})


@router.post("/invoices/{invoiceId}/apply-credit")
def apply_credit(workspaceId: UuidPath, invoiceId: UuidPath, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(WRITE)):
    return ok(pay.apply_credit(ws, auth.user, invoiceId))


@router.get("/invoices/{invoiceId}")
def get_invoice(workspaceId: UuidPath, invoiceId: UuidPath, ws: WorkspaceCtx = Depends(READ)):
    return ok(svc.get_detail(ws, invoiceId))


@router.patch("/invoices/{invoiceId}")
def update_invoice(workspaceId: UuidPath, invoiceId: UuidPath, body: S.InvoicePatch, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(WRITE)):
    d = body.model_dump(exclude_unset=True)
    if body.items is not None:
        d["items"] = [i.model_dump() for i in body.items]
    return ok(svc.update_draft(ws, auth.user, invoiceId, d))


@router.post("/invoices/{invoiceId}/issue")
def issue_invoice(workspaceId: UuidPath, invoiceId: UuidPath, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(WRITE)):
    return ok(svc.issue(ws, auth.user, invoiceId))


@router.post("/invoices/{invoiceId}/cancel")
def cancel_invoice(workspaceId: UuidPath, invoiceId: UuidPath, body: S.CancelBody, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(WRITE)):
    return ok(svc.cancel(ws, auth.user, invoiceId, body.reason, can(ws.role, "invoices.manage")))


@router.get("/invoices/{invoiceId}/pdf")
def invoice_pdf(workspaceId: UuidPath, invoiceId: UuidPath, q: S.PdfQ = Depends(query_params(S.PdfQ)), ws: WorkspaceCtx = Depends(READ)):
    data, name = svc.get_pdf(ws, invoiceId)
    return Response(content=data, media_type="application/pdf",
                    headers={**_PRIVATE, "Content-Disposition": f'{q.disposition}; filename="{name}"'})


@router.post("/invoices/{invoiceId}/send")
def send_invoice(workspaceId: UuidPath, invoiceId: UuidPath, body: S.SendBody, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(WRITE)):
    return ok(svc.queue_send(ws, auth.user, invoiceId, body.recipients))


@router.post("/invoices/{invoiceId}/payments")
def record_payment(workspaceId: UuidPath, invoiceId: UuidPath, body: S.PaymentBody, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(WRITE)):
    return created(svc.record_payment(ws, auth.user, invoiceId, body.model_dump()))


@router.put("/invoices/{invoiceId}/payments/{paymentId}/attachment")
async def put_payment_attachment(workspaceId: UuidPath, invoiceId: UuidPath, paymentId: UuidPath, request: Request,
                                 auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(WRITE)):
    data = await _body(request, svc.ATTACHMENT_TYPES)
    await run_in_threadpool(svc.save_payment_attachment, ws, auth.user, invoiceId, paymentId, data)
    return ok({"saved": True})


@router.get("/invoices/{invoiceId}/payments/{paymentId}/attachment")
def get_payment_attachment(workspaceId: UuidPath, invoiceId: UuidPath, paymentId: UuidPath, ws: WorkspaceCtx = Depends(READ)):
    data, mime = svc.read_payment_attachment(ws, invoiceId, paymentId)
    return Response(content=data, media_type=mime, headers={**_PRIVATE, "Content-Disposition": 'attachment; filename="payment-proof"'})
