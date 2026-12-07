"""All /api/v1 routes (port of backend/src/routes.js). Order matters where paths overlap."""
from fastapi import APIRouter, Depends

from app.api.routes import (auth, billing, catalogue, categories, client_subscriptions, clients, invoices, notifications, onboarding, payments, platform_admin, public,
                            renewals, reports, subscription_reminders, workspaces)
from app.api.routes import client_documents, client_import, client_dependents, client_fields, client_messages, client_money, quotations, subscription_bulk, client_portal, online_payments, digest, flow_reports, work_calendar, insights, service_tasks
from app.middleware.rate_limit import api_limiter

api_router = APIRouter(prefix="/api/v1", dependencies=[Depends(api_limiter)])

api_router.include_router(auth.router)
api_router.include_router(public.router)
api_router.include_router(billing.pricing_router)
api_router.include_router(billing.checkout_router)
api_router.include_router(billing.subscription_router)
api_router.include_router(categories.router)
api_router.include_router(renewals.router)
api_router.include_router(payments.router)
api_router.include_router(clients.router)
api_router.include_router(catalogue.router)
api_router.include_router(client_subscriptions.router)
api_router.include_router(invoices.router)
api_router.include_router(subscription_reminders.router)
api_router.include_router(client_documents.router)
api_router.include_router(insights.router)
api_router.include_router(flow_reports.router)
api_router.include_router(client_import.router)
api_router.include_router(service_tasks.router)
api_router.include_router(digest.router)
api_router.include_router(work_calendar.router)
api_router.include_router(client_messages.router)
api_router.include_router(client_money.router)
api_router.include_router(quotations.router)
api_router.include_router(subscription_bulk.router)
api_router.include_router(client_portal.router)
api_router.include_router(client_portal.admin_router)
api_router.include_router(online_payments.router)
api_router.include_router(online_payments.admin_router)
api_router.include_router(client_dependents.router)
api_router.include_router(client_fields.router)
for _r in notifications.extra_routers:      # devices, reminder rules / preferences (workspace-scoped)
    if _r.prefix.startswith("/workspaces"):
        api_router.include_router(_r)
api_router.include_router(reports.router)
api_router.include_router(workspaces.router)
api_router.include_router(onboarding.router)
api_router.include_router(notifications.notification_router)
for _r in notifications.extra_routers:
    if not _r.prefix.startswith("/workspaces"):
        api_router.include_router(_r)
api_router.include_router(platform_admin.router)
