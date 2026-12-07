"""One pass of the worker's jobs (plan reminders, billing lifecycle, deliver due notifications), then exit.

For hosts without a persistent process, run from cron every few minutes, e.g.
    */5 * * * * cd /path/to/backend-fastapi && .venv/bin/python -m app.run_jobs
"""
import sys

from app.core.logging import logger
from app.database.session import dispose
from app.notifications.dispatcher import dispatch_client_due, dispatch_due, plan_all_reminders
from app.services.billing_schedule_service import refresh_schedules
from app.services.invoice_service import generate_due_invoices
from app.services.subscription_reminder_service import queue_due as queue_subscription_reminders
from app.services.digest_service import send_due as send_daily_digests
from app.services.service_task_service import sync_all as plan_service_tasks
from app.services.subscription_renewal_service import auto_renew_due
from app.services.subscriptions_service import run_lifecycle
from app.services.trial_service import dispatch_notifications as dispatch_trial_reminders


def main() -> int:
    failed = False
    for job, fn in (("plan", plan_all_reminders), ("schedules", refresh_schedules), ("auto-renew", auto_renew_due), ("service-tasks", plan_service_tasks), ("billing", run_lifecycle), ("invoices", generate_due_invoices), ("subscription-reminders", queue_subscription_reminders), ("daily-digest", send_daily_digests), ("dispatch", dispatch_due), ("dispatch-clients", dispatch_client_due), ("dispatch-trials", dispatch_trial_reminders)):
        try:
            logger.info("job %s finished: %s", job, fn())
        except Exception as e:  # noqa: BLE001
            failed = True
            logger.error("job %s failed: %s", job, e)
    dispose()
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
