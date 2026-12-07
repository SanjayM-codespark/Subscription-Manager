"""Renew, auto-renew, suspend and resume client subscriptions (scope 4.6.9, 4.6.11, 4.6.12).

A renewal is a new subscription row for the next term, linked to the one it continues. A suspension keeps the same row:
billing and reminders pause, and on resuming either the periods that started meanwhile are not charged, or everything
still unbilled moves later by the suspended days and the expiry is extended.
"""
from __future__ import annotations

from decimal import Decimal
from typing import Optional

from app.core.errors import AppError, bad_request, conflict
from app.core.logging import logger
from app.database.session import query, sqlstate, with_tx
from app.services import billing_schedule_service as schedule
from app.services import service_task_service as tasks
from app.services import client_subscription_service as subs
from app.services import invoice_service, subscription_reminder_service
from app.services.clients_common import log_activity
from app.utils.dates import add_days, diff_days, today_in

AUTO_CATCH_UP_DAYS = 30   # a missed run is made up for this long; older terms are left for staff to decide


def _insert_term(db, ws_id, timezone, old: dict, d: dict, user_id) -> str:
    """The next term of `old`, active at once. `d` may override startDate, termMonths and unitPrice."""
    if old["status"] != "active":
        raise conflict({"draft": "Activate this subscription first", "suspended": "Resume this subscription before renewing it",
                        "cancelled": "A cancelled subscription cannot be renewed"}[old["status"]])
    if not old["expiry_date"]:
        raise conflict("An open-ended subscription has no term to renew")
    if db.query(f"SELECT 1 FROM client_subscriptions n WHERE n.renewed_from_id = $1 AND {subs.LIVE_RENEWAL}", [old["id"]]).rowcount:
        raise conflict("This subscription has already been renewed")
    if not old["service_active"]:
        raise conflict("This service is switched off, so it cannot start a new term")
    if db.query("SELECT status FROM clients WHERE id = $1", [old["client_id"]]).rows[0]["status"] != "active":
        raise conflict("This client is inactive")
    start = d.get("startDate") or add_days(old["expiry_date"], 1)
    if start <= old["expiry_date"]:
        raise bad_request("Validation failed", {"startDate": "The new term must start after the current expiry date"})
    term = d.get("termMonths") or old["term_months"]
    if not term:
        raise bad_request("Validation failed", {"termMonths": "Enter the length of the new term in months"})
    terms = {**old, "term_months": term, "tax_applicable": old["tax_applicable"] or Decimal(old["tax_rate"]) > 0}
    values = subs._values({
        "details": old["details"]["values"], "quantity": old["quantity"],
        "unitPrice": d["unitPrice"] if d.get("unitPrice") is not None else old["unit_price"], "discountType": old["discount_type"],
        "discountValue": old["discount_value"], "taxRate": old["tax_rate"], "startDate": start, "expiryDate": None,
        "billingCycle": old["billing_cycle"], "cycleMonths": old["cycle_months"], "autoRenew": old["auto_renew"],
        "assignedUserId": old["assigned_user_id"], "notes": old["notes"],
    }, terms, old["details"]["fields"])
    values.update({k: old[k] for k in ("client_id", "service_id", "currency", "billing_mode", "invoice_lead_days", "payment_terms_days",
                                       "grace_days", "renewal_rule_id", "payment_rule_id", "dependent_id",
                                       "reminders_paused")})
    values.update({"workspace_id": ws_id, "term_months": term, "status": "active", "created_by": user_id, "renewed_from_id": old["id"]})
    marks = ",".join(f"${i}" for i in range(1, len(values) + 1))
    new_id = db.query(f"INSERT INTO client_subscriptions({','.join(values)}, activated_at) VALUES ({marks}, now()) RETURNING id",
                      list(values.values())).rows[0]["id"]
    schedule.sync(db, new_id, today_in(timezone))
    tasks.sync(db, new_id, today_in(timezone))
    # reminders about the old term are no longer true
    db.query("""UPDATE client_notification_logs SET status = 'cancelled'
                 WHERE subscription_id = $1 AND status = 'pending' AND invoice_id IS NULL AND template = 'subscription_reminder'""", [old["id"]])
    log_activity(db, workspace_id=ws_id, client_id=old["client_id"], actor_id=user_id, action="client_subscription.renewed",
                 details={"id": old["id"], "newId": new_id, "automatic": user_id is None})
    return new_id


def renew(ws, user, id_, d: dict) -> dict:
    def run(db):
        return _insert_term(db, ws.id, ws.timezone, subs._locked(db, ws, id_), d, user.id)

    try:
        new_id = with_tx(run)
    except Exception as e:  # noqa: BLE001
        if sqlstate(e) == "23505":
            raise conflict("This subscription has already been renewed")
        raise

    # the term exists from here on: an invoice or email that cannot be made is reported, not rolled back
    warnings, invoice_id, emailed = [], None, []
    if d["createInvoice"]:
        try:
            rows = schedule.rows_for(subs.pool, new_id)
            invoice_id = invoice_service.from_billing_row(ws, user, rows[0]["id"], True)["id"] if rows else None
        except AppError as e:
            warnings.append(f"The invoice was not created: {e.message}")
    if d["sendConfirmation"]:
        emailed = with_tx(lambda db: subscription_reminder_service.queue_confirmation(db, ws.id, new_id, invoice_id=invoice_id, user_id=user.id))
        if not emailed:
            warnings.append("No confirmation was emailed: the client has no email address or email to them is switched off")
    return {"subscription": subs.get_one(ws, new_id), "invoiceId": invoice_id, "confirmationSentTo": emailed, "warnings": warnings}


