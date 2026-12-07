"""Free trials without payment details.

A trial is a `subscriptions` row with billing_model = 'trial'. Registration creates the account and a 'pending' trial; the trial
starts (status 'trialing', dates and reminders are set) only when the customer verifies their email. Paying converts the same
row into a fixed-term subscription (see payments_service._apply_subscription). Nothing here talks to Razorpay and nothing is
ever charged automatically.
"""
from __future__ import annotations

import math
from datetime import datetime, timedelta, timezone
from typing import Optional

from app.core.errors import AppError, bad_request, not_found
from app.core.logging import logger
from app.core.security import hash_password
from app.database.session import pool, query, with_tx
from app.notifications import email_templates as tpl
from app.notifications.mailer import send_mail
from app.services.audit import audit
from app.services.auth_service import create_account, send_verification_for
from app.services.entitlements import (SUBSCRIPTION_SQL, access_for, billing_settings, effective_plan_entitlements,
                                       normalize_features, normalize_limits)
from app.services.payments_service import record_event
from app.services.pricing import public_quote, quote, trial_offer
from app.services.registration import expected_of
from app.utils.http import iso

_SUB_USER_SQL = """SELECT s.*, p.code AS plan_code, p.name AS plan_name, p.audience, p.limits, p.features, u.email, u.full_name, u.status AS user_status, u.email_verified_at
  FROM subscriptions s JOIN subscription_plans p ON p.id = s.plan_id JOIN users u ON u.id = s.user_id"""

MAX_ATTEMPTS = 5
BASE_BACKOFF_SECONDS = 60
STALE_LOCK_MINUTES = 5
WARNING_DAYS = 3

# The allowed moves of a trial's stored status. The database enforces the same table (trigger guard_trial_transition).
# Paying is not a status move: the row stops being a trial and becomes 'active' (see payments_service).
TRANSITIONS = {
    "pending": {"trialing", "cancelled"},
    "trialing": {"grace_period", "expired", "suspended", "cancelled"},
    "grace_period": {"trialing", "expired", "suspended", "cancelled"},
    "expired": {"trialing", "grace_period", "suspended", "cancelled"},
    "suspended": {"trialing", "grace_period", "expired", "cancelled"},
    "cancelled": set(),
}


def _now() -> datetime:
    return datetime.now(timezone.utc)


def assert_transition(from_status: str, to_status: str) -> None:
    if to_status not in TRANSITIONS.get(from_status, set()):
        raise AppError(409, "INVALID_STATUS_TRANSITION", f"A trial cannot change from {from_status} to {to_status}.")


def remaining_days(end: Optional[datetime], now: Optional[datetime] = None) -> int:
    """Whole days left, rounded up (a trial with 2 hours left has 1 day left); never negative."""
    if not end:
        return 0
    return max(0, math.ceil(((end - (now or _now())).total_seconds()) / 86400))


# ------------------------------------------------------------------ registration (Start Free Trial)
def _trial_used(db, normalized: str) -> bool:
    """One trial per customer: refused when this mailbox (ignoring +tags and Gmail dots) has had a trial, or already belongs to an account that holds a subscription."""
    if db.query("SELECT 1 FROM trial_history WHERE normalized_email = $1", [normalized]).rowcount:
        return True
    return bool(db.query("SELECT 1 FROM users u JOIN subscriptions s ON s.user_id = u.id WHERE normalize_email(u.email::text) = $1 LIMIT 1", [normalized]).rowcount)


