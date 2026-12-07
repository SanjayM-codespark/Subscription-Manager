"""Client-based renewal management for company workspaces (modules/clients/routes.js)."""
from __future__ import annotations

from fastapi import APIRouter, Depends, Request
from starlette.responses import Response

from app.middleware.auth import AuthCtx, require_auth
from app.middleware.rate_limit import client_ip
from app.middleware.workspace import WorkspaceCtx
from app.schemas import clients as S
from app.services import client_insight_service as insight
from app.services import client_message_service as messages
from app.services import client_services_service as services
from app.services import clients_service as clients
from app.services.audit import audit
from app.services.clients_common import client_access
from app.services.entitlements import assert_feature_for_read
from app.services.report_service import to_csv
from app.utils.http import created, ok
from app.utils.pagination import PageQ
from app.utils.permissions import can
from app.utils.validation import UuidPath, query_params

router = APIRouter(prefix="/workspaces/{workspaceId}", tags=["clients"], dependencies=[Depends(require_auth)])

READ = client_access("clients.read")
WRITE = client_access("clients.write")
MANAGE = client_access("clients.manage")
# the older client-service screens; they show every record, so Staff and Technicians do not get them
OLD_READ = client_access("legacy.read")
OLD_WRITE = client_access("legacy.write")


# ------------------------------------------------------------ clients
@router.get("/clients")
def list_clients(workspaceId: UuidPath, q: S.ClientListQ = Depends(query_params(S.ClientListQ)), ws: WorkspaceCtx = Depends(READ)):
    items, meta = clients.list_clients(ws, q.model_dump())
    return ok(items, meta)


@router.get("/clients/options")
def client_options(workspaceId: UuidPath, ws: WorkspaceCtx = Depends(READ)):
    return ok(clients.options(ws))


@router.post("/clients")
def create_client(workspaceId: UuidPath, request: Request, body: S.ClientBody, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(WRITE)):
    client = clients.create(ws, auth.user, body.model_dump(exclude_unset=True), client_ip(request))
    messages.welcome(ws, auth.user, client["id"], body.sendWelcome)   # imports do not come this way, so they send nothing
    return created(client)


@router.get("/clients/{clientId}")
def get_client(workspaceId: UuidPath, clientId: UuidPath, ws: WorkspaceCtx = Depends(READ)):
    return ok(clients.get_one(ws, clientId))


@router.patch("/clients/{clientId}")
def update_client(workspaceId: UuidPath, clientId: UuidPath, body: S.ClientPatch, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(WRITE)):
    return ok(clients.update(ws, auth.user, clientId, body.model_dump(exclude_unset=True)))


@router.get("/clients/{clientId}/contacts")
def list_contacts(workspaceId: UuidPath, clientId: UuidPath, ws: WorkspaceCtx = Depends(READ)):
    return ok(clients.list_contacts(ws, clientId))


@router.post("/clients/{clientId}/contacts")
def add_contact(workspaceId: UuidPath, clientId: UuidPath, body: S.ContactBody, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(WRITE)):
    return created(clients.add_contact(ws, auth.user, clientId, body.model_dump(exclude_unset=True)))


@router.patch("/clients/{clientId}/contacts/{contactId}")
def update_contact(workspaceId: UuidPath, clientId: UuidPath, contactId: UuidPath, body: S.ContactPatch,
                   auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(WRITE)):
    return ok(clients.update_contact(ws, auth.user, clientId, contactId, body.model_dump(exclude_unset=True)))


@router.delete("/clients/{clientId}/contacts/{contactId}")
def remove_contact(workspaceId: UuidPath, clientId: UuidPath, contactId: UuidPath, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(WRITE)):
    return ok(clients.remove_contact(ws, auth.user, clientId, contactId))


@router.get("/clients/{clientId}/notification-preferences")
def get_prefs(workspaceId: UuidPath, clientId: UuidPath, ws: WorkspaceCtx = Depends(READ)):
    return ok(clients.preferences(ws, clientId))


@router.put("/clients/{clientId}/notification-preferences")
def put_prefs(workspaceId: UuidPath, clientId: UuidPath, body: S.PrefsBody, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(WRITE)):
    return ok(clients.save_preferences(ws, auth.user, clientId, body.model_dump(exclude_unset=True)))