def auto_renew_due() -> int:
    """Job: starts the next term of auto-renewing subscriptions on their expiry date and emails the confirmation.
    The invoice follows the company's automatic invoice setting. A term renewed once (even if that renewal was later
    cancelled) is never renewed again by this job."""
    due = query(
        """SELECT s.id, s.workspace_id, w.timezone FROM client_subscriptions s
             JOIN workspaces w ON w.id = s.workspace_id JOIN clients c ON c.id = s.client_id JOIN services v ON v.id = s.service_id
            WHERE s.status = 'active' AND s.auto_renew AND s.term_months IS NOT NULL AND s.expiry_date IS NOT NULL
              AND w.status = 'active' AND c.status = 'active' AND v.is_active
              AND s.expiry_date <= (now() AT TIME ZONE w.timezone)::date
              AND s.expiry_date >= (now() AT TIME ZONE w.timezone)::date - $1::int
              AND NOT EXISTS (SELECT 1 FROM client_subscriptions n WHERE n.renewed_from_id = s.id)
            ORDER BY s.expiry_date LIMIT 200""", [AUTO_CATCH_UP_DAYS]).rows
    made = 0
    for r in due:
        def run(db, r=r):
            old = db.query("""SELECT s.*, v.tax_applicable, v.is_active AS service_active FROM client_subscriptions s
                                JOIN services v ON v.id = s.service_id WHERE s.id = $1 FOR UPDATE OF s""", [r["id"]]).rows[0]
            if db.query("SELECT 1 FROM client_subscriptions WHERE renewed_from_id = $1", [r["id"]]).rowcount:
                return 0
            new_id = _insert_term(db, r["workspace_id"], r["timezone"], old, {}, None)
            subscription_reminder_service.queue_confirmation(db, r["workspace_id"], new_id)
            return 1
        try:
            made += with_tx(run)
        except Exception as e:  # noqa: BLE001  one subscription must not stop the others
            logger.warning("auto-renewal of subscription %s failed: %s", r["id"], e)
    return made


def suspend(ws, user, id_, reason: str, from_date: Optional[str]) -> dict:
    def run(db):
        old = subs._locked(db, ws, id_)
        today = today_in(ws.timezone)
        if old["status"] != "active":
            raise conflict("Only an active subscription can be suspended")
        if old["expiry_date"] and old["expiry_date"] < today:
            raise conflict("This subscription has already expired")
        day = from_date or today
        if day > today:
            raise bad_request("Validation failed", {"fromDate": "Suspension cannot start in the future"})
        db.query("UPDATE client_subscriptions SET status = 'suspended', suspended_from = $2, suspend_reason = $3 WHERE id = $1",
                 [id_, day, reason])
        log_activity(db, workspace_id=ws.id, client_id=old["client_id"], actor_id=user.id, action="client_subscription.suspended",
                     details={"id": id_, "reason": reason, "from": day})
        return subs.get_one(ws, id_, db)

    return with_tx(run)


def resume(ws, user, id_, extend: bool) -> dict:
    def run(db):
        old = subs._locked(db, ws, id_)
        if old["status"] != "suspended":
            raise conflict("This subscription is not suspended")
        today = today_in(ws.timezone)
        since = max(old["suspended_from"], old["start_date"])   # a term that had not started lost no days
        days = max(0, diff_days(today, since))
        db.query("UPDATE client_subscriptions SET status = 'active', suspended_from = NULL, suspend_reason = NULL WHERE id = $1", [id_])
        if extend and days:
            pauses = {"items": [*old["pauses"]["items"], {"from": since, "days": days}]}
            db.query("""UPDATE client_subscriptions SET pauses = $2, extended_days = extended_days + $3::int, expiry_date = expiry_date + $3::int,
                          expiry_reason = CASE WHEN expiry_date IS NULL THEN expiry_reason ELSE $4 END WHERE id = $1""",
                     [id_, pauses, days, f"Extended by {days} days after suspension"])
        elif not extend:
            db.query("""UPDATE billing_schedules SET status = 'void'
                         WHERE subscription_id = $1 AND status = 'scheduled' AND period_start >= $2 AND period_start < $3""",
                     [id_, old["suspended_from"], today])
            tasks.cancel_between(db, id_, old["suspended_from"], today)
        schedule.sync(db, id_, today)
        tasks.sync(db, id_, today)
        log_activity(db, workspace_id=ws.id, client_id=old["client_id"], actor_id=user.id, action="client_subscription.resumed",
                     details={"id": id_, "days": days, "extended": bool(extend and days)})
        return subs.get_one(ws, id_, db)

    return with_tx(run)
