"""Customer subscription views + lifecycle job (modules/billing/subscriptions.js)."""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Optional

from app.core.errors import bad_request
from app.core.logging import logger
from app.database.session import pool, query, with_tx
from app.notifications import email_templates as tpl
from app.notifications.mailer import send_mail
from app.services.entitlements import SUBSCRIPTION_SQL, access_for, billing_settings, effective_plan_entitlements, plan_highlights
from app.services.payments_service import record_event
from app.services import trial_service as _trial
from app.services.pricing import quote
from app.utils.http import iso
from app.utils.money import exponent_of
from app.utils.pagination import page_rows


def _exp(c):
    e = exponent_of(c)
    return 2 if e is None else e


def _n(v):
    return None if v is None else int(v)


def subscription_dto(s, settings, now: Optional[datetime] = None):
    if not s:
        return None
    access = access_for(s, settings, now)
    return {
        "number": s["seq_no"], "id": s["id"],
        "plan": {"code": s["plan_code"], "name": s["plan_name"], "audience": s["audience"],
                 "highlights": plan_highlights(effective_plan_entitlements(s))},
        "status": access["status"], "storedStatus": s["status"], "accessMode": access["mode"],
        "billingModel": s["billing_model"], "billingInterval": s["billing_interval"],
        "country": s["country_code"], "currency": s["currency_code"],
        "exponent": _exp(s["currency_code"]) if s["currency_code"] else None,
        "amountMinor": _n(s["amount_minor"]), "taxMinor": _n(s["tax_minor"]), "totalMinor": _n(s["total_minor"]),
        "currentPeriodStart": s["current_period_start"], "currentPeriodEnd": s["current_period_end"],
        "graceEndsAt": access["graceEndsAt"], "cancelAtPeriodEnd": s["cancel_at_period_end"],
        "cancelledAt": s["cancelled_at"], "startedAt": s["started_at"],
        "trial": _trial.trial_block(s, access, now),
        "paidStartedAt": s.get("paid_started_at"), "paidEndsAt": s.get("paid_ends_at"), "trialConvertedAt": s.get("trial_converted_at"),
    }


def get_mine(user_id) -> dict:
    settings = billing_settings()
    rows = query(f"{SUBSCRIPTION_SQL} WHERE s.user_id = $1", [user_id]).rows
    dto = subscription_dto(rows[0] if rows else None, settings)
    notices = []
    if dto and rows[0]["billing_model"] == "trial":
        _live_trial_price(dto["trial"], rows[0])
        notices = _trial.my_notices(user_id)
    elif dto and rows[0].get("trial_converted_at"):
        notices = _trial.my_notices(user_id)  # the "your subscription is active" confirmation
    return {"subscription": dto, "graceDays": settings["graceDays"], "trialGraceDays": settings["trialGraceDays"], "notices": notices}


def _live_trial_price(trial, s) -> None:
    """The upgrade price the customer will actually be asked to pay today (country, billing period and tax from the current price list).
    Falls back to the price seen at sign-up when the plan no longer has one."""
    if not trial or trial.get("unavailable"):
        return
    try:
        q = quote(pool, planCode=s["plan_code"], interval=s["billing_interval"], country=s["country_code"])
        trial.update(amountMinor=q["amountMinor"], taxMinor=q["taxMinor"], totalMinor=q["totalMinor"], currency=q["currency"], taxInclusive=q["taxInclusive"],
                     taxLabel=q["market"]["tax_label"], taxNote=q["market"]["tax_note"], exponent=_exp(q["currency"]), priceIsCurrent=True)
    except Exception:  # noqa: BLE001
        trial.update(exponent=_exp(trial["currency"]) if trial.get("currency") else None, priceIsCurrent=False)


def history(user_id, page: int, page_size: int):
    rows, meta = page_rows(
        """SELECT x.*, COUNT(*) OVER() AS total FROM (
       SELECT e.id, e.type, e.from_status, e.to_status, e.period_start, e.period_end, e.created_at, p.name AS plan_name, t.total_minor, t.currency_code,
              row_number() OVER (ORDER BY e.created_at, e.id) AS display_no
         FROM subscription_events e LEFT JOIN subscription_plans p ON p.id = e.plan_id LEFT JOIN subscription_transactions t ON t.id = e.transaction_id
        WHERE e.user_id = $1 AND e.type NOT IN ('expiry_reminder')) x ORDER BY x.display_no DESC""",
        [user_id], page, page_size)
    items = [{"id": r["id"], "number": int(r["display_no"]), "type": r["type"], "fromStatus": r["from_status"], "toStatus": r["to_status"],
              "plan": r["plan_name"], "periodStart": r["period_start"], "periodEnd": r["period_end"], "amountMinor": _n(r["total_minor"]),
              "currency": r["currency_code"], "createdAt": r["created_at"]} for r in rows]
    return items, meta


