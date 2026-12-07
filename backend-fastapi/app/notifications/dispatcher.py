"""Notification delivery workers (services/dispatcher.js and client-dispatcher.js).

Claim with FOR UPDATE SKIP LOCKED so several workers can run side by side, back off and retry on failure, and record
every outcome on the row.
"""
from __future__ import annotations

from typing import Any, Optional

from app.core.logging import logger
from app.database.session import pool
from app.notifications import email_templates as etpl
from app.services import email_content
from app.notifications.client_email_templates import app_link, text_to_html
from app.notifications.mailer import send_mail as default_mail
from app.notifications.provider_error import ProviderError
from app.services.client_schedule import (client_email_allowed, client_settings, plan_all_client_reminders)
from app.services.entitlements import workspace_entitlements
from app.services.reminders import schedule_for_period

MAX_ATTEMPTS = 5
BASE_BACKOFF_SECONDS = 60
STALE_LOCK_MINUTES = 5


def _providers(p: Optional[dict]) -> dict:
    return p or {"send_mail": default_mail}


def recover_stale(db=pool) -> int:
    """Re-queues rows stranded in 'processing' by a crashed worker."""
    return db.query("UPDATE notifications SET status = 'pending', locked_at = NULL WHERE status = 'processing' AND locked_at < now() - make_interval(mins => $1)",
                    [STALE_LOCK_MINUTES]).rowcount


def claim_batch(limit: int = 25, db=pool) -> list:
    """Atomically claims due rows."""
    return db.query(
        """UPDATE notifications SET status = 'processing', locked_at = now(), attempts = attempts + 1
      WHERE id IN (SELECT id FROM notifications WHERE status = 'pending' AND next_attempt_at <= now() AND scheduled_for <= now()
                    ORDER BY next_attempt_at LIMIT $1 FOR UPDATE SKIP LOCKED)
      RETURNING *""", [limit]).rows


def _finish(db, id_, status, response=None, error=None) -> None:
    db.query(
        """UPDATE notifications SET status = $2::text, locked_at = NULL, provider_response = $3, last_error = $4,
          sent_at = CASE WHEN $2::text = 'sent' THEN now() ELSE sent_at END WHERE id = $1""",
        [id_, status, response, error])


def _skip_reason(db, n: dict) -> Optional[str]:
    """Decides whether a claimed notification should still go out; returns a skip reason or None."""
    rows = db.query(
        """SELECT u.status AS user_status, u.email, u.email_verified_at, w.status AS ws_status, w.notification_channels,
            (SELECT status FROM workspace_members m WHERE m.workspace_id = n.workspace_id AND m.user_id = n.user_id) AS member_status,
            (SELECT email_enabled FROM notification_preferences p WHERE p.user_id = n.user_id AND p.workspace_id = n.workspace_id) AS pref_email,
            (SELECT push_enabled FROM notification_preferences p WHERE p.user_id = n.user_id AND p.workspace_id = n.workspace_id) AS pref_push,
            r.status AS renewal_status, per.status AS period_status
       FROM notifications n
       JOIN users u ON u.id = n.user_id
       JOIN workspaces w ON w.id = n.workspace_id
       LEFT JOIN renewals r ON r.id = n.renewal_id
       LEFT JOIN renewal_periods per ON per.id = n.renewal_period_id
      WHERE n.id = $1""", [n["id"]]).rows
    if not rows:
        return "missing context"
    c = rows[0]
    if c["user_status"] != "active":
        return "user inactive"
    if c["member_status"] != "active":
        return "user removed from workspace"
    if c["ws_status"] != "active":
        return "workspace not active"
    if n["kind"] == "reminder":
        if c["renewal_status"] != "active":
            return "renewal no longer active"
        if c["period_status"] != "current":
            return "period no longer current"
    if n["kind"] == "client_reminder":
        t = db.query(
            """SELECT t.status AS term, s.status AS service, cl.status AS client
         FROM service_renewals t JOIN client_services s ON s.id = t.service_id JOIN clients cl ON cl.id = t.client_id WHERE t.id = $1""",
            [n["service_renewal_id"]]).rows
        if not t or t[0]["term"] != "current" or t[0]["service"] == "cancelled":
            return "client renewal no longer current"
        if t[0]["client"] != "active":
            return "client is inactive"
    # an ended subscription stops reminders; browser alerts also need a plan that includes them
    ent = workspace_entitlements(db, n["workspace_id"])
    if not ent["writable"]:
        return "subscription inactive"
    if n["channel"] == "push" and not ent["features"].get("pushAlerts"):
        return "plan does not include browser alerts"
    channels = c["notification_channels"] or {}
    if n["channel"] == "email" and (channels.get("email") is False or c["pref_email"] is False):
        return "email disabled"
    if n["channel"] == "push" and (channels.get("push") is False or c["pref_push"] is False):
        return "push disabled"
    n["_email"] = c["email"]
    return None


