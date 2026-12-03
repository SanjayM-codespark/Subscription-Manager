from fastapi import APIRouter, Depends, Request

from app.middleware.auth import AuthCtx, require_auth
from app.middleware.rate_limit import client_ip
from app.middleware.workspace import WorkspaceCtx, workspace_access
from app.schemas.renewals import (BulkBody, CompleteBody, CreateRenewalBody, PaymentBody, RenewalListQ,
                                  UpdateRenewalBody)
from app.services import payment_service as payments
from app.services import renewal_service as svc
from app.utils.dates import today_in
from app.utils.http import created, ok
from app.utils.validation import UuidPath, query_params

router = APIRouter(prefix="/workspaces/{workspaceId}/renewals", tags=["renewals"], dependencies=[Depends(require_auth)])


@router.get("")
def list_renewals(workspaceId: UuidPath, q: RenewalListQ = Depends(query_params(RenewalListQ)),
                  ws: WorkspaceCtx = Depends(workspace_access("renewal.read"))):
    items, meta = svc.list_renewals(ws, q.model_dump())
    return ok(items, meta)


@router.post("")
def create_renewal(workspaceId: UuidPath, request: Request, body: CreateRenewalBody, auth: AuthCtx = Depends(require_auth),
                   ws: WorkspaceCtx = Depends(workspace_access("renewal.write"))):
    return created(svc.create(ws, auth.user, body.model_dump(), client_ip(request)))


@router.post("/bulk")
def bulk(workspaceId: UuidPath, request: Request, body: BulkBody, auth: AuthCtx = Depends(require_auth),
         ws: WorkspaceCtx = Depends(workspace_access("renewal.write"))):
    return ok(svc.bulk(ws, auth.user, body.ids, body.action, client_ip(request)))


@router.get("/{renewalId}")
def get_renewal(workspaceId: UuidPath, renewalId: UuidPath, ws: WorkspaceCtx = Depends(workspace_access("renewal.read"))):
    return ok(svc.get_one(ws, renewalId))


@router.patch("/{renewalId}")
def update_renewal(workspaceId: UuidPath, renewalId: UuidPath, request: Request, body: UpdateRenewalBody,
                   auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(workspace_access("renewal.write"))):
    return ok(svc.update(ws, auth.user, renewalId, body.model_dump(exclude_unset=True), client_ip(request)))


@router.post("/{renewalId}/cancel")
def cancel_renewal(workspaceId: UuidPath, renewalId: UuidPath, request: Request, auth: AuthCtx = Depends(require_auth),
                   ws: WorkspaceCtx = Depends(workspace_access("renewal.write"))):
    return ok(svc.cancel(ws, auth.user, renewalId, client_ip(request)))


@router.post("/{renewalId}/archive")
def archive_renewal(workspaceId: UuidPath, renewalId: UuidPath, request: Request, auth: AuthCtx = Depends(require_auth),
                    ws: WorkspaceCtx = Depends(workspace_access("renewal.write"))):
    return ok(svc.archive(ws, auth.user, renewalId, client_ip(request)))


@router.post("/{renewalId}/complete")
def complete_renewal(workspaceId: UuidPath, renewalId: UuidPath, request: Request, body: CompleteBody,
                     auth: AuthCtx = Depends(require_auth),
                     ws: WorkspaceCtx = Depends(workspace_access("renewal.complete", assignee=True))):
    inp = body.model_dump(exclude_unset=True)
    if inp.get("payment") is not None:
        # sensible defaults: paid today (workspace tz) for the recorded cost
        cur = svc.get_one(ws, renewalId)
        p = {k: v for k, v in inp["payment"].items() if v is not None or k in ("transactionRef", "notes")}
        p.setdefault("paymentDate", today_in(ws.timezone))
        p.setdefault("amount", cur["expectedCost"])
        inp["payment"] = p
    elif "payment" in inp:
        del inp["payment"]
    return ok(svc.complete(ws, auth.user, renewalId, inp, client_ip(request)))


@router.get("/{renewalId}/periods")
def periods(workspaceId: UuidPath, renewalId: UuidPath, ws: WorkspaceCtx = Depends(workspace_access("renewal.read"))):
    return ok(svc.list_periods(ws, renewalId))


@router.get("/{renewalId}/payments")
def renewal_payments(workspaceId: UuidPath, renewalId: UuidPath, ws: WorkspaceCtx = Depends(workspace_access("payment.read"))):
    out = payments.list_payments(ws, page=1, page_size=100, renewalId=renewalId, includeVoided=True)
    return ok({"items": out["items"], "totals": out["totals"]})


@router.post("/{renewalId}/payments")
def record_payment(workspaceId: UuidPath, renewalId: UuidPath, request: Request, body: PaymentBody,
                   auth: AuthCtx = Depends(require_auth),
                   ws: WorkspaceCtx = Depends(workspace_access("payment.write", assignee=True))):
    return created(payments.record(ws, auth.user, renewalId, body.model_dump(), client_ip(request)))