@router.get("/clients/{clientId}/activity")
def client_activity(workspaceId: UuidPath, clientId: UuidPath, q: PageQ = Depends(query_params(PageQ)), ws: WorkspaceCtx = Depends(READ)):
    items, meta = clients.activity(ws, clientId, q.page, q.pageSize)
    return ok(items, meta)


# ----------------------------------------------------------- services
@router.get("/client-services")
def list_services(workspaceId: UuidPath, q: S.ServiceListQ = Depends(query_params(S.ServiceListQ)), ws: WorkspaceCtx = Depends(OLD_READ)):
    items, meta = services.list_services(ws, q.model_dump())
    return ok(items, meta)


@router.get("/client-services/calendar")
def calendar(workspaceId: UuidPath, q: S.CalendarQ = Depends(query_params(S.CalendarQ)), ws: WorkspaceCtx = Depends(OLD_READ)):
    return ok(services.calendar(ws, q.month))


@router.post("/client-services")
def create_service(workspaceId: UuidPath, request: Request, body: S.ServiceCreate, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(OLD_WRITE)):
    return created(services.create(ws, auth.user, body.model_dump(exclude_unset=True), client_ip(request)))


@router.get("/client-services/{serviceId}")
def get_service(workspaceId: UuidPath, serviceId: UuidPath, ws: WorkspaceCtx = Depends(OLD_READ)):
    return ok(services.get_one(ws, serviceId))


@router.patch("/client-services/{serviceId}")
def update_service(workspaceId: UuidPath, serviceId: UuidPath, request: Request, body: S.ServiceUpdate,
                   auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(OLD_WRITE)):
    return ok(services.update(ws, auth.user, serviceId, body.model_dump(exclude_unset=True), client_ip(request)))


@router.post("/client-services/{serviceId}/cancel")
def cancel_service(workspaceId: UuidPath, serviceId: UuidPath, request: Request, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(OLD_WRITE)):
    return ok(services.cancel(ws, auth.user, serviceId, client_ip(request)))


@router.post("/client-services/{serviceId}/reactivate")
def reactivate_service(workspaceId: UuidPath, serviceId: UuidPath, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(OLD_WRITE)):
    return ok(services.reactivate(ws, auth.user, serviceId))


@router.post("/client-services/{serviceId}/renewal-pending")
def renewal_pending(workspaceId: UuidPath, serviceId: UuidPath, body: S.PendingBody, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(OLD_WRITE)):
    return ok(services.set_pending(ws, auth.user, serviceId, body.pending))


@router.post("/client-services/{serviceId}/renew")
def renew_service(workspaceId: UuidPath, serviceId: UuidPath, request: Request, body: S.RenewBody, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(OLD_WRITE)):
    d = body.model_dump(exclude_unset=True)
    d["payment"] = body.payment.model_dump()
    return created(services.renew(ws, auth.user, serviceId, d, client_ip(request)))


@router.get("/client-services/{serviceId}/history")
def service_history(workspaceId: UuidPath, serviceId: UuidPath, ws: WorkspaceCtx = Depends(OLD_READ)):
    return ok(services.service_history(ws, serviceId))


@router.get("/client-services/{serviceId}/reference")
def service_reference(workspaceId: UuidPath, serviceId: UuidPath, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(OLD_WRITE)):
    res = ok(services.reveal_reference(ws, auth.user, serviceId))
    res.headers["Cache-Control"] = "private, no-store"
    return res


@router.post("/client-services/{serviceId}/send-reminder")
def send_reminder(workspaceId: UuidPath, serviceId: UuidPath, body: S.ReminderBody, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(OLD_WRITE)):
    return ok(services.resend(ws, auth.user, serviceId, body.audience))


# ------------------------------------------------- renewal terms + payments
@router.get("/service-renewals")
def list_terms(workspaceId: UuidPath, q: S.TermListQ = Depends(query_params(S.TermListQ)), ws: WorkspaceCtx = Depends(OLD_READ)):
    items, meta = services.list_terms(ws, q.model_dump())
    return ok(items, meta)


@router.post("/service-renewals/{termId}/payments")
def record_payment(workspaceId: UuidPath, termId: UuidPath, body: S.RenewalPaymentBody, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(OLD_WRITE)):
    return created(services.record_payment(ws, auth.user, termId, body.model_dump()))