def _reminder_mail(db, n: dict) -> dict:
    """The renewal-due email. Wording is the platform admin's (System configuration > Reminder emails); anything that
    is not a plain schedule reminder (test mails, completions) keeps the text it was queued with."""
    path = n["link"] or "/"
    if n["kind"] != "reminder" or not n.get("renewal_id"):
        return etpl.reminder(n["title"], n["body"], path)
    try:
        r = db.query(
            """SELECT r.name, r.vendor, p.period_end, w.name AS workspace, u.full_name
       FROM renewals r JOIN renewal_periods p ON p.id = $2 JOIN workspaces w ON w.id = r.workspace_id JOIN users u ON u.id = $3 WHERE r.id = $1""",
            [n["renewal_id"], n["renewal_period_id"], n["user_id"]]).rows
        if not r:
            return etpl.reminder(n["title"], n["body"], path)
        r = r[0]
        # the day offset this reminder was planned for is part of its key: rem:<period>:<days>:<date>:<user>:<channel>
        days = int(str(n["dedupe_key"]).split(":")[2])
        expiry = str(r["period_end"])[:10]
        vals = {
            "renewal": r["name"], "vendor": r["vendor"] or "", "vendor_part": f" ({r['vendor']})" if r["vendor"] else "", "expiry_date": expiry, "days": str(days),
            "when": "expires today" if days == 0 else f"expires in {days} day{'' if days == 1 else 's'}",
            "expiry_phrase": f"expires today ({expiry})" if days == 0 else f"expires on {expiry}", "workspace": r["workspace"], "name": r["full_name"],
        }
        c = email_content.get_content(db)["reminder"]
        return etpl.reminder(email_content.fill(c["subject"], vals), email_content.fill(c["body"], vals), path, c["button"])
    except Exception:  # noqa: BLE001
        return etpl.reminder(n["title"], n["body"], path)


def _deliver(db, n: dict, providers: dict) -> dict:
    if n["channel"] == "in_app":
        return {"provider": "in_app"}
    if n["channel"] == "email":
        tpl = _reminder_mail(db, n)
        res = providers["send_mail"](to=n["_email"], **tpl)
        if res.get("delivered") is False:
            raise ProviderError("SMTP is not configured", permanent=True)
        return res
    # Browser alerts need no outside service: the signed-in browser fetches this row from GET /notifications/alerts
    # and shows it itself. "Sent" means the alert is ready for the user's registered browsers to pick up.
    count = db.query("SELECT 1 FROM devices WHERE user_id = $1 AND is_active", [n["user_id"]]).rowcount
    if not count:
        return {"provider": "browser", "skipped": "no browser registered for alerts"}
    return {"provider": "browser", "browsers": count}


def process_one(n: dict, providers: Optional[dict] = None, db=pool) -> str:
    """Processes one claimed notification. Never raises: every outcome is recorded on the row."""
    providers = _providers(providers)
    try:
        reason = _skip_reason(db, n)
        if reason:
            _finish(db, n["id"], "skipped", error=reason)
            return "skipped"
        response = _deliver(db, n, providers)
        if response.get("skipped"):
            _finish(db, n["id"], "skipped", response=response, error=response["skipped"])
            return "skipped"
        _finish(db, n["id"], "sent", response=response)
        return "sent"
    except Exception as e:  # noqa: BLE001
        permanent = e.permanent if isinstance(e, ProviderError) else False
        message = str(e)[:500]
        if permanent or n["attempts"] >= MAX_ATTEMPTS:
            _finish(db, n["id"], "failed", error=message)
            logger.warning("notification %s (%s) failed permanently: %s", n["id"], n["channel"], message)
            return "failed"
        delay = BASE_BACKOFF_SECONDS * 2 ** (n["attempts"] - 1)  # 1m, 2m, 4m, 8m
        db.query("UPDATE notifications SET status = 'pending', locked_at = NULL, last_error = $2, next_attempt_at = now() + make_interval(secs => $3) WHERE id = $1",
                 [n["id"], message, delay])
        return "retry"