def register_trial(b: dict, ip) -> dict:
    """Creates the account and a pending trial. No payment, no Razorpay order, no session: the trial starts at email verification."""
    password_hash = hash_password(b["password"])

    def run(db):
        # the plan, market and price are read from the database; the browser only chooses plan, period and country
        q = quote(db, planCode=b["planCode"], interval=b["interval"], country=b["countryCode"], expected=expected_of(b))
        plan, market = q["plan"], q["market"]
        offer = trial_offer(plan, market["country_code"])
        if not offer:
            raise AppError(422, "TRIAL_NOT_AVAILABLE", f"The {plan['name']} plan does not offer a free trial in {market['name']}. You can subscribe to it instead.")
        if db.query("SELECT 1 FROM users WHERE email = $1", [b["email"]]).rowcount:
            raise AppError(409, "EMAIL_EXISTS", "An account with this email already exists. Sign in instead, or use Subscription in your account.")
        normalized = db.query("SELECT normalize_email($1) AS n", [b["email"]]).rows[0]["n"]
        if _trial_used(db, normalized):
            raise AppError(409, "TRIAL_ALREADY_USED", "A free trial has already been used with this email address. Subscribe to a plan to continue.",
                           {"planCode": plan["code"]})
        # an unpaid pay-first registration for the same mailbox is replaced; one that is being paid is left alone
        for reg in db.query("SELECT id FROM pending_registrations WHERE email = $1 AND status IN ('pending_payment','payment_failed') FOR UPDATE", [b["email"]]).rows:
            if db.query("SELECT 1 FROM subscription_transactions WHERE registration_id = $1 AND status IN ('authorized','paid')", [reg["id"]]).rowcount:
                raise AppError(409, "PAYMENT_IN_PROGRESS", "A payment for this email is being confirmed. Please wait a minute, then sign in.")
            db.query("UPDATE subscription_transactions SET status = 'cancelled' WHERE registration_id = $1 AND status IN ('created','pending','failed')", [reg["id"]])
            db.query("UPDATE pending_registrations SET status = 'cancelled', password_hash = NULL WHERE id = $1", [reg["id"]])
        user = create_account(db, email=b["email"], password_hash=password_hash, full_name=b["fullName"], phone=b["phone"],
                              timezone=b["timezone"], currency=q["currency"], email_verified=False, ip=ip)
        entitlements = {"limits": normalize_limits(plan["limits"]), "features": normalize_features(plan["features"]),
                        "plan": {"code": plan["code"], "name": plan["name"]}}
        sub = db.query(
            """INSERT INTO subscriptions(user_id, plan_id, trial_plan_id, status, billing_model, billing_interval, country_code, currency_code, amount_minor, tax_minor, total_minor,
                  price_id, trial_days_snapshot, trial_entitlements)
           VALUES ($1,$2,$2,'pending','trial',$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id""",
            [user["id"], plan["id"], q["interval"], market["country_code"], q["currency"], q["amountMinor"], q["taxMinor"], q["totalMinor"],
             q["price"]["id"], offer["days"], entitlements]).rows[0]
        audit(db, actor_id=user["id"], action="trial.registered", entity_type="subscription", entity_id=sub["id"], ip=ip,
              metadata={"plan": plan["code"], "country": market["country_code"], "trialDays": offer["days"]})
        return user, q, offer

    user, q, offer = with_tx(run)
    send_verification_for(user["id"])  # the trial starts when this link is used
    return {"registered": True, "email": user["email"], "trialDays": offer["days"], "verificationRequired": True, "quote": public_quote(q)}


