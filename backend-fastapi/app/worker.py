"""Background worker (port of worker/src/index.js and scripts/run-jobs.js).

A separate long-running process: plans reminders and delivers queued notifications, and runs the billing
lifecycle. Run it with `python -m app.worker`; for hosts without a persistent process run `python -m app.run_jobs`
from cron every few minutes instead.
"""
from __future__ import annotations

import signal
import sys
import threading
import time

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

DISPATCH_EVERY_S = 15
PLAN_EVERY_S = 15 * 60

_stop = threading.Event()
_lock = threading.Lock()  # jobs run one at a time, like the single promise chain in the Node worker


def _guarded(name: str, fn):
    def run():
        if _stop.is_set():
            return
        with _lock:
            try:
                out = fn()
                if out and (isinstance(out, dict) and out.get("claimed") or (isinstance(out, int) and out > 0)):
                    logger.info("job %s finished: %s", name, out)
            except Exception as e:  # noqa: BLE001
                logger.error("job %s failed: %s", name, e)  # next tick retries; rows are idempotent
    return run


def _lifecycle():
    return sum(run_lifecycle().values())


JOBS = [
    ("dispatch", dispatch_due, DISPATCH_EVERY_S),
    ("dispatch-clients", dispatch_client_due, DISPATCH_EVERY_S),
    # free-trial reminders (email, in-app, browser alert) fall due to the minute, so they are delivered on the short cycle
    ("dispatch-trials", dispatch_trial_reminders, DISPATCH_EVERY_S),
    ("plan", plan_all_reminders, PLAN_EVERY_S),
    ("schedules", refresh_schedules, PLAN_EVERY_S),
    # the next term of auto-renewing client subscriptions, before the invoices job bills it
    ("auto-renew", auto_renew_due, PLAN_EVERY_S),
    ("service-tasks", plan_service_tasks, PLAN_EVERY_S),
    ("daily-digest", send_daily_digests, 60),
    # invoices prepared (or issued) ahead of renewal, for workspaces that switched automatic invoices on
    ("invoices", generate_due_invoices, PLAN_EVERY_S),
    # paid-term expiry, grace period, expiry reminders and clean-up of unpaid registrations
    ("billing", _lifecycle, PLAN_EVERY_S),
    # reminder rules of client subscriptions; sends nothing until a workspace switches them on
    ("subscription-reminders", queue_subscription_reminders, PLAN_EVERY_S),
]


def main() -> None:
    logger.info("worker started")
    _guarded("plan", plan_all_reminders)()
    _guarded("billing", _lifecycle)()
    due = {name: time.monotonic() + every for name, _fn, every in JOBS}
    fns = {name: _guarded(name, fn) for name, fn, _every in JOBS}

    def shutdown(signum, _frame):
        logger.info("worker stopping (signal %s)", signum)
        _stop.set()

    signal.signal(signal.SIGINT, shutdown)
    signal.signal(signal.SIGTERM, shutdown)
    while not _stop.is_set():
        now = time.monotonic()
        for name, _fn, every in JOBS:
            if now >= due[name]:
                fns[name]()
                due[name] = time.monotonic() + every
        _stop.wait(1)
    with _lock:
        dispose()
    sys.exit(0)


if __name__ == "__main__":
    main()