def dispatch_due(providers: Optional[dict] = None, limit: int = 25, db=pool) -> dict:
    recover_stale(db)
    batch = claim_batch(limit, db)
    out = {"sent": 0, "skipped": 0, "failed": 0, "retry": 0}
    for n in batch:
        out[process_one(n, providers, db)] += 1
    return {"claimed": len(batch), **out}


def plan_all_reminders(db=pool) -> int:
    """Idempotent safety net: plans reminders for every open period (new rules, missed runs)."""
    rows = db.query(
        """SELECT p.id FROM renewal_periods p JOIN renewals r ON r.id = p.renewal_id
       JOIN workspaces w ON w.id = p.workspace_id
      WHERE p.status = 'current' AND r.status = 'active' AND w.status = 'active' AND p.period_end >= current_date - 1""").rows
    created = 0
    for p in rows:
        created += schedule_for_period(db, p["id"])
    created += plan_all_client_reminders(db)
    return created


# ------------------------------------------------------------------ client reminder emails
def recover_stale_client(db=pool) -> int:
    return db.query("UPDATE client_notification_logs SET status = 'pending', locked_at = NULL WHERE status = 'processing' AND locked_at < now() - make_interval(mins => $1)",
                    [STALE_LOCK_MINUTES]).rowcount


def claim_client_batch(limit: int = 25, db=pool) -> list:
    return db.query(
        """UPDATE client_notification_logs SET status = 'processing', locked_at = now(), attempts = attempts + 1
      WHERE id IN (SELECT id FROM client_notification_logs WHERE status = 'pending' AND next_attempt_at <= now() AND scheduled_for <= now()
                    ORDER BY next_attempt_at LIMIT $1 FOR UPDATE SKIP LOCKED)
      RETURNING *""", [limit]).rows


def _finish_client(db, id_, status, response=None, error=None) -> None:
    db.query(
        """UPDATE client_notification_logs SET status = $2::text, locked_at = NULL, provider_response = $3, last_error = $4,
          sent_at = CASE WHEN $2::text = 'sent' THEN now() ELSE sent_at END WHERE id = $1""",
        [id_, status, response, error])


def _client_skip_reason(db, n: dict) -> Optional[str]:
    """A queued email still goes out only if the client, service and workspace still want it."""
    rows = db.query(
        """SELECT w.status AS ws_status, c.status AS client_status, s.status AS service_status, t.status AS term_status
       FROM client_notification_logs n
       JOIN workspaces w ON w.id = n.workspace_id
       JOIN clients c ON c.id = n.client_id
       LEFT JOIN client_services s ON s.id = n.service_id
       LEFT JOIN service_renewals t ON t.id = n.service_renewal_id
      WHERE n.id = $1""", [n["id"]]).rows
    if not rows:
        return "missing context"
    c = rows[0]
    if c["ws_status"] != "active":
        return "workspace not active"
    if c["client_status"] != "active":
        return "client is inactive"
    if c["service_status"] == "cancelled":
        return "service cancelled"
    if c["term_status"] and c["term_status"] != "current":
        return "renewal no longer current"
    ent = workspace_entitlements(db, n["workspace_id"])
    if not ent["writable"]:
        return "subscription inactive"
    if n["template"] == "invoice":
        # an invoice staff chose to email is a transactional message, not a reminder: the reminder opt-out does not apply
        inv = db.query("SELECT status FROM invoices WHERE id = $1", [n.get("invoice_id")]).rows
        return None if inv and inv[0]["status"] != "cancelled" else "invoice cancelled"
    if n["template"] in ("receipt", "documents", "renewal_confirmation", "client_message", "statement", "quotation", "portal_link", "quotation_answer"):
        return None   # transactional, like an invoice email
    if n["template"] == "subscription_reminder":
        from app.services.subscription_reminder_service import stop_reason
        return stop_reason(db, n)
    settings = client_settings(db, n["workspace_id"])
    if n["audience"] == "client" and not client_email_allowed(db, n["client_id"], settings):
        return "client email notifications are off"
    if n["audience"] == "internal" and not settings["notifyInternal"]:
        return "internal notifications are off"
    return None


