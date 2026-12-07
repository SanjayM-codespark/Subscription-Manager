"""Reminder rules, message templates and manual reminders for client subscriptions (company workspaces)."""
from __future__ import annotations

from fastapi import APIRouter, Depends

from app.middleware.auth import AuthCtx, require_auth
from app.middleware.workspace import WorkspaceCtx
from app.schemas import subscription_reminders as S
from app.schemas.invoices import PageQ
from app.services import subscription_reminder_service as svc
from app.services.clients_common import client_access
from app.services.own_records import assert_own
from app.utils.http import created, ok
from app.utils.validation import UuidPath, query_params

router = APIRouter(prefix="/workspaces/{workspaceId}/subscription-reminders", tags=["subscription reminders"],
                   dependencies=[Depends(require_auth)])

READ = client_access("clients.read")                     # the reminders of one subscription
RULES = client_access("reminder_rules.read")             # rules, wording and the whole email log
SEND = client_access("reminders.send")                   # send now, skip
MANAGE = client_access("reminder_rules.manage")


@router.get("")
def overview(workspaceId: UuidPath, ws: WorkspaceCtx = Depends(RULES)):
    return ok(svc.overview(ws))


@router.put("/settings")
def save_settings(workspaceId: UuidPath, body: S.SettingsBody, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(MANAGE)):
    return ok(svc.save_settings(ws, auth.user, body.enabled, body.minGapHours))


@router.post("/rules")
def create_rule(workspaceId: UuidPath, body: S.RuleBody, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(MANAGE)):
    return created(svc.save_rule(ws, auth.user, None, body.model_dump()))


@router.put("/rules/{ruleId}")
def update_rule(workspaceId: UuidPath, ruleId: UuidPath, body: S.RuleBody, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(MANAGE)):
    return ok(svc.save_rule(ws, auth.user, ruleId, body.model_dump()))


@router.delete("/rules/{ruleId}")
def delete_rule(workspaceId: UuidPath, ruleId: UuidPath, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(MANAGE)):
    svc.delete_rule(ws, auth.user, ruleId)
    return ok({"deleted": True})


@router.put("/services/{serviceId}")
def assign_service(workspaceId: UuidPath, serviceId: UuidPath, body: S.AssignBody, ws: WorkspaceCtx = Depends(MANAGE)):
    svc.assign(ws, "services", serviceId, body.renewalRuleId, body.paymentRuleId)
    return ok({"saved": True})


@router.get("/templates")
def templates(workspaceId: UuidPath, ws: WorkspaceCtx = Depends(RULES)):
    return ok(svc.list_templates(ws))


@router.put("/templates/{code}")
def save_template(workspaceId: UuidPath, code: str, body: S.WordingBody, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(MANAGE)):
    return ok(svc.save_template(ws, auth.user, code, body.subject, body.body))


@router.delete("/templates/{code}")
def reset_template(workspaceId: UuidPath, code: str, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(MANAGE)):
    return ok(svc.reset_template(ws, auth.user, code))


@router.post("/templates/{code}/preview")
def preview(workspaceId: UuidPath, code: str, body: S.WordingBody, ws: WorkspaceCtx = Depends(MANAGE)):
    return ok(svc.preview(ws, code, body.subject, body.body))


@router.post("/templates/{code}/test")
def send_test(workspaceId: UuidPath, code: str, body: S.WordingBody, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(MANAGE)):
    return ok(svc.send_test(ws, auth.user, code, body.subject, body.body))


@router.post("/send")
def send_now(workspaceId: UuidPath, body: S.SendNowBody, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(SEND)):
    assert_own(ws, subscription_id=body.subscriptionId, invoice_id=body.invoiceId)
    return ok(svc.send_now(ws, auth.user, code=body.template, subscription_id=body.subscriptionId, invoice_id=body.invoiceId))


@router.get("/log")
def reminder_log(workspaceId: UuidPath, q: PageQ = Depends(query_params(PageQ)), ws: WorkspaceCtx = Depends(RULES)):
    items, meta = svc.log(ws, q.model_dump())
    return ok(items, meta)


@router.get("/subscriptions/{subscriptionId}")
def for_subscription(workspaceId: UuidPath, subscriptionId: UuidPath, ws: WorkspaceCtx = Depends(READ)):
    return ok(svc.for_subscription(ws, subscriptionId))


@router.put("/subscriptions/{subscriptionId}")
def assign_subscription(workspaceId: UuidPath, subscriptionId: UuidPath, body: S.AssignBody, ws: WorkspaceCtx = Depends(MANAGE)):
    svc.assign(ws, "client_subscriptions", subscriptionId, body.renewalRuleId, body.paymentRuleId)
    return ok({"saved": True})


@router.put("/subscriptions/{subscriptionId}/skip")
def skip(workspaceId: UuidPath, subscriptionId: UuidPath, body: S.SkipBody, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(SEND)):
    svc.set_skip(ws, auth.user, subscriptionId, body.model_dump())
    return ok({"saved": True})