def activate_on_verification(db, user_id) -> Optional[dict]:
    """Called inside the email-verification transaction. Starts the trial of a customer who just proved their mailbox.
    Repeating it changes nothing (only a 'pending' trial starts)."""
    rows = db.query(
        """SELECT s.*, u.email, u.full_name FROM subscriptions s JOIN users u ON u.id = s.user_id
        WHERE s.user_id = $1 AND s.billing_model = 'trial' AND s.status = 'pending' FOR UPDATE OF s""", [user_id]).rows
    if not rows:
        return None
    s = rows[0]
    now = _now()
    normalized = db.query("SELECT normalize_email($1) AS n", [s["email"]]).rows[0]["n"]
    ends = now + timedelta(days=int(s["trial_days_snapshot"]))
    claimed = db.query(
        """INSERT INTO trial_history(normalized_email, user_id, subscription_id, plan_id, country_code, trial_days, started_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (normalized_email) DO NOTHING RETURNING id""",
        [normalized, user_id, s["id"], s["plan_id"], s["country_code"], s["trial_days_snapshot"], now]).rows
    if not claimed:
        assert_transition("pending", "cancelled")
        db.query("UPDATE subscriptions SET status = 'cancelled', hold_reason = 'A free trial was already used with this email address.' WHERE id = $1", [s["id"]])
        record_event(db, subscriptionId=s["id"], userId=user_id, type="trial_denied", from_="pending", to="cancelled", planId=s["plan_id"], dedupeKey=f"trial-denied:{s['id']}")
        audit(db, actor_id=user_id, action="trial.denied_duplicate", entity_type="subscription", entity_id=s["id"])
        return {"denied": True}
    assert_transition("pending", "trialing")
    row = db.query(
        """UPDATE subscriptions SET status = 'trialing', trial_started_at = $2, trial_ends_at = $3, current_period_start = $2, current_period_end = $3, started_at = $2
         WHERE id = $1 RETURNING *""", [s["id"], now, ends]).rows[0]
    record_event(db, subscriptionId=s["id"], userId=user_id, type="trial_started", from_="pending", to="trialing", planId=s["plan_id"], periodStart=now, periodEnd=ends,
                 metadata={"days": int(s["trial_days_snapshot"])}, dedupeKey=f"trial-start:{s['id']}")
    audit(db, actor_id=user_id, action="trial.started", entity_type="subscription", entity_id=s["id"], metadata={"endsAt": iso(ends), "days": int(s["trial_days_snapshot"])})
    ensure_notifications(db, {**row, "email": s["email"], "full_name": s["full_name"]}, now=now)
    return {"started": True, "endsAt": ends}


# ------------------------------------------------------------------ reminders: scheduled rows with history
def _content(kind: str, days: int, plan: str, ends: datetime) -> tuple[str, str]:
    day = tpl._day(ends)
    if kind == "before_expiry":
        return (f"Your {plan} free trial ends in {days} day{'' if days == 1 else 's'}",
                f"Your free trial ends on {day}. Upgrade to a paid plan before then to keep using {plan} without interruption.")
    if kind == "on_expiry":
        return ("Your free trial ends today", f"Your {plan} free trial ends today ({day}). Upgrade now to keep adding and changing renewals.")
    if kind == "after_expiry":
        return ("Your free trial has ended", f"Your {plan} free trial ended on {day}. Your data is safe. Upgrade whenever you are ready to continue.")
    return ("Your subscription is active", f"Thank you. Your {plan} subscription is active and your trial reminders have stopped.")


def _plan_rows(s: dict, settings: dict, now: datetime) -> list[tuple[str, int, datetime]]:
    """Reminders worth sending: not before the trial started (a 3-day trial gets no 7-day reminder) and not in the past."""
    end, start = s["trial_ends_at"], s["trial_started_at"]
    wanted = [("before_expiry", d, end - timedelta(days=d)) for d in sorted({int(x) for x in settings["trialReminderDays"]}, reverse=True) if d > 0]
    wanted.append(("on_expiry", 0, end))
    wanted += [("after_expiry", d, end + timedelta(days=d)) for d in sorted({int(x) for x in settings["trialPostExpiryDays"]}) if d > 0]
    return [(k, d, at) for k, d, at in wanted if at > start and at > now]


def ensure_notifications(db, s: dict, now: Optional[datetime] = None, settings: Optional[dict] = None) -> int:
    """Plans the reminder rows for the trial's current end date. Safe to repeat: the unique key makes every row exist once."""
    now = now or _now()
    settings = settings or billing_settings(db)
    if s["billing_model"] != "trial" or not s.get("trial_ends_at") or s["status"] not in ("trialing", "grace_period", "expired"):
        return 0
    plan = db.query("SELECT name FROM subscription_plans WHERE id = $1", [s["plan_id"]]).rows[0]["name"]
    channels = ["email", "in_app"] + (["push"] if effective_plan_entitlements(s)["features"].get("pushAlerts") else [])
    made = 0
    for kind, offset, at in _plan_rows(s, settings, now):
        title, body = _content(kind, offset, plan, s["trial_ends_at"])
        for channel in channels:
            made += db.query(
                """INSERT INTO trial_notifications(subscription_id, user_id, kind, days_offset, channel, recipient, title, body, trial_end, scheduled_for)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING""",
                [s["id"], s["user_id"], kind, offset, channel, s["email"], title, body, s["trial_ends_at"], at]).rowcount
    return made


