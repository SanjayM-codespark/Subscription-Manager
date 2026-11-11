from fastapi import APIRouter, Depends, Request
from starlette.concurrency import run_in_threadpool
from starlette.responses import Response

from app.services import runtime_settings as rs
from app.core.errors import AppError
from app.middleware.auth import AuthCtx, require_auth
from app.middleware.rate_limit import client_ip
from app.middleware.workspace import WorkspaceCtx, workspace_access
from app.schemas.renewals import CorrectPaymentBody, PaymentListQ
from app.services import payment_service as svc
from app.utils.http import created, ok
from app.utils.validation import UuidPath, query_params

router = APIRouter(prefix="/workspaces/{workspaceId}/payments", tags=["payments"], dependencies=[Depends(require_auth)])


@router.get("")
def list_payments(workspaceId: UuidPath, q: PaymentListQ = Depends(query_params(PaymentListQ)),
                  ws: WorkspaceCtx = Depends(workspace_access("payment.read"))):
    out = svc.list_payments(ws, page=q.page, page_size=q.pageSize, renewalId=q.renewalId, from_=q.from_, to=q.to, method=q.method,
                            currency=q.currency, q=q.q, sort=q.sort, order=q.order, includeVoided=q.includeVoided == "true")
    return ok({"items": out["items"], "totals": out["totals"]}, out["meta"])


@router.get("/{paymentId}")
def get_payment(workspaceId: UuidPath, paymentId: UuidPath, ws: WorkspaceCtx = Depends(workspace_access("payment.read"))):
    return ok(svc.get_one(ws, paymentId))


@router.post("/{paymentId}/correct")
def correct_payment(workspaceId: UuidPath, paymentId: UuidPath, request: Request, body: CorrectPaymentBody,
                    auth: AuthCtx = Depends(require_auth),
                    ws: WorkspaceCtx = Depends(workspace_access("payment.write", assignee=True))):
    return created(svc.correct(ws, auth.user, paymentId, body.model_dump(exclude_unset=True), client_ip(request)))


@router.put("/{paymentId}/receipt")
async def save_receipt(workspaceId: UuidPath, paymentId: UuidPath, request: Request, auth: AuthCtx = Depends(require_auth),
                       ws: WorkspaceCtx = Depends(workspace_access("payment.write", assignee=True))):
    ctype = (request.headers.get("content-type") or "").split(";")[0].strip().lower()
    body = None
    if ctype in svc.RECEIPT_TYPES:
        body = await request.body()
        if len(body) > int(rs.get("MAX_UPLOAD_MB")) * 1024 * 1024:
            raise AppError(413, "PAYLOAD_TOO_LARGE", "Request too large")
    await run_in_threadpool(svc.save_receipt, ws, auth.user, paymentId, body, client_ip(request))
    return ok({"saved": True})


# receipts are private: only authenticated workspace members can download, never a static dir
@router.get("/{paymentId}/receipt")
def read_receipt(workspaceId: UuidPath, paymentId: UuidPath, ws: WorkspaceCtx = Depends(workspace_access("payment.read"))):
    data, mime = svc.read_receipt(ws, paymentId)
    return Response(content=data, media_type=mime, headers={
        "X-Content-Type-Options": "nosniff", "Content-Disposition": 'attachment; filename="receipt"', "Cache-Control": "private, no-store"})
