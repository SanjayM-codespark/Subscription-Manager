"""Reminder planning for client services (services/client-schedule.js)."""
from __future__ import annotations

import uuid
from datetime import datetime, timezone
from typing import Optional

from app.core.errors import conflict, not_found
from app.services import email_content
from app.notifications.client_email_templates import client_reminder, internal_reminder, long_date
from app.utils.dates import add_days, diff_days, today_in

DEFAULT_DAYS = [30, 15, 7, 3, 1, 0, -1]


def normalize_days(arr) -> list[int]:
    """Unique whole numbers between -365 and 365, latest first."""
    out = set()
    for v in arr or []:
        try:
            f = float(v)
        except (TypeError, ValueError):
            continue
        if f == int(f) and -365 <= f <= 365:
            out.add(int(f))
    return sorted(out, reverse=True)


def client_settings(db, workspace_id) -> dict:
    rows = db.query("SELECT * FROM client_settings WHERE workspace_id = $1", [workspace_id]).rows
    r = rows[0] if rows else None

    def g(k, d):
        return d if r is None or r.get(k) is None else r[k]

    return {
        "clientReminderDays": normalize_days(g("client_reminder_days", DEFAULT_DAYS)),
        "internalReminderDays": normalize_days(g("internal_reminder_days", DEFAULT_DAYS)),
        "internalEmails": g("internal_emails", []),
        "notifyClients": g("notify_clients", True),
        "notifyInternal": g("notify_internal", True),
        "expiringSoonDays": g("expiring_soon_days", 30),
        "senderName": r["sender_name"] if r else None,
        "emailSignature": r["email_signature"] if r else None,
    }


def client_email_allowed(db, client_id, settings) -> bool:
    """Client-level consent. No row = email on."""
    if not settings["notifyClients"]:
        return False
    rows = db.query("SELECT email_enabled FROM client_notification_preferences WHERE client_id = $1", [client_id]).rows
    return rows[0]["email_enabled"] if rows else True


def _lower(e) -> str:
    return str(e).strip().lower()


def _unique_emails(items) -> list[str]:
    return list(dict.fromkeys(_lower(x) for x in items if x))


def _load_term(db, term_id):
    rows = db.query(
        """SELECT t.id AS term_id, t.workspace_id, t.period_end, t.total_amount, t.currency, t.status AS term_status,
            s.id AS service_id, s.name AS service_name, s.domain_name, s.status AS service_status, s.responsible_user_id,
            s.client_contact_id, s.client_notification_emails, s.internal_notification_emails,
            c.id AS client_id, c.company_name, c.primary_email, c.status AS client_status,
            w.timezone, w.reminder_time, w.status AS ws_status,
            ru.full_name AS responsible_name, ru.email AS responsible_email
       FROM service_renewals t
       JOIN client_services s ON s.id = t.service_id
       JOIN clients c ON c.id = t.client_id
       JOIN workspaces w ON w.id = t.workspace_id
       LEFT JOIN users ru ON ru.id = s.responsible_user_id
      WHERE t.id = $1""", [term_id]).rows
    return rows[0] if rows else None


def _client_emails(db, ctx) -> list[str]:
    """The client's own addresses: primary, the extras chosen on the service, and contacts who opted in."""
    contacts = [r["email"] for r in db.query(
        "SELECT email FROM client_contacts WHERE client_id = $1 AND is_active AND (receives_renewal_emails OR id = $2)",
        [ctx["client_id"], ctx["client_contact_id"]]).rows]
    return _unique_emails([ctx["primary_email"], *(ctx["client_notification_emails"] or []), *contacts])


def _internal_emails(ctx, settings) -> list[str]:
    return _unique_emails([*settings["internalEmails"], *(ctx["internal_notification_emails"] or []), ctx["responsible_email"]])


def _internal_users(db, ctx) -> list:
    """People who get in-app and browser alerts: the responsible person, plus the owner and admins."""
    rows = db.query(
        """SELECT user_id FROM workspace_members
      WHERE workspace_id = $1 AND status = 'active' AND (role IN ('owner','admin') OR user_id = $2)""",
        [ctx["workspace_id"], ctx["responsible_user_id"]]).rows
    return list(dict.fromkeys(r["user_id"] for r in rows))


def _message_context(ctx, settings, days) -> dict:
    return {
        "clientName": ctx["company_name"], "serviceName": ctx["service_name"], "domain": ctx["domain_name"], "expiry": ctx["period_end"],
        "amount": ctx["total_amount"], "currency": ctx["currency"], "assignedName": ctx["responsible_name"], "clientEmail": ctx["primary_email"],
        "signature": settings["emailSignature"] or settings["senderName"], "days": days,
        "path": f"/app/business/clients/{ctx['client_id']}",
    }