def cancel_notifications(db, subscription_id, reason: str, keep_converted: bool = True) -> int:
    return db.query(
        """UPDATE trial_notifications SET status = 'cancelled', last_error = $2, locked_at = NULL
        WHERE subscription_id = $1 AND status IN ('pending','processing','failed') AND ($3 = false OR kind <> 'converted')""",
        [subscription_id, reason, keep_converted]).rowcount


def on_converted(db, before: dict, after: dict, now: datetime) -> None:
    """Payment verified: every remaining reminder is stopped and the customer gets a confirmation in the app."""
    cancel_notifications(db, before["id"], "Converted to a paid subscription")
    plan = db.query("SELECT name FROM subscription_plans WHERE id = $1", [after["plan_id"]]).rows[0]["name"]
    title, body = _content("converted", 0, plan, now)
    email = db.query("SELECT email FROM users WHERE id = $1", [after["user_id"]]).rows[0]["email"]
    db.query(
        """INSERT INTO trial_notifications(subscription_id, user_id, kind, days_offset, channel, recipient, title, body, trial_end, scheduled_for, status, sent_at, attempts)
       VALUES ($1,$2,'converted',0,'in_app',$3,$4,$5,$6,$7,'sent',$7,1) ON CONFLICT DO NOTHING""",
        [after["id"], after["user_id"], email, title, body, before["trial_ends_at"], now])


def _email_for(n: dict, s: dict) -> dict:
    plan = s["plan_name"]
    if n["kind"] == "before_expiry":
        return tpl.trial_reminder(s["full_name"], plan=plan, days=int(n["days_offset"]), endsAt=n["trial_end"])
    if n["kind"] == "on_expiry":
        return tpl.trial_reminder(s["full_name"], plan=plan, days=0, endsAt=n["trial_end"])
    return tpl.trial_ended(s["full_name"], plan=plan, endedAt=n["trial_end"])


def dispatch_notifications(now: Optional[datetime] = None, limit: int = 25) -> dict:
    """Delivers due reminders. A row is claimed before it is sent (so two workers never send twice), re-checked against the
    subscription as it is now, and retried with a growing delay when delivery fails."""
    now = now or _now()
    out = {"sent": 0, "failed": 0, "skipped": 0, "cancelled": 0, "retry": 0, "claimed": 0}
    query("UPDATE trial_notifications SET status = 'pending', locked_at = NULL WHERE status = 'processing' AND locked_at < now() - make_interval(mins => $1)", [STALE_LOCK_MINUTES])
    claimed = query(
        """UPDATE trial_notifications SET status = 'processing', locked_at = now(), attempts = attempts + 1
         WHERE id IN (SELECT id FROM trial_notifications WHERE status = 'pending' AND scheduled_for <= $2 AND next_attempt_at <= $2
                       ORDER BY scheduled_for LIMIT $1 FOR UPDATE SKIP LOCKED) RETURNING *""", [limit, now]).rows
    out["claimed"] = len(claimed)
    for n in claimed:
        rows = query(f"{_SUB_USER_SQL} WHERE s.id = $1", [n["subscription_id"]]).rows
        s = rows[0] if rows else None
        reason, final = _skip_reason(n, s, now)
        if reason:
            query("UPDATE trial_notifications SET status = $2, last_error = $3, locked_at = NULL WHERE id = $1", [n["id"], final, reason])
            out[final] += 1
            continue
        try:
            if n["channel"] == "email":
                send_mail(to=s["email"], **_email_for(n, s))
            elif n["channel"] == "push":
                has_device = query("SELECT 1 FROM devices WHERE user_id = $1 AND is_active AND platform = 'web' LIMIT 1", [n["user_id"]]).rowcount
                if not has_device:
                    query("UPDATE trial_notifications SET status = 'skipped', last_error = 'no browser registered for alerts', locked_at = NULL WHERE id = $1", [n["id"]])
                    out["skipped"] += 1
                    continue
            query("UPDATE trial_notifications SET status = 'sent', sent_at = now(), locked_at = NULL, last_error = NULL WHERE id = $1", [n["id"]])
            out["sent"] += 1
        except Exception as e:  # noqa: BLE001
            if int(n["attempts"]) >= MAX_ATTEMPTS:
                query("UPDATE trial_notifications SET status = 'failed', last_error = $2, locked_at = NULL WHERE id = $1", [n["id"], str(e)[:500]])
                out["failed"] += 1
            else:
                delay = BASE_BACKOFF_SECONDS * (2 ** (int(n["attempts"]) - 1))
                query("UPDATE trial_notifications SET status = 'pending', last_error = $2, locked_at = NULL, next_attempt_at = $3 WHERE id = $1",
                      [n["id"], str(e)[:500], now + timedelta(seconds=delay)])
                out["retry"] += 1
            logger.warning("trial reminder %s failed: %s", n["id"], e)
    return out


