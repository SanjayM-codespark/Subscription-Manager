"""Statement of account for one client (scope 4.8.7): the same figures as the report, downloaded or emailed as PDF."""
from __future__ import annotations

import uuid
from datetime import datetime, timezone
from types import SimpleNamespace

from app.core.errors import conflict, not_found
from app.database.session import query, with_tx
from app.services import flow_reports_service as reports
from app.services import report_export
from app.services.client_schedule import client_email_allowed, client_settings
from app.services.clients_common import log_activity


def build(ws, client_id, start=None, end=None) -> dict:
    return reports.run(ws, "statement", {"clientId": client_id, "from": start, "to": end})


def _company(db, workspace_id) -> str:
    from app.services import subscription_reminder_service as reminders
    return reminders._company(db, workspace_id)[0]


def pdf(ws, client_id, start=None, end=None) -> bytes:
    report = build(ws, client_id, start, end)
    from app.database.session import pool
    return report_export.to_pdf(report, _company(pool, ws.id))


def send(ws, user, client_id, start=None, end=None) -> dict:
    report = build(ws, client_id, start, end)   # refuses a wrong period or client before anything is queued
    first = report["rows"][0][0]
    last = end or report["generatedOn"]

    def run(db):
        rows = db.query("SELECT company_name, contact_person, primary_email, status FROM clients WHERE id = $1 AND workspace_id = $2",
                        [client_id, ws.id]).rows
        if not rows:
            raise not_found("Client not found")
        client = rows[0]
        if client["status"] != "active":
            raise conflict("This client is inactive")
        if not client_email_allowed(db, client_id, client_settings(db, ws.id)):
            raise conflict("Email to this client is switched off")
        to = str(client["primary_email"] or "").strip().lower()
        if not to:
            raise conflict("This client has no email address to send to")
        company = _company(db, ws.id)
        now = datetime.now(timezone.utc)
        db.query("""INSERT INTO client_notification_logs(workspace_id, client_id, audience, template, recipient_email, subject, body_text,
                       dedupe_key, origin, triggered_by, details, scheduled_for, next_attempt_at)
                    VALUES ($1,$2,'client','statement',$3,$4,$5,$6,'manual',$7,$8,$9,$9)""",
                 [ws.id, client_id, to, f"Statement of account from {company}",
                  f"Dear {client['contact_person'] or client['company_name']},\n\nPlease find attached your statement of account from "
                  f"{first} to {last}.\n\nRegards,\n{company}",
                  f"statement:{uuid.uuid4()}", user.id, {"from": first, "to": last}, now])
        log_activity(db, workspace_id=ws.id, client_id=client_id, actor_id=user.id, action="statement.emailed",
                     details={"from": first, "to": last, "recipient": to})
        return {"queued": 1, "recipients": [to]}
    return with_tx(run)


def email_attachment(db, n: dict) -> dict:
    """For a queued 'statement' email: the figures as they are when it is sent."""
    w = db.query("SELECT id, timezone, default_currency FROM workspaces WHERE id = $1", [n["workspace_id"]]).rows[0]
    ws = SimpleNamespace(id=w["id"], timezone=w["timezone"], currency=w["default_currency"])
    data = pdf(ws, n["client_id"], n["details"]["from"], n["details"]["to"])
    attachment = {"filename": f"statement-{n['details']['from']}-to-{n['details']['to']}.pdf", "content": data, "mime": "application/pdf"}
    return {"invoice": None, "subject": n["subject"], "text": n["body_text"], "attachment": attachment}
