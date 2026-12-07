"""Emails that follow an event: welcome, subscription activated, subscription cancelled (scope 4.4.11, 4.11).

Each is off until the company switches it on. They are queued after the work is saved, so a problem with an email never
undoes or blocks what staff did. A client who has email switched off gets none.
"""
from __future__ import annotations

from app.core.logging import logger
from app.database.session import query, with_tx
from app.notifications.client_email_templates import format_amount, long_date
from app.services.client_dependent_service import SERVICE_LABEL
from app.services import subscription_reminder_service as reminders
from app.services.audit import audit
from app.services.client_schedule import client_email_allowed, client_settings
from app.utils.dates import today_in

KINDS = ("welcome", "activation", "cancellation")
CODES = {"welcome": "client_welcome", "activation": "subscription_activated", "cancellation": "subscription_cancelled"}


def get_settings(ws) -> dict:
    rows = query("SELECT * FROM client_message_settings WHERE workspace_id = $1", [ws.id]).rows
    return {k: bool(rows[0][k]) if rows else False for k in KINDS}


def save_settings(ws, user, values: dict) -> dict:
    query("""INSERT INTO client_message_settings(workspace_id, welcome, activation, cancellation, updated_by) VALUES ($1,$2,$3,$4,$5)
             ON CONFLICT (workspace_id) DO UPDATE SET welcome = EXCLUDED.welcome, activation = EXCLUDED.activation,
             cancellation = EXCLUDED.cancellation, updated_by = EXCLUDED.updated_by, updated_at = now()""",
          [ws.id, *[values[k] for k in KINDS], user.id])
    audit(None, workspace_id=ws.id, actor_id=user.id, action="client_messages.settings", entity_type="workspace", entity_id=ws.id,
          metadata=values)
    return get_settings(ws)


def _queue(db, ws, user, kind: str, client_id, values: dict, key: str, subscription_id=None) -> None:
    client = db.query("SELECT company_name, contact_person, primary_email, status FROM clients WHERE id = $1 AND workspace_id = $2",
                      [client_id, ws.id]).rows[0]
    if client["status"] != "active" or not client_email_allowed(db, client_id, client_settings(db, ws.id)):
        return
    code = CODES[kind]
    values = {"client": client["company_name"], "contact_person": client["contact_person"] or client["company_name"],
              "company": reminders._company(db, ws.id)[0], **values}
    reminders._queue(db, workspace_id=ws.id, client_id=client_id, code=code, message=reminders.render(db, ws.id, code, values),
                     recipients=reminders._recipients(db, client_id, client["primary_email"], "primary"), key=key,
                     subscription_id=subscription_id, invoice_id=None, anchor=today_in(ws.timezone), user_id=user.id,
                     template="client_message")


def welcome(ws, user, client_id, choice=None) -> None:
    """`choice` is the answer for this client; None follows the company setting."""
    try:
        if get_settings(ws)["welcome"] if choice is None else choice:
            with_tx(lambda db: _queue(db, ws, user, "welcome", client_id, {}, f"welcome:{client_id}"))
    except Exception as e:  # noqa: BLE001
        logger.warning("welcome email for client %s was not queued: %s", client_id, e)


def subscription_event(ws, user, kind: str, subscription_id) -> None:
    """kind: 'activation' or 'cancellation'."""
    def run(db):
        s = db.query(f"""SELECT s.*, {SERVICE_LABEL} AS service_name FROM client_subscriptions s JOIN services v ON v.id = s.service_id
                         WHERE s.id = $1 AND s.workspace_id = $2""", [subscription_id, ws.id]).rows[0]
        if kind == "activation" and s["status"] != "active":
            return
        if kind == "cancellation" and not s["activated_at"]:
            return   # a draft that never started
        values = {"service": s["service_name"], "subscription_number": f"SUB-{int(s['seq_no']):04d}",
                  "start_date": long_date(s["start_date"]), "amount": format_amount(s["total_amount"], s["currency"]),
                  "expiry_date": long_date(s["expiry_date"]) if s["expiry_date"] else "no end date",
                  "cancel_date": long_date(s["cancel_date"]) if s["cancel_date"] else "-"}
        _queue(db, ws, user, kind, s["client_id"], values, f"{kind}:{subscription_id}", subscription_id)
    try:
        if get_settings(ws)[kind]:
            with_tx(run)
    except Exception as e:  # noqa: BLE001
        logger.warning("%s email for subscription %s was not queued: %s", kind, subscription_id, e)