def _skip_reason(n: dict, s: Optional[dict], now: datetime):
    if not s:
        return "subscription missing", "cancelled"
    if n["kind"] == "converted":
        return (None, None) if s["user_status"] == "active" else ("user inactive", "skipped")
    if s["billing_model"] != "trial":
        return "converted to a paid subscription", "cancelled"
    if s["user_status"] != "active":
        return "user inactive", "skipped"
    if s["admin_hold"]:
        return "trial on hold", "cancelled"
    if s["trial_ends_at"] != n["trial_end"]:
        return "the trial end date changed", "cancelled"
    if n["kind"] == "before_expiry" and now > n["trial_end"]:
        return "the trial already ended", "skipped"
    if n["channel"] == "email" and not s["email_verified_at"]:
        return "email not verified", "skipped"
    if n["channel"] == "push" and not effective_plan_entitlements(s)["features"].get("pushAlerts"):
        return "plan does not include browser alerts", "skipped"
    return None, None


# ------------------------------------------------------------------ expiry (run by the worker; every step is repeatable)
def run_expiry(now: Optional[datetime] = None) -> dict:
    now = now or _now()
    settings = billing_settings()
    out = {"trialsGrace": 0, "trialsExpired": 0}
    due = query("SELECT id FROM subscriptions WHERE billing_model = 'trial' AND status IN ('trialing','grace_period') AND trial_ends_at < $1", [now]).rows
    for r in due:
        def run(db, id_=r["id"]):
            rows = db.query(f"{SUBSCRIPTION_SQL} WHERE s.id = $1 FOR UPDATE OF s", [id_]).rows
            s = rows[0] if rows else None
            if not s or s["billing_model"] != "trial" or s["status"] not in ("trialing", "grace_period"):
                return None  # paid meanwhile, or another run already moved it
            a = access_for(s, settings, now)
            if a["mode"] == "grace":
                if s["status"] == "grace_period":
                    return None
                to = "grace_period"
            elif a["mode"] == "restricted":
                to = "suspended" if settings["trialAfterGrace"] == "suspended" else "expired"
            else:
                return None
            assert_transition(s["status"], to)
            db.query("UPDATE subscriptions SET status = $2 WHERE id = $1 AND status = $3", [s["id"], to, s["status"]])
            record_event(db, subscriptionId=s["id"], userId=s["user_id"], type="trial_grace" if to == "grace_period" else "trial_expired", from_=s["status"], to=to,
                         planId=s["plan_id"], periodEnd=s["trial_ends_at"], dedupeKey=f"trial-{to}:{s['id']}:{iso(s['trial_ends_at'])}")
            return to
        moved = with_tx(run)
        if moved == "grace_period":
            out["trialsGrace"] += 1
        elif moved:
            out["trialsExpired"] += 1
    return out


def plan_missing_notifications(now: Optional[datetime] = None) -> int:
    """Gives every running trial its reminders (covers a settings change or a trial started before the worker was running)."""
    now = now or _now()
    made = 0
    rows = query(
        """SELECT s.*, u.email, u.full_name FROM subscriptions s JOIN users u ON u.id = s.user_id
        WHERE s.billing_model = 'trial' AND s.status IN ('trialing','grace_period','expired') AND NOT s.admin_hold AND u.status = 'active'
          AND s.trial_ends_at > $1::timestamptz - interval '30 days'""", [now]).rows
    for s in rows:
        made += with_tx(lambda db, s=s: ensure_notifications(db, s, now))
    return made