LOG_INSERT = """INSERT INTO client_notification_logs(workspace_id, client_id, service_id, service_renewal_id, audience, template, days_before,
    recipient_email, recipient_user_id, subject, body_text, dedupe_key, origin, triggered_by, scheduled_for, next_attempt_at)
  SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14, s.at, s.at
    FROM (SELECT GREATEST((($15::date + $16::time) AT TIME ZONE $17), $18::timestamptz) AS at) s
  ON CONFLICT (dedupe_key) DO UPDATE
    SET status = 'pending', attempts = 0, last_error = NULL, locked_at = NULL, subject = EXCLUDED.subject, body_text = EXCLUDED.body_text,
        scheduled_for = EXCLUDED.scheduled_for, next_attempt_at = EXCLUDED.next_attempt_at
  WHERE client_notification_logs.status = 'cancelled'"""

USER_INSERT = """INSERT INTO notifications(workspace_id, user_id, service_renewal_id, kind, channel, title, body, link, dedupe_key, scheduled_for, next_attempt_at)
  SELECT $1,$2,$3,'client_reminder',$4,$5,$6,$7,$8, s.at, s.at
    FROM (SELECT GREATEST((($9::date + $10::time) AT TIME ZONE $11), $12::timestamptz) AS at) s
  ON CONFLICT (dedupe_key) DO UPDATE
    SET status = 'pending', attempts = 0, last_error = NULL, locked_at = NULL, title = EXCLUDED.title, body = EXCLUDED.body,
        scheduled_for = EXCLUDED.scheduled_for, next_attempt_at = EXCLUDED.next_attempt_at
  WHERE notifications.status = 'cancelled'"""


def schedule_for_term(db, term_id, now: Optional[datetime] = None) -> int:
    """Idempotently plans every reminder for a service's current term; returns rows created or revived."""
    now = now or datetime.now(timezone.utc)
    ctx = _load_term(db, term_id)
    if (not ctx or ctx["term_status"] != "current" or ctx["service_status"] == "cancelled"
            or ctx["client_status"] != "active" or ctx["ws_status"] != "active"):
        return 0
    settings = client_settings(db, ctx["workspace_id"])
    today = today_in(ctx["timezone"], now)
    time_ = ctx["reminder_time"]
    created = 0
    content = email_content.get_content(db)

    if client_email_allowed(db, ctx["client_id"], settings):
        emails = _client_emails(db, ctx)
        for days in settings["clientReminderDays"]:
            date_ = add_days(ctx["period_end"], -days)
            if date_ < today:
                continue
            msg = client_reminder(_message_context(ctx, settings, days), content)
            for to in emails:
                created += db.query(LOG_INSERT, [ctx["workspace_id"], ctx["client_id"], ctx["service_id"], ctx["term_id"], "client", "client_reminder",
                                                 days, to, None, msg["subject"], msg["text"], f"cs:{ctx['term_id']}:{days}:{date_}:client:{to}",
                                                 "schedule", None, date_, time_, ctx["timezone"], now]).rowcount

    if settings["notifyInternal"]:
        emails = _internal_emails(ctx, settings)
        users = _internal_users(db, ctx)
        for days in settings["internalReminderDays"]:
            date_ = add_days(ctx["period_end"], -days)
            if date_ < today:
                continue
            msg = internal_reminder(_message_context(ctx, settings, days), content)
            for to in emails:
                created += db.query(LOG_INSERT, [ctx["workspace_id"], ctx["client_id"], ctx["service_id"], ctx["term_id"], "internal", "internal_reminder",
                                                 days, to, ctx["responsible_user_id"] if to == _lower(ctx["responsible_email"] or "") else None,
                                                 msg["subject"], msg["text"], f"cs:{ctx['term_id']}:{days}:{date_}:internal:{to}",
                                                 "schedule", None, date_, time_, ctx["timezone"], now]).rowcount
            label = f"{ctx['service_name']} ({ctx['company_name']})"
            title = (f"{label} is due today" if days == 0 else f"{label} is overdue" if days < 0
                     else f"{label} expires in {days} day{'' if days == 1 else 's'}")
            body = f"Expiry {long_date(ctx['period_end'])}. Follow up with {ctx['company_name']}."
            for user_id in users:
                for channel in ("in_app", "push"):
                    created += db.query(USER_INSERT, [ctx["workspace_id"], user_id, ctx["term_id"], channel, title, body,
                                                      f"/app/business/clients/{ctx['client_id']}",
                                                      f"cs:{ctx['term_id']}:{days}:{date_}:user:{user_id}:{channel}", date_, time_, ctx["timezone"], now]).rowcount
    return created