@router.get("/renewal-payments")
def list_renewal_payments(workspaceId: UuidPath, q: S.RenewalPaymentListQ = Depends(query_params(S.RenewalPaymentListQ)), ws: WorkspaceCtx = Depends(OLD_READ)):
    out = services.list_payments(ws, q.model_dump())
    return ok({"items": out["items"], "totals": out["totals"]}, out["meta"])


@router.patch("/renewal-payments/{paymentId}")
def update_renewal_payment(workspaceId: UuidPath, paymentId: UuidPath, body: S.PaymentPatch, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(OLD_WRITE)):
    return ok(services.update_payment(ws, auth.user, paymentId, body.model_dump(exclude_unset=True)))


# ------------------------------------------------- service categories
@router.get("/service-categories")
def list_service_categories(workspaceId: UuidPath, q: S.ServiceCategoriesQ = Depends(query_params(S.ServiceCategoriesQ)), ws: WorkspaceCtx = Depends(client_access("catalogue.read"))):
    return ok(services.list_categories(ws, include_inactive=q.includeInactive == "true" and can(ws.role, "clients.manage")))


@router.post("/service-categories")
def create_service_category(workspaceId: UuidPath, body: S.CategoryNameBody, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(MANAGE)):
    return created(services.create_category(ws, auth.user, body.name))


@router.patch("/service-categories/{categoryId}")
def update_service_category(workspaceId: UuidPath, categoryId: UuidPath, body: S.CategoryUpdate, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(MANAGE)):
    return ok(services.update_category(ws, auth.user, categoryId, body.model_dump(exclude_unset=True)))


@router.delete("/service-categories/{categoryId}")
def delete_service_category(workspaceId: UuidPath, categoryId: UuidPath, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(MANAGE)):
    return ok(services.remove_category(ws, auth.user, categoryId))


# ------------------------------------------------- notifications + settings
@router.get("/client-notifications")
def client_notifications(workspaceId: UuidPath, q: S.ClientNotificationsQ = Depends(query_params(S.ClientNotificationsQ)),
                         auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(OLD_READ)):
    items, meta = insight.list_notifications(ws, auth.user, can(ws.role, "clients.manage"), q.model_dump())
    return ok(items, meta)


@router.post("/client-notifications/{notificationId}/retry")
def retry_notification(workspaceId: UuidPath, notificationId: UuidPath, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(OLD_WRITE)):
    return ok(insight.retry_notification(ws, auth.user, notificationId))


@router.get("/client-settings")
def get_settings(workspaceId: UuidPath, ws: WorkspaceCtx = Depends(OLD_READ)):
    return ok(insight.get_settings(ws))


@router.put("/client-settings")
def put_settings(workspaceId: UuidPath, body: S.SettingsBody, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(MANAGE)):
    return ok(insight.save_settings(ws, auth.user, body.model_dump()))


# ------------------------------------------------- dashboard + reports
@router.get("/client-dashboard")
def client_dashboard(workspaceId: UuidPath, q: S.DashboardQ = Depends(query_params(S.DashboardQ)), ws: WorkspaceCtx = Depends(OLD_READ)):
    return ok(insight.dashboard(ws, q.model_dump()))


@router.get("/client-reports")
def client_report_catalog(workspaceId: UuidPath, ws: WorkspaceCtx = Depends(OLD_READ)):
    return ok(insight.report_catalog())


from typing import Literal  # noqa: E402

ClientReportType = Literal["client_wise", "service_wise", "upcoming", "overdue", "monthly_revenue", "yearly_revenue", "payment_collection", "client_history"]


@router.get("/client-reports/{type}")
def client_report(workspaceId: UuidPath, type: ClientReportType, request: Request, q: S.ClientReportQ = Depends(query_params(S.ClientReportQ)),
                  auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(OLD_READ)):
    ent = ws.entitlements
    assert_feature_for_read(ent, "advancedReports")
    if q.format == "csv":
        assert_feature_for_read(ent, "csvExport")
    f = {k: v for k, v in q.model_dump().items() if v is not None}
    report = insight.run_report(ws, type, f)
    if q.format == "csv":
        audit(None, workspace_id=ws.id, actor_id=auth.user.id, action="client_report.exported", entity_type="report", entity_id=type, ip=client_ip(request))
        return Response(content=to_csv(report).encode("utf-8"), headers={
            "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": f'attachment; filename="client-{type}-{report["generatedAt"][:10]}.csv"',
            "Cache-Control": "private, no-store"})
    return ok(report)