def run_jobs(now: Optional[datetime] = None) -> dict:
    now = now or _now()
    out = run_expiry(now)
    out["trialRemindersPlanned"] = plan_missing_notifications(now)
    d = dispatch_notifications(now)
    out["trialRemindersSent"] = d["sent"]
    return out


# ------------------------------------------------------------------ what the customer sees
def trial_block(s: dict, access: dict, now: Optional[datetime] = None) -> Optional[dict]:
    """Trial information for the customer. Only a subscription that is (or was refused as) a trial has one; paid subscribers get None."""
    if s.get("billing_model") != "trial":
        return None
    now = now or _now()
    if not s.get("trial_started_at"):
        return {"unavailable": True, "status": s["status"], "message": s.get("hold_reason") if not s.get("admin_hold") else None}
    left = remaining_days(s["trial_ends_at"], now)
    live = access["mode"] in ("full", "grace")
    return {
        "unavailable": False, "status": access["status"], "planCode": s.get("plan_code"), "planName": s.get("plan_name"),
        "daysTotal": int(s["trial_days_snapshot"]) + int(s["trial_extended_days"] or 0), "daysExtended": int(s["trial_extended_days"] or 0),
        "startedAt": s["trial_started_at"], "endsAt": s["trial_ends_at"], "remainingDays": left if access["mode"] == "full" else 0,
        "warning": access["mode"] == "full" and left <= WARNING_DAYS, "ended": not live or access["mode"] == "grace",
        "graceEndsAt": access["graceEndsAt"], "onHold": bool(s["admin_hold"]), "canUpgrade": not s["admin_hold"],
        "billingInterval": s["billing_interval"], "country": s["country_code"], "currency": s["currency_code"],
        "amountMinor": None if s["amount_minor"] is None else int(s["amount_minor"]), "taxMinor": None if s["tax_minor"] is None else int(s["tax_minor"]),
        "totalMinor": None if s["total_minor"] is None else int(s["total_minor"]),
    }


def my_notices(user_id, limit: int = 5) -> list:
    rows = query(
        """SELECT id, kind, title, body, sent_at FROM trial_notifications WHERE user_id = $1 AND channel = 'in_app' AND status = 'sent' AND read_at IS NULL
        ORDER BY sent_at DESC LIMIT $2""", [user_id, limit]).rows
    return [{"id": r["id"], "kind": r["kind"], "title": r["title"], "body": r["body"], "sentAt": r["sent_at"]} for r in rows]


def mark_notices_read(user_id) -> None:
    query("UPDATE trial_notifications SET read_at = now() WHERE user_id = $1 AND channel = 'in_app' AND read_at IS NULL", [user_id])


# ------------------------------------------------------------------ operators
def _locked_trial(db, sub_id):
    rows = db.query(f"{_SUB_USER_SQL} WHERE s.id = $1 FOR UPDATE OF s", [sub_id]).rows
    if not rows:
        raise not_found("Subscription not found")
    s = rows[0]
    if s["billing_model"] != "trial":
        raise bad_request("This subscription is not a free trial.")
    return s


def _with_user(db, s: dict) -> dict:
    u = db.query("SELECT email, full_name FROM users WHERE id = $1", [s["user_id"]]).rows[0]
    return {**s, "email": u["email"], "full_name": u["full_name"]}