def _invoice_for_email(db, n: dict) -> Optional[dict]:
    """The invoice PDF and wording for a client email, or None to send it as queued. A renewal reminder whose invoice
    cannot be produced is retried; on its last attempt it goes out as a plain reminder (which never mentions an invoice),
    so the client is still reminded. An invoice email itself is never sent without its PDF."""
    from app.services import invoice_service
    try:
        return invoice_service.reminder_attachment(db, n)
    except Exception as e:  # noqa: BLE001
        if n["template"] in ("invoice", "receipt", "documents", "statement", "quotation", "portal_link", "subscription_reminder", "renewal_confirmation") or n["attempts"] < MAX_ATTEMPTS:
            raise RuntimeError(f"invoice not ready: {e}") from e
        logger.warning("client reminder %s goes out without its invoice: %s", n["id"], e)
        n["_invoice_error"] = str(e)[:300]
        return None


def process_client_one(n: dict, providers: Optional[dict] = None, db=pool) -> str:
    providers = _providers(providers)
    inv = None
    try:
        reason = _client_skip_reason(db, n)
        if reason:
            _finish_client(db, n["id"], "skipped", error=reason)
            return "skipped"
        inv = _invoice_for_email(db, n)
        subject, text = (inv["subject"], inv["text"]) if inv else (n["subject"], n["body_text"])
        if n["audience"] == "client" and n.get("triggered_by"):   # sent by a person: sign it as they chose
            signed = db.query("SELECT email_signature FROM users WHERE id = $1", [n["triggered_by"]]).rows
            if signed and signed[0]["email_signature"]:
                text = f"{text.rstrip()}\n\n{signed[0]['email_signature']}"
        # staff get a button into the app; clients only ever get the private link to their own portal
        cta = {"label": "Open client", "url": app_link(f"/app/business/clients/{n['client_id']}")} if n["audience"] == "internal" else (inv or {}).get("cta")
        mail = {"to": n["recipient_email"], "subject": subject, "text": text, "html": text_to_html(subject, text, cta)}
        if inv:
            mail["attachments"] = inv["attachments"] if "attachments" in inv else [inv["attachment"]]
        res = providers["send_mail"](**mail)
        if res.get("delivered") is False:
            raise ProviderError("SMTP is not configured", permanent=True)
        if inv and inv["invoice"]:
            # the log shows exactly what the client received
            db.query("UPDATE client_notification_logs SET subject = $2, body_text = $3, invoice_id = $4 WHERE id = $1",
                     [n["id"], subject, text, inv["invoice"]["id"]])
            from app.services.invoice_service import log_email
            log_email(db, {**n, "subject": subject}, inv["invoice"]["id"], "sent", inv["attachment"])
        elif n.get("_invoice_error"):
            res = {**res, "invoiceError": n["_invoice_error"]}
        _finish_client(db, n["id"], "sent", response=res)
        return "sent"
    except Exception as e:  # noqa: BLE001
        permanent = e.permanent if isinstance(e, ProviderError) else False
        message = str(e)[:500]
        if permanent or n["attempts"] >= MAX_ATTEMPTS:
            _finish_client(db, n["id"], "failed", error=message)
            logger.warning("client notification %s failed permanently: %s", n["id"], message)
            invoice_id = ((inv or {}).get("invoice") or {}).get("id") or n.get("invoice_id")
            if invoice_id:
                try:
                    from app.services.invoice_service import log_email
                    log_email(db, n, invoice_id, "failed", (inv or {}).get("attachment"), message)
                except Exception:  # noqa: BLE001
                    pass
            return "failed"
        db.query("UPDATE client_notification_logs SET status = 'pending', locked_at = NULL, last_error = $2, next_attempt_at = now() + make_interval(secs => $3) WHERE id = $1",
                 [n["id"], message, BASE_BACKOFF_SECONDS * 2 ** (n["attempts"] - 1)])
        return "retry"


def dispatch_client_due(providers: Optional[dict] = None, limit: int = 25, db=pool) -> dict:
    recover_stale_client(db)
    batch = claim_client_batch(limit, db)
    out = {"sent": 0, "skipped": 0, "failed": 0, "retry": 0}
    for n in batch:
        out[process_client_one(n, providers, db)] += 1
    return {"claimed": len(batch), **out}
