"""Client subscription routes (company workspaces)."""
from __future__ import annotations

from fastapi import APIRouter, Depends

from app.middleware.auth import AuthCtx, require_auth
from app.middleware.workspace import WorkspaceCtx
from app.schemas import client_subscriptions as S
from app.services import client_message_service as messages
from app.services import client_subscription_service as subs
from app.services import subscription_renewal_service as renewals
from app.services.clients_common import client_access
from app.utils.http import created, ok
from app.utils.validation import UuidPath, query_params

router = APIRouter(prefix="/workspaces/{workspaceId}/client-subscriptions", tags=["client subscriptions"], dependencies=[Depends(require_auth)])

READ = client_access("clients.read")
WRITE = client_access("clients.write")


@router.get("")
def list_subscriptions(workspaceId: UuidPath, q: S.SubscriptionListQ = Depends(query_params(S.SubscriptionListQ)), ws: WorkspaceCtx = Depends(READ)):
    items, meta = subs.list_subscriptions(ws, q.model_dump())
    return ok(items, meta)


@router.post("")
def create(workspaceId: UuidPath, body: S.SubscriptionCreate, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(WRITE)):
    item = subs.create(ws, auth.user, body.model_dump())
    if body.activate:
        messages.subscription_event(ws, auth.user, "activation", item["id"])
    return created(item)


@router.get("/{subscriptionId}")
def get_one(workspaceId: UuidPath, subscriptionId: UuidPath, ws: WorkspaceCtx = Depends(READ)):
    return ok(subs.get_one(ws, subscriptionId))


@router.get("/{subscriptionId}/schedule")
def billing_schedule(workspaceId: UuidPath, subscriptionId: UuidPath, ws: WorkspaceCtx = Depends(READ)):
    return ok(subs.billing_schedule(ws, subscriptionId))


@router.put("/{subscriptionId}")
def update(workspaceId: UuidPath, subscriptionId: UuidPath, body: S.SubscriptionFields, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(WRITE)):
    return ok(subs.update(ws, auth.user, subscriptionId, body.model_dump()))


@router.post("/{subscriptionId}/activate")
def activate(workspaceId: UuidPath, subscriptionId: UuidPath, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(WRITE)):
    item = subs.activate(ws, auth.user, subscriptionId)
    messages.subscription_event(ws, auth.user, "activation", subscriptionId)
    return ok(item)


@router.post("/{subscriptionId}/renew")
def renew(workspaceId: UuidPath, subscriptionId: UuidPath, body: S.RenewBody, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(WRITE)):
    return ok(renewals.renew(ws, auth.user, subscriptionId, body.model_dump()))


@router.post("/{subscriptionId}/suspend")
def suspend(workspaceId: UuidPath, subscriptionId: UuidPath, body: S.SuspendBody, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(WRITE)):
    return ok(renewals.suspend(ws, auth.user, subscriptionId, body.reason, body.fromDate))


@router.post("/{subscriptionId}/resume")
def resume(workspaceId: UuidPath, subscriptionId: UuidPath, body: S.ResumeBody, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(WRITE)):
    return ok(renewals.resume(ws, auth.user, subscriptionId, body.extend))


@router.post("/{subscriptionId}/cancel")
def cancel(workspaceId: UuidPath, subscriptionId: UuidPath, body: S.CancelBody, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(WRITE)):
    item = subs.cancel(ws, auth.user, subscriptionId, body.reason, body.effectiveDate)
    messages.subscription_event(ws, auth.user, "cancellation", subscriptionId)
    return ok(item)