def extend_trial(operator_id, sub_id, days: int, reason: str, ip) -> dict:
    """Adds days to a trial (an ended trial restarts from today). Always recorded with the operator and the reason."""
    def run(db):
        s = _locked_trial(db, sub_id)
        if s["status"] == "pending" or not s["trial_ends_at"]:
            raise AppError(409, "TRIAL_NOT_STARTED", "This trial has not started yet (the customer has not verified their email).")
        if s["status"] == "cancelled" or (s["status"] == "suspended" and s["admin_hold"]):
            raise AppError(409, "TRIAL_ON_HOLD", "This trial was suspended or cancelled by an operator. Resume it first.")
        now = _now()
        prev = s["trial_ends_at"]
        new_end = (prev if prev > now else now) + timedelta(days=days)
        if s["status"] != "trialing":
            assert_transition(s["status"], "trialing")
        db.query("UPDATE subscriptions SET status = 'trialing', trial_ends_at = $2, current_period_end = $2, trial_extended_days = trial_extended_days + $3 WHERE id = $1",
                 [s["id"], new_end, days])
        db.query("INSERT INTO trial_extensions(subscription_id, operator_id, days, reason, previous_end, new_end) VALUES ($1,$2,$3,$4,$5,$6)",
                 [s["id"], operator_id, days, reason, prev, new_end])
        cancel_notifications(db, s["id"], "The trial end date changed")
        fresh = _with_user(db, db.query("SELECT * FROM subscriptions WHERE id = $1", [s["id"]]).rows[0])
        ensure_notifications(db, fresh, now=now)
        record_event(db, subscriptionId=s["id"], userId=s["user_id"], type="trial_extended", from_=s["status"], to="trialing", planId=s["plan_id"], periodEnd=new_end,
                     metadata={"days": days, "reason": reason, "previousEnd": iso(prev)})
        audit(db, actor_operator_id=operator_id, action="platform.trial_extended", entity_type="subscription", entity_id=s["id"], ip=ip,
              metadata={"days": days, "reason": reason, "previousEnd": iso(prev), "newEnd": iso(new_end)})
        return {"endsAt": new_end, "status": "trialing"}
    return with_tx(run)


def hold_trial(operator_id, sub_id, action: str, reason: str, ip) -> dict:
    """suspend | cancel | resume | allow_upgrade. A hold stops access and reminders, and payment cannot lift it. Resume lifts a
    suspension; allow_upgrade lets a cancelled customer pay for a plan again (the free trial itself does not restart)."""
    def run(db):
        s = _locked_trial(db, sub_id)
        now = _now()
        if action == "allow_upgrade":
            if s["status"] != "cancelled" or not s["admin_hold"]:
                raise AppError(409, "NOT_ON_HOLD", "Only a trial cancelled by an operator can be opened for upgrade.")
            to = "cancelled"   # no access returns until a payment is verified
            db.query("UPDATE subscriptions SET admin_hold = false, hold_reason = NULL WHERE id = $1", [s["id"]])
        elif action == "resume":
            if s["status"] != "suspended" or not s["admin_hold"]:
                raise AppError(409, "NOT_ON_HOLD", "Only a trial suspended by an operator can be resumed.")
            end = s["trial_ends_at"]
            settings = billing_settings(db)
            if end and now <= end:
                to = "trialing"
            elif end and int(settings["trialGraceDays"]) > 0 and now <= end + timedelta(days=int(settings["trialGraceDays"])):
                to = "grace_period"
            else:
                to = "expired"
            assert_transition("suspended", to)
            db.query("UPDATE subscriptions SET status = $2, admin_hold = false, hold_reason = NULL WHERE id = $1", [s["id"], to])
            ensure_notifications(db, _with_user(db, db.query("SELECT * FROM subscriptions WHERE id = $1", [s["id"]]).rows[0]), now=now)
        else:
            to = "suspended" if action == "suspend" else "cancelled"
            assert_transition(s["status"], to)
            db.query("UPDATE subscriptions SET status = $2, admin_hold = true, hold_reason = $3 WHERE id = $1", [s["id"], to, reason])
            cancel_notifications(db, s["id"], f"Trial {to} by an operator", keep_converted=False)
        record_event(db, subscriptionId=s["id"], userId=s["user_id"], type=f"trial_{action}", from_=s["status"], to=to, planId=s["plan_id"], metadata={"reason": reason})
        audit(db, actor_operator_id=operator_id, action=f"platform.trial_{action}", entity_type="subscription", entity_id=s["id"], ip=ip,
              metadata={"reason": reason, "from": s["status"], "to": to})
        return {"status": to}
    return with_tx(run)