def cancel_pending_for_term(db, term_id) -> None:
    """Stops everything not yet sent for a term (renewed, cancelled, dates or recipients changed)."""
    db.query("UPDATE client_notification_logs SET status = 'cancelled' WHERE service_renewal_id = $1 AND status = 'pending' AND origin = 'schedule'", [term_id])
    db.query("UPDATE notifications SET status = 'cancelled' WHERE service_renewal_id = $1 AND status = 'pending'", [term_id])


def dismiss_term_alerts(db, term_id) -> None:
    db.query("UPDATE notifications SET read_at = COALESCE(read_at, now()) WHERE service_renewal_id = $1 AND channel = 'in_app'", [term_id])


def replan_service(db, service_id) -> int:
    rows = db.query("SELECT id FROM service_renewals WHERE service_id = $1 AND status = 'current'", [service_id]).rows
    if not rows:
        return 0
    cancel_pending_for_term(db, rows[0]["id"])
    return schedule_for_term(db, rows[0]["id"])


def replan_scope(db, workspace_id, client_id=None) -> int:
    """Re-plans every current term of a client, or of the whole workspace."""
    rows = db.query(
        """SELECT t.id FROM service_renewals t JOIN client_services s ON s.id = t.service_id
      WHERE t.workspace_id = $1 AND t.status = 'current' AND s.status <> 'cancelled' AND ($2::uuid IS NULL OR t.client_id = $2)""",
        [workspace_id, client_id]).rows
    n = 0
    for t in rows:
        cancel_pending_for_term(db, t["id"])
        n += schedule_for_term(db, t["id"])
    return n


def plan_all_client_reminders(db) -> int:
    """Safety net for the worker: plans open terms that have no reminders at all."""
    rows = db.query(
        """SELECT t.id FROM service_renewals t
       JOIN client_services s ON s.id = t.service_id JOIN clients c ON c.id = t.client_id JOIN workspaces w ON w.id = t.workspace_id
      WHERE t.status = 'current' AND s.status <> 'cancelled' AND c.status = 'active' AND w.status = 'active'
        AND t.period_end >= current_date - 30
        AND NOT EXISTS (SELECT 1 FROM client_notification_logs l WHERE l.service_renewal_id = t.id)""").rows
    n = 0
    for t in rows:
        n += schedule_for_term(db, t["id"])
    return n


def queue_manual(db, *, workspace_id, service_id, audience, user_id, now: Optional[datetime] = None) -> dict:
    """Staff asked for a reminder to go out now. audience: 'client' | 'internal' | 'both'."""
    now = now or datetime.now(timezone.utc)
    rows = db.query("SELECT id FROM service_renewals WHERE service_id = $1 AND workspace_id = $2 AND status = 'current'", [service_id, workspace_id]).rows
    if not rows:
        raise not_found("Service not found")
    ctx = _load_term(db, rows[0]["id"])
    if ctx["service_status"] == "cancelled":
        raise conflict("This service is cancelled")
    settings = client_settings(db, workspace_id)
    today = today_in(ctx["timezone"], now)
    days = diff_days(ctx["period_end"], today)
    mc = _message_context(ctx, settings, days)
    run = str(uuid.uuid4())
    queued = 0

    def insert(aud, template, to, user_ref, msg):
        nonlocal queued
        db.query(LOG_INSERT, [workspace_id, ctx["client_id"], ctx["service_id"], ctx["term_id"], aud, template, days, to, user_ref, msg["subject"],
                              msg["text"], f"manual:{run}:{aud}:{to}", "manual", user_id, today, "00:00", ctx["timezone"], now])
        queued += 1

    if audience in ("client", "both"):
        if not client_email_allowed(db, ctx["client_id"], settings):
            raise conflict("Email reminders are switched off for this client")
        msg = client_reminder(mc)
        for to in _client_emails(db, ctx):
            insert("client", "client_reminder", to, None, msg)
    if audience in ("internal", "both"):
        msg = internal_reminder(mc)
        for to in _internal_emails(ctx, settings):
            insert("internal", "internal_reminder", to, None, msg)
    if not queued:
        raise conflict("There is nobody to send this reminder to. Add a notification email first.")
    return {"queued": queued}