def transaction_dto(t) -> dict:
    snap = t["plan_snapshot"] or {}
    return {
        "id": t["id"], "number": t.get("display_no") or t.get("seq_no"), "type": t["type"], "status": t["status"],
        "plan": snap.get("name"), "billingInterval": t["billing_interval"], "country": t["country_code"],
        "currency": t["currency_code"], "exponent": _exp(t["currency_code"]), "amountMinor": int(t["amount_minor"]),
        "taxMinor": int(t["tax_minor"]), "totalMinor": int(t["total_minor"]), "taxInclusive": t["tax_inclusive"],
        "refundedMinor": int(t["refunded_minor"]), "paymentMethod": t["payment_method"], "failureReason": t["failure_reason"],
        "periodStart": t["period_start"], "periodEnd": t["period_end"], "paidAt": t["paid_at"], "createdAt": t["created_at"],
    }


def my_payments(user_id, page: int, page_size: int):
    """The customer's own payments. Order ids and payment ids stay out of this view; admins see them."""
    rows, meta = page_rows(
        """SELECT x.*, COUNT(*) OVER() AS total FROM (SELECT t.*, row_number() OVER (ORDER BY t.created_at, t.id) AS display_no FROM subscription_transactions t
        WHERE t.user_id = $1 AND t.status <> 'cancelled') x ORDER BY x.display_no DESC""",
        [user_id], page, page_size)
    return [transaction_dto(r) for r in rows], meta


def cancel(user_id) -> None:
    """Stop renewing: access continues until the paid term ends. Nothing is refunded."""
    def run(db):
        rows = db.query(f"{SUBSCRIPTION_SQL} WHERE s.user_id = $1 FOR UPDATE OF s", [user_id]).rows
        if not rows:
            raise bad_request("You do not have a subscription")
        s = rows[0]
        if s["billing_model"] == "complimentary":
            raise bad_request("This subscription was granted by the platform team and is not billed, so there is nothing to cancel.")
        settings = billing_settings(db)
        if access_for(s, settings)["mode"] == "restricted":
            raise bad_request("This subscription has already ended.")
        if s["cancel_at_period_end"]:
            return None
        db.query("UPDATE subscriptions SET cancel_at_period_end = true, cancelled_at = now(), status = 'cancelled' WHERE id = $1", [s["id"]])
        record_event(db, subscriptionId=s["id"], userId=user_id, type="cancelled", from_=s["status"], to="cancelled", planId=s["plan_id"],
                     periodEnd=s["current_period_end"], dedupeKey=f"cancel:{s['id']}:{iso(s['current_period_end'])}")
        return s

    sent = with_tx(run)
    if sent:
        u = query("SELECT email, full_name FROM users WHERE id = $1", [user_id]).rows[0]
        try:
            send_mail(to=u["email"], **tpl.subscription_cancelled(u["full_name"], plan=sent["plan_name"], periodEnd=sent["current_period_end"]))
        except Exception as e:  # noqa: BLE001
            logger.warning("cancel email failed: %s", e)


def resume(user_id) -> None:
    """Undo a cancellation while the paid term is still running."""
    def run(db):
        rows = db.query(f"{SUBSCRIPTION_SQL} WHERE s.user_id = $1 FOR UPDATE OF s", [user_id]).rows
        s = rows[0] if rows else None
        if not s or not s["cancel_at_period_end"]:
            raise bad_request("There is no cancellation to undo")
        if s["current_period_end"] < datetime.now(timezone.utc):
            raise bad_request("This subscription has ended. Renew it instead.")
        db.query("UPDATE subscriptions SET cancel_at_period_end = false, cancelled_at = NULL, status = 'active' WHERE id = $1", [s["id"]])
        record_event(db, subscriptionId=s["id"], userId=user_id, type="resumed", from_="cancelled", to="active", planId=s["plan_id"], periodEnd=s["current_period_end"])
    with_tx(run)


# ------------------------------------------------------------------ lifecycle (run by the worker; every step is repeatable)
def _once(user_id, sub, type_, dedupe_key, send, extra=None) -> bool:
    """Inserts the dedupe row first and mails only if this run created it, so repeated runs never email twice."""
    row = with_tx(lambda db: record_event(db, subscriptionId=sub["id"], userId=user_id, type=type_, planId=sub["plan_id"],
                                          periodEnd=sub["current_period_end"], dedupeKey=dedupe_key, metadata=extra or {}))
    if not row:
        return False
    try:
        send()
    except Exception as e:  # noqa: BLE001
        query("DELETE FROM subscription_events WHERE id = $1", [row["id"]])  # try again on the next run
        logger.warning("subscription email failed (%s): %s", type_, e)
        return False
    return True