def retry_failed_notifications(operator_id, sub_id, ip) -> int:
    def run(db):
        s = _locked_trial(db, sub_id)
        n = db.query("UPDATE trial_notifications SET status = 'pending', attempts = 0, next_attempt_at = now(), last_error = NULL WHERE subscription_id = $1 AND status = 'failed' RETURNING id", [s["id"]]).rowcount
        audit(db, actor_operator_id=operator_id, action="platform.trial_notifications_retried", entity_type="subscription", entity_id=s["id"], ip=ip, metadata={"count": n})
        return n
    return with_tx(run)


def admin_summary(now: Optional[datetime] = None) -> dict:
    now = now or _now()
    r = query(
        """SELECT count(*) FILTER (WHERE trial_started_at IS NOT NULL) AS total,
              count(*) FILTER (WHERE billing_model = 'trial' AND status = 'trialing' AND trial_ends_at >= $1) AS active,
              count(*) FILTER (WHERE billing_model = 'trial' AND status = 'trialing' AND trial_ends_at >= $1 AND trial_ends_at <= $1::timestamptz + make_interval(days => $2)) AS expiring,
              count(*) FILTER (WHERE trial_converted_at IS NOT NULL) AS converted,
              count(*) FILTER (WHERE billing_model = 'trial' AND trial_started_at IS NOT NULL AND (status IN ('expired','suspended','cancelled') OR (status IN ('trialing','grace_period') AND trial_ends_at < $1))) AS expired,
              count(*) FILTER (WHERE billing_model = 'trial' AND status = 'grace_period') AS grace
         FROM subscriptions""", [now, WARNING_DAYS]).rows[0]
    converted, ended = int(r["converted"]), int(r["expired"])
    return {"total": int(r["total"]), "active": int(r["active"]), "expiringSoon": int(r["expiring"]), "converted": converted, "expired": ended,
            "grace": int(r["grace"]), "expiringWithinDays": WARNING_DAYS,
            # of the trials that reached an outcome, the share that paid
            "conversionRatePercent": round(converted * 100 / (converted + ended), 1) if converted + ended else None}


def admin_detail(db, s: dict) -> Optional[dict]:
    if s.get("trial_days_snapshot") is None:
        return None
    ext = db.query("SELECT e.*, o.email AS operator_email FROM trial_extensions e JOIN operators o ON o.id = e.operator_id WHERE e.subscription_id = $1 ORDER BY e.created_at DESC", [s["id"]]).rows
    notes = db.query("SELECT * FROM trial_notifications WHERE subscription_id = $1 ORDER BY scheduled_for DESC, channel LIMIT 200", [s["id"]]).rows
    a = access_for(s, billing_settings(db))
    return {
        "isTrial": s["billing_model"] == "trial", "status": a["status"] if s["billing_model"] == "trial" else s["status"], "storedStatus": s["status"],
        "daysSnapshot": int(s["trial_days_snapshot"]), "daysExtended": int(s["trial_extended_days"] or 0), "startedAt": s["trial_started_at"], "endsAt": s["trial_ends_at"],
        "remainingDays": remaining_days(s["trial_ends_at"]) if s["billing_model"] == "trial" and a["mode"] == "full" else 0,
        "convertedAt": s["trial_converted_at"], "paidStartedAt": s["paid_started_at"], "paidEndsAt": s["paid_ends_at"],
        "onHold": bool(s["admin_hold"]), "holdReason": s["hold_reason"], "entitlements": s["trial_entitlements"],
        "extensions": [{"id": e["id"], "days": e["days"], "reason": e["reason"], "operator": e["operator_email"], "previousEnd": e["previous_end"], "newEnd": e["new_end"], "createdAt": e["created_at"]} for e in ext],
        "notifications": [{"id": n["id"], "kind": n["kind"], "daysOffset": n["days_offset"], "channel": n["channel"], "recipient": n["recipient"], "status": n["status"],
                           "scheduledFor": n["scheduled_for"], "sentAt": n["sent_at"], "attempts": n["attempts"], "error": n["last_error"]} for n in notes],
    }
