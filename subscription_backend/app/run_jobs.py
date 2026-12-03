"""One pass of the worker's jobs (plan reminders, billing lifecycle, deliver due notifications), then exit.

For hosts without a persistent process, run from cron every few minutes, e.g.
    */5 * * * * cd /path/to/backend-fastapi && .venv/bin/python -m app.run_jobs
"""
import sys

from app.core.logging import logger
from app.database.session import dispose
from app.notifications.dispatcher import dispatch_client_due, dispatch_due, plan_all_reminders
from app.services.subscriptions_service import run_lifecycle


def main() -> int:
    failed = False
    for job, fn in (("plan", plan_all_reminders), ("billing", run_lifecycle), ("dispatch", dispatch_due), ("dispatch-clients", dispatch_client_due)):
        try:
            logger.info("job %s finished: %s", job, fn())
        except Exception as e:  # noqa: BLE001
            failed = True
            logger.error("job %s failed: %s", job, e)
    dispose()
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