def run_lifecycle(now: Optional[datetime] = None) -> dict:
    now = now or datetime.now(timezone.utc)
    settings = billing_settings()
    out = {"registrationsExpired": 0, "pastDue": 0, "expired": 0, "reminders": 0}

    # 1. unpaid registrations past their time: keep the row for the record, discard the password hash
    exp = query(
        """UPDATE pending_registrations r SET status = 'expired', password_hash = NULL
      WHERE r.status IN ('pending_payment','payment_failed') AND r.expires_at < $1
        AND NOT EXISTS (SELECT 1 FROM subscription_transactions t WHERE t.registration_id = r.id AND t.status IN ('authorized','paid'))
      RETURNING r.id""", [now])
    out["registrationsExpired"] = exp.rowcount
    if exp.rowcount:
        query("UPDATE subscription_transactions SET status = 'cancelled' WHERE registration_id = ANY($1::uuid[]) AND status IN ('created','pending','failed')",
              [[r["id"] for r in exp.rows]])

    # 2. subscriptions whose paid term has ended
    subs = query(f"{SUBSCRIPTION_SQL} JOIN users u ON u.id = s.user_id WHERE s.current_period_end IS NOT NULL AND s.current_period_end < $1 AND s.status IN ('active','past_due','cancelled') AND s.billing_model = 'fixed_term'", [now]).rows
    for s in subs:
        access = access_for(s, settings, now)
        user = query("SELECT email, full_name FROM users WHERE id = $1", [s["user_id"]]).rows[0]
        if access["status"] == "past_due" and s["status"] == "active":
            query("UPDATE subscriptions SET status = 'past_due' WHERE id = $1", [s["id"]])
            with_tx(lambda db, s=s: record_event(db, subscriptionId=s["id"], userId=s["user_id"], type="past_due", from_="active", to="past_due",
                                                 planId=s["plan_id"], periodEnd=s["current_period_end"], dedupeKey=f"pastdue:{s['id']}:{iso(s['current_period_end'])}"))
            out["pastDue"] += 1
        elif access["mode"] == "restricted":
            if s["status"] != "expired":
                query("UPDATE subscriptions SET status = 'expired' WHERE id = $1 AND status <> 'expired'", [s["id"]])
                with_tx(lambda db, s=s: record_event(db, subscriptionId=s["id"], userId=s["user_id"], type="expired", from_=s["status"], to="expired",
                                                     planId=s["plan_id"], periodEnd=s["current_period_end"], dedupeKey=f"expired:{s['id']}:{iso(s['current_period_end'])}"))
                _once(s["user_id"], s, "expired_notice", f"expired-mail:{s['id']}:{iso(s['current_period_end'])}",
                      lambda s=s, user=user: send_mail(to=user["email"], **tpl.subscription_expired(user["full_name"], plan=s["plan_name"])))
                out["expired"] += 1

    # 3. reminders before the term ends: one per configured threshold, each inside its own window
    days = sorted(settings["expiryReminderDays"], reverse=True)
    soon = query(
        f"{SUBSCRIPTION_SQL} WHERE s.status = 'active' AND s.billing_model = 'fixed_term' AND NOT s.cancel_at_period_end AND s.current_period_end > $1 AND s.current_period_end <= $1::timestamptz + make_interval(days => $2)",
        [now, days[0] if days else 0]).rows
    for s in soon:
        left = (s["current_period_end"] - now).total_seconds() / 86400
        idx = next((i for i, d in enumerate(days) if left <= d and left > (days[i + 1] if i + 1 < len(days) else 0)), -1)
        if idx < 0:
            continue
        d = days[idx]
        user = query("SELECT email, full_name FROM users WHERE id = $1", [s["user_id"]]).rows[0]
        sent = _once(s["user_id"], s, "expiry_reminder", f"expiring:{s['id']}:{iso(s['current_period_end'])}:{d}",
                     lambda s=s, user=user, d=d: send_mail(to=user["email"], **tpl.subscription_expiring(user["full_name"], plan=s["plan_name"], periodEnd=s["current_period_end"], days=d)),
                     {"days": d})
        if sent:
            out["reminders"] += 1
    out.update(_trial.run_jobs(now))
    return out
