"""Reminder rules, message templates and the reminder job for client subscriptions (scope 4.10 and 4.11, email only).

A rule is a list of steps; each step is a day offset from an anchor date (negative = before) with a template.
  renewal rules  anchor on a subscription's expiry date
  payment rules  anchor on an unpaid invoice's due date
  document rule  anchors on a document's expiry date; the task rule on a visit or compliance task's date
The job queues the reminders that fall due into client_notification_logs; the email worker checks again that each one
is still wanted (paid, cancelled, opted out) just before sending.
"""
from __future__ import annotations

import uuid
from datetime import datetime, timezone
from typing import Optional
from zoneinfo import ZoneInfo

from app.core.errors import bad_request, conflict, not_found
from app.core.logging import logger
from app.database.session import pool, query, sqlstate, with_tx
from app.notifications.client_email_templates import format_amount, long_date, text_to_html
from app.notifications.mailer import send_mail
from app.services import email_content
from app.services.client_dependent_service import SERVICE_LABEL
from app.services import work_calendar_service as work_calendar
from app.services.audit import audit
from app.services.client_schedule import client_email_allowed, client_settings
from app.utils.dates import add_days, diff_days, today_in
from app.utils.pagination import page_rows

CATCH_UP_DAYS = 2   # a missed run is made up for this long; older reminders are not sent

_COMMON = ("client", "contact_person", "company")
_INVOICE = (*_COMMON, "service", "invoice_number", "due_date", "amount", "balance", "payment_instructions")
_RENEWAL = (*_COMMON, "service", "subscription_number", "expiry_date", "days")
_SIGN = "\n\nRegards,\n{company}"
_DOCUMENT = (*_COMMON, "document", "expiry_date", "days")
_TASK = (*_COMMON, "service", "task", "task_date", "pending_items", "assignee")

# code -> (name, kind, placeholders, subject, body)
TEMPLATES = {
    "upcoming_renewal": ("Upcoming renewal", "renewal", _RENEWAL, "{service} expires on {expiry_date}",
                         "Dear {contact_person},\n\nYour {service} ({subscription_number}) expires on {expiry_date}, in {days} days. "
                         "Please contact us to renew it." + _SIGN),
    "final_reminder": ("Final reminder", "renewal", _RENEWAL, "Final reminder: {service} expires on {expiry_date}",
                       "Dear {contact_person},\n\nThis is a final reminder that your {service} ({subscription_number}) expires on "
                       "{expiry_date}. Please contact us now if you wish to continue." + _SIGN),
    "expired": ("Expired", "renewal", _RENEWAL, "{service} has expired",
                "Dear {contact_person},\n\nYour {service} ({subscription_number}) expired on {expiry_date}. Please contact us to renew it." + _SIGN),
    "payment_due": ("Payment due", "payment", (*_INVOICE, "days"), "Payment reminder: invoice {invoice_number} due {due_date}",
                    "Dear {contact_person},\n\nA reminder that {balance} for {service} is due on {due_date} (invoice {invoice_number}, attached).\n\n"
                    "{payment_instructions}\n\nIf you have already paid, please ignore this message." + _SIGN),
    "overdue": ("Overdue", "payment", (*_INVOICE, "days"), "Overdue: invoice {invoice_number}",
                "Dear {contact_person},\n\nWe have not yet received {balance} for {service}, which was due on {due_date} "
                "(invoice {invoice_number}, attached).\n\n{payment_instructions}\n\nIf you have already paid, please send us the payment slip." + _SIGN),
    "document_expiring": ("Document expiring", "document", _DOCUMENT, "{document} of {client} expires on {expiry_date}",
                          "The document {document} of {client} expires on {expiry_date}, in {days} days. Please arrange a new copy." + _SIGN),
    "task_due": ("Visit or task due", "task", _TASK, "{task} on {task_date}",
                 "Dear {contact_person},\n\nA reminder about {task} for your {service} on {task_date}.\n\n{pending_items}" + _SIGN),
    "task_due_staff": ("Task reminder to staff", "task", _TASK, "Your task: {task} for {client} on {task_date}",
                       "Hello {assignee},\n\n{task} for {client} ({service}) is on {task_date}.\n\n{pending_items}" + _SIGN),
    "visit_scheduled": ("Visit scheduled", "task", _TASK, "Visit confirmed: {task} on {task_date}",
                        "Dear {contact_person},\n\nYour visit for {service} ({task}) is confirmed for {task_date}." + _SIGN),
    "visit_done": ("Visit done", "task", _TASK, "Visit completed: {task}",
                   "Dear {contact_person},\n\nThe visit for your {service} ({task}) has been completed. Thank you." + _SIGN),
    "client_welcome": ("Welcome client", "event", _COMMON, "Welcome to {company}",
                       "Dear {contact_person},\n\nWelcome to {company}. We are glad to have you with us. "
                       "Please contact us if you have any questions." + _SIGN),
    "subscription_activated": ("Subscription activated", "event",
                               (*_COMMON, "service", "subscription_number", "start_date", "expiry_date", "amount"),
                               "Your {service} is active",
                               "Dear {contact_person},\n\nYour {service} is now active ({subscription_number}).\n\n"
                               "Start date: {start_date}\nExpiry date: {expiry_date}\nAmount per bill: {amount}\n\nThank you." + _SIGN),
    "subscription_cancelled": ("Subscription cancelled", "event", (*_COMMON, "service", "subscription_number", "cancel_date"),
                               "Your {service} has been cancelled",
                               "Dear {contact_person},\n\nYour {service} ({subscription_number}) has been cancelled from {cancel_date}. "
                               "Please contact us if this is not what you expected." + _SIGN),
    "renewal_confirmed": ("Renewal confirmed", "confirmation",
                          (*_COMMON, "service", "subscription_number", "start_date", "expiry_date", "amount"),
                          "{service} renewed until {expiry_date}",
                          "Dear {contact_person},\n\nYour {service} has been renewed ({subscription_number}).\n\n"
                          "New term: {start_date} to {expiry_date}\nAmount per bill: {amount}\n\nThank you." + _SIGN),
    "invoice": ("Invoice", "invoice", _INVOICE, "Invoice {invoice_number} for {service}",
                "Dear {contact_person},\n\nPlease find attached invoice {invoice_number} for {service}.\n\nAmount: {amount}\nBalance due: {balance}\n"
                "Due date: {due_date}\n\n{payment_instructions}" + _SIGN),
    "receipt": ("Receipt", "receipt", (*_COMMON, "amount", "receipt_number"), "Receipt {receipt_number} from {company}",
                "Dear {contact_person},\n\nThank you. We have received your payment of {amount}. The official receipt {receipt_number} "
                "is attached." + _SIGN),
}
RULE_TEMPLATES = {"renewal": ("upcoming_renewal", "final_reminder", "expired"), "payment": ("payment_due", "overdue"),
                  "document": ("document_expiring",), "task": ("task_due",)}

_step = lambda days, code, who="primary": {"offsetDays": days, "template": code, "recipients": who}  # noqa: E731
DEFAULT_RULES = {
    "renewal": ("Standard renewal reminders", [_step(-30, "upcoming_renewal"), _step(-14, "upcoming_renewal"), _step(-3, "final_reminder"),
                                               _step(1, "expired")]),
    "payment": ("Standard payment reminders", [_step(-3, "payment_due"), _step(0, "payment_due"), _step(3, "overdue"), _step(7, "overdue")]),
    "document": ("Document expiry reminders", [_step(-30, "document_expiring", "staff"), _step(-14, "document_expiring", "staff")]),
    "task": ("Visit and task reminders", [_step(-3, "task_due", "both"), _step(-1, "task_due", "both")]),
}


# ================================================================== templates
def template(db, workspace_id, code: str) -> dict:
    name, kind, placeholders, subject, body = TEMPLATES[code]
    saved = db.query("SELECT subject, body FROM message_templates WHERE workspace_id = $1 AND code = $2", [workspace_id, code]).rows
    return {"code": code, "name": name, "kind": kind, "placeholders": list(placeholders), "custom": bool(saved),
            "subject": saved[0]["subject"] if saved else subject, "body": saved[0]["body"] if saved else body}


def render(db, workspace_id, code: str, values: dict) -> dict:
    t = template(db, workspace_id, code)
    return {"subject": email_content.fill(t["subject"], values)[:300], "text": email_content.fill(t["body"], values)}


def list_templates(ws) -> list:
    return [template(pool, ws.id, code) for code in TEMPLATES]


def _check_wording(code: str, subject: str, body: str) -> None:
    if code not in TEMPLATES:
        raise not_found("Unknown template")
    allowed = TEMPLATES[code][2]
    for field, text in (("subject", subject), ("body", body)):
        unknown = sorted(set(email_content.re.findall(r"\{(\w+)\}", text)) - set(allowed))
        if unknown:
            message = "This message has no value for " + ", ".join("{%s}" % u for u in unknown)
            raise bad_request(message, {field: message})


def save_template(ws, user, code: str, subject: str, body: str) -> dict:
    _check_wording(code, subject, body)

    def run(db):
        db.query("""INSERT INTO message_templates(workspace_id, code, subject, body, updated_by) VALUES ($1,$2,$3,$4,$5)
                    ON CONFLICT (workspace_id, code) DO UPDATE SET subject = EXCLUDED.subject, body = EXCLUDED.body,
                    updated_by = EXCLUDED.updated_by, updated_at = now()""", [ws.id, code, subject, body, user.id])
        audit(db, workspace_id=ws.id, actor_id=user.id, action="message_template.saved", entity_type="message_template", entity_id=ws.id,
              metadata={"code": code})
        return template(db, ws.id, code)
    return with_tx(run)


def reset_template(ws, user, code: str) -> dict:
    if code not in TEMPLATES:
        raise not_found("Unknown template")
    query("DELETE FROM message_templates WHERE workspace_id = $1 AND code = $2", [ws.id, code])
    audit(None, workspace_id=ws.id, actor_id=user.id, action="message_template.reset", entity_type="message_template", entity_id=ws.id,
          metadata={"code": code})
    return template(pool, ws.id, code)


_DOCUMENT_SQL = """SELECT d.id, d.client_id, d.subscription_id, d.title, d.expiry_date, c.company_name, c.contact_person, c.primary_email,
       COALESCE(a.email, u.email) AS staff_email
  FROM client_documents d JOIN clients c ON c.id = d.client_id LEFT JOIN client_subscriptions s ON s.id = d.subscription_id
  LEFT JOIN users a ON a.id = s.assigned_user_id LEFT JOIN users u ON u.id = d.created_by
 WHERE d.deleted_at IS NULL AND d.expiry_date IS NOT NULL"""


def _document_values(doc: dict, company: str, today: str) -> dict:
    return {"client": doc["company_name"], "contact_person": doc["contact_person"] or doc["company_name"], "company": company,
            "document": doc["title"], "expiry_date": long_date(doc["expiry_date"]), "days": str(abs(diff_days(doc["expiry_date"], today)))}


_TASK_SQL = """SELECT t.id, t.workspace_id, t.subscription_id, t.name, t.kind, t.status, t.due_date, t.checklist, s.client_id, s.status AS subscription_status,
       c.company_name, c.contact_person, c.primary_email, c.status AS client_status, """ + SERVICE_LABEL + """ AS service_name,
       u.email AS staff_email, u.full_name AS staff_name
  FROM service_tasks t JOIN client_subscriptions s ON s.id = t.subscription_id JOIN clients c ON c.id = s.client_id
  JOIN services v ON v.id = s.service_id
  LEFT JOIN workspace_members m ON m.workspace_id = t.workspace_id AND m.user_id = t.assigned_user_id AND m.status = 'active'
  LEFT JOIN users u ON u.id = m.user_id"""
_REMINDED_STATUSES = ("scheduled", "confirmed", "rescheduled")


def _task_values(task: dict, company: str) -> dict:
    pending = [c["name"] for c in task["checklist"]["items"] if not c["received"]]
    return {"client": task["company_name"], "contact_person": task["contact_person"] or task["company_name"], "company": company,
            "service": task["service_name"], "task": task["name"], "task_date": long_date(task["due_date"]),
            "pending_items": f"Still needed: {', '.join(pending)}." if pending else "", "assignee": task["staff_name"] or "there"}


# ------------------------------------------------------------------ the values behind the placeholders
def _company(db, workspace_id) -> tuple[str, str]:
    """(name, payment instructions) from the invoice settings."""
    from app.services import invoice_service
    s = invoice_service.get_settings(db, workspace_id)
    name = s.get("company_name") or invoice_service._workspace(db, workspace_id)["name"]
    pay = "\n".join(x for x in (s.get("payment_terms"), f"Bank details:\n{s['bank_details']}" if s.get("bank_details") else None) if x)
    return name, pay or "Please contact us for payment details."


_RENEWED = ("EXISTS (SELECT 1 FROM client_subscriptions n WHERE n.renewed_from_id = s.id "
            "AND (n.status <> 'cancelled' OR n.cancel_date > n.start_date))")

_SUB_SQL = """SELECT s.id, s.workspace_id, s.client_id, s.status, s.seq_no, s.expiry_date, c.company_name, c.contact_person, c.primary_email,
       c.status AS client_status, """ + SERVICE_LABEL + """ AS service_name,
       COALESCE(s.renewal_rule_id, v.renewal_rule_id) AS renewal_rule_id, COALESCE(s.payment_rule_id, v.payment_rule_id) AS payment_rule_id
  FROM client_subscriptions s JOIN clients c ON c.id = s.client_id JOIN services v ON v.id = s.service_id"""

# open invoices, with the subscription they charge (if any); invoices of the older client services have their own reminders
_INVOICE_SQL = """SELECT i.id, i.workspace_id, i.client_id, i.invoice_number, i.status, i.due_date, i.currency, i.grand_total, i.amount_paid,
       c.company_name, c.contact_person, c.primary_email, c.status AS client_status,
       first.description AS service_name, b.subscription_id, COALESCE(s.payment_rule_id, v.payment_rule_id) AS payment_rule_id
  FROM invoices i JOIN clients c ON c.id = i.client_id
  LEFT JOIN LATERAL (SELECT description FROM invoice_items x WHERE x.invoice_id = i.id ORDER BY position LIMIT 1) first ON true
  LEFT JOIN LATERAL (SELECT billing_schedule_id FROM invoice_items x WHERE x.invoice_id = i.id AND x.billing_schedule_id IS NOT NULL
                      ORDER BY position LIMIT 1) link ON true
  LEFT JOIN billing_schedules b ON b.id = link.billing_schedule_id
  LEFT JOIN client_subscriptions s ON s.id = b.subscription_id
  LEFT JOIN services v ON v.id = s.service_id
 WHERE NOT EXISTS (SELECT 1 FROM invoice_items x WHERE x.invoice_id = i.id AND x.service_renewal_id IS NOT NULL)"""


def _renewal_values(sub: dict, company: str, today: str) -> dict:
    return {"client": sub["company_name"], "contact_person": sub["contact_person"] or sub["company_name"], "company": company,
            "service": sub["service_name"], "subscription_number": f"SUB-{int(sub['seq_no']):04d}",
            "expiry_date": long_date(sub["expiry_date"]) if sub["expiry_date"] else "-",
            "days": str(abs(diff_days(sub["expiry_date"], today))) if sub["expiry_date"] else "-"}


def _confirmation_values(db, subscription_id, company: str) -> dict:
    s = db.query(f"{_SUB_SQL.replace('SELECT s.id,', 'SELECT s.start_date, s.total_amount, s.currency, s.id,')} WHERE s.id = $1",
                 [subscription_id]).rows[0]
    return {"client": s["company_name"], "contact_person": s["contact_person"] or s["company_name"], "company": company,
            "service": s["service_name"], "subscription_number": f"SUB-{int(s['seq_no']):04d}", "start_date": long_date(s["start_date"]),
            "expiry_date": long_date(s["expiry_date"]), "amount": format_amount(s["total_amount"], s["currency"])}


def queue_confirmation(db, workspace_id, subscription_id, *, invoice_id=None, user_id=None) -> list[str]:
    """The 'renewal confirmed' email of a new term. Returns who it goes to: nobody when the client takes no email."""
    s = db.query(f"{_SUB_SQL} WHERE s.workspace_id = $1 AND s.id = $2", [workspace_id, subscription_id]).rows[0]
    if not client_email_allowed(db, s["client_id"], client_settings(db, workspace_id)):
        return []
    to = _recipients(db, s["client_id"], s["primary_email"], "primary")
    message = render(db, workspace_id, "renewal_confirmed", _confirmation_values(db, subscription_id, _company(db, workspace_id)[0]))
    _queue(db, workspace_id=workspace_id, client_id=s["client_id"], code="renewal_confirmed", message=message, recipients=to,
           key=f"renewed:{subscription_id}", subscription_id=subscription_id, invoice_id=invoice_id, anchor=s["expiry_date"],
           user_id=user_id, template="renewal_confirmation")
    return to


def invoice_values(db, inv: dict, today: str) -> dict:
    """Placeholders of the invoice and payment messages. `inv` needs the client and first line columns of _INVOICE_SQL."""
    company, instructions = _company(db, inv["workspace_id"])
    balance = float(inv["grand_total"]) - float(inv["amount_paid"])
    return {"client": inv["company_name"], "contact_person": inv["contact_person"] or inv["company_name"], "company": company,
            "service": inv["service_name"] or "your services", "invoice_number": inv["invoice_number"] or "Draft",
            "due_date": long_date(inv["due_date"]), "amount": format_amount(inv["grand_total"], inv["currency"]),
            "balance": format_amount(f"{balance:.2f}", inv["currency"]), "payment_instructions": instructions,
            "days": str(abs(diff_days(inv["due_date"], today)))}


def invoice_message(db, workspace_id, invoice_id) -> Optional[dict]:
    """The workspace's 'invoice' template for an invoice of a client subscription, or None for any other invoice."""
    rows = db.query(f"{_INVOICE_SQL} AND i.id = $1 AND i.workspace_id = $2 AND b.subscription_id IS NOT NULL", [invoice_id, workspace_id]).rows
    if not rows:
        return None
    from app.services import invoice_service
    today = today_in(invoice_service._workspace(db, workspace_id)["timezone"])
    return render(db, workspace_id, "invoice", invoice_values(db, rows[0], today))


def preview(ws, code: str, subject: str, body: str) -> dict:
    """Fills the wording with the latest real subscription, invoice or payment, else with sample values."""
    _check_wording(code, subject, body)
    kind = TEMPLATES[code][1]
    company, _ = _company(pool, ws.id)
    values = None
    if kind == "renewal":
        rows = query(f"{_SUB_SQL} WHERE s.workspace_id = $1 AND s.status = 'active' ORDER BY s.seq_no DESC LIMIT 1", [ws.id]).rows
        values = _renewal_values(rows[0], company, today_in(ws.timezone)) if rows else None
    elif kind in ("payment", "invoice"):
        rows = query(f"{_INVOICE_SQL} AND i.workspace_id = $1 AND i.invoice_number IS NOT NULL ORDER BY i.seq_no DESC LIMIT 1", [ws.id]).rows
        values = invoice_values(pool, rows[0], today_in(ws.timezone)) if rows else None
    elif kind == "document":
        rows = query(f"{_DOCUMENT_SQL} AND d.workspace_id = $1 ORDER BY d.seq_no DESC LIMIT 1", [ws.id]).rows
        values = _document_values(rows[0], company, today_in(ws.timezone)) if rows else None
    elif kind == "task":
        rows = query(f"{_TASK_SQL} WHERE t.workspace_id = $1 ORDER BY t.created_at DESC LIMIT 1", [ws.id]).rows
        values = _task_values(rows[0], company) if rows else None
    elif kind == "confirmation":
        rows = query(f"{_SUB_SQL} WHERE s.workspace_id = $1 AND s.status = 'active' AND s.expiry_date IS NOT NULL "
                     "ORDER BY s.seq_no DESC LIMIT 1", [ws.id]).rows
        values = _confirmation_values(pool, rows[0]["id"], company) if rows else None
    real = values is not None
    if not values:
        values = {"client": "Sample Client", "contact_person": "Sample Person", "company": company, "service": "Sample service",
                  "subscription_number": "SUB-0001", "expiry_date": "31 December 2026", "days": "7", "invoice_number": "INV-2026-0001",
                  "due_date": "1 January 2027", "amount": "MYR 1,000.00", "balance": "MYR 1,000.00",
                  "payment_instructions": "Payment details appear here.", "receipt_number": "RCP-2026-0001", "document": "Sample agreement", "start_date": "1 January 2027",
                  "task": "Sample visit", "task_date": "5 January 2027", "pending_items": "Still needed: Sample item.", "assignee": "Sample Staff",
                  "cancel_date": "31 January 2027"}
    return {"subject": email_content.fill(subject, values), "body": email_content.fill(body, values), "sample": not real}


def send_test(ws, user, code: str, subject: str, body: str) -> dict:
    """Only ever to the person asking."""
    p = preview(ws, code, subject, body)
    heading = f"[Test] {p['subject']}"[:300]
    res = send_mail(to=user.email, subject=heading, text=p["body"], html=text_to_html(heading, p["body"], None))
    if res.get("delivered") is False:
        raise conflict("Email sending is not set up on this server")
    return {"sentTo": user.email}


# ================================================================== settings and rules
def _ensure_defaults(db, workspace_id) -> None:
    for kind, (name, steps) in DEFAULT_RULES.items():
        db.query("""INSERT INTO subscription_reminder_rules(workspace_id, name, rule_type, is_default, steps)
                    SELECT $1, $2, $3, true, $4 WHERE NOT EXISTS
                      (SELECT 1 FROM subscription_reminder_rules WHERE workspace_id = $1 AND rule_type = $3 AND is_default)
                    ON CONFLICT DO NOTHING""", [workspace_id, name, kind, {"items": steps}])


def _rule_dto(r: dict) -> dict:
    return {"id": r["id"], "name": r["name"], "type": r["rule_type"], "isDefault": r["is_default"], "sendTime": r["send_time"],
            "skipWeekends": r["skip_weekends"], "steps": r["steps"]["items"]}


def _settings(db, workspace_id) -> dict:
    rows = db.query("SELECT * FROM subscription_reminder_settings WHERE workspace_id = $1", [workspace_id]).rows
    r = rows[0] if rows else None
    return {"enabled": r["enabled"] if r else False, "enabledOn": r["enabled_on"] if r else None, "minGapHours": r["min_gap_hours"] if r else 24}


def overview(ws) -> dict:
    with_tx(lambda db: _ensure_defaults(db, ws.id))
    rules = query("SELECT * FROM subscription_reminder_rules WHERE workspace_id = $1 ORDER BY rule_type DESC, is_default DESC, lower(name)", [ws.id]).rows
    services = query("SELECT id, name, renewal_rule_id, payment_rule_id FROM services WHERE workspace_id = $1 AND is_active ORDER BY lower(name)",
                     [ws.id]).rows
    return {"settings": _settings(pool, ws.id), "rules": [_rule_dto(r) for r in rules],
            "services": [{"id": s["id"], "name": s["name"], "renewalRuleId": s["renewal_rule_id"], "paymentRuleId": s["payment_rule_id"]}
                         for s in services]}


def save_settings(ws, user, enabled: bool, min_gap_hours: int) -> dict:
    def run(db):
        _ensure_defaults(db, ws.id)
        db.query("""INSERT INTO subscription_reminder_settings(workspace_id, enabled, enabled_on, min_gap_hours, updated_by)
                    VALUES ($1, $2::boolean, CASE WHEN $2::boolean THEN $3::date END, $4, $5)
                    ON CONFLICT (workspace_id) DO UPDATE SET enabled = EXCLUDED.enabled, min_gap_hours = EXCLUDED.min_gap_hours,
                      enabled_on = CASE WHEN NOT EXCLUDED.enabled THEN NULL
                                        ELSE COALESCE(subscription_reminder_settings.enabled_on, EXCLUDED.enabled_on) END,
                      updated_by = EXCLUDED.updated_by, updated_at = now()""", [ws.id, enabled, today_in(ws.timezone), min_gap_hours, user.id])
        audit(db, workspace_id=ws.id, actor_id=user.id, action="subscription_reminders.settings", entity_type="workspace", entity_id=ws.id,
              metadata={"enabled": enabled})
        return _settings(db, ws.id)
    return with_tx(run)


def save_rule(ws, user, rule_id: Optional[str], body: dict) -> dict:
    steps = sorted(body["steps"], key=lambda s: s["offsetDays"])
    if len({s["offsetDays"] for s in steps}) != len(steps):
        raise bad_request("Two reminders are on the same day", {"steps": "Each reminder needs its own day"})

    def run(db):
        _ensure_defaults(db, ws.id)
        kind = body["type"]
        if rule_id:
            found = db.query("SELECT rule_type FROM subscription_reminder_rules WHERE id = $1 AND workspace_id = $2", [rule_id, ws.id]).rows
            if not found:
                raise not_found("Rule not found")
            kind = found[0]["rule_type"]
        if kind in ("document", "task") and not rule_id:
            raise conflict(f"There is one {kind} reminder rule. Edit it instead of adding another.")
        if kind not in ("document", "task") and any(s["recipients"] == "staff" for s in steps):
            raise bad_request("Only document and task reminders can go to staff", {"steps": "Choose the client's email"})
        if kind != "task" and any(s["recipients"] == "both" for s in steps):
            raise bad_request("Only task reminders go to the client and staff together", {"steps": "Choose who gets it"})
        if any(s["template"] not in RULE_TEMPLATES[kind] for s in steps):
            raise bad_request(f"Choose a {kind} message for every reminder", {"steps": "Wrong message for this rule"})
        values = [ws.id, body["name"], body["sendTime"], body["skipWeekends"], {"items": steps}]
        if rule_id:
            row = db.query("""UPDATE subscription_reminder_rules SET name = $2, send_time = $3, skip_weekends = $4, steps = $5, updated_at = now()
                              WHERE id = $6 AND workspace_id = $1 RETURNING *""", [*values, rule_id]).rows[0]
        else:
            row = db.query("""INSERT INTO subscription_reminder_rules(workspace_id, name, send_time, skip_weekends, steps, rule_type)
                              VALUES ($1,$2,$3,$4,$5,$6) RETURNING *""", [*values, kind]).rows[0]
        audit(db, workspace_id=ws.id, actor_id=user.id, action="subscription_reminders.rule_saved", entity_type="workspace", entity_id=ws.id,
              metadata={"rule": body["name"]})
        return _rule_dto(row)
    try:
        return with_tx(run)
    except Exception as e:  # noqa: BLE001
        if sqlstate(e) == "23505":
            raise conflict("A rule with this name already exists")
        raise


def delete_rule(ws, user, rule_id) -> None:
    found = query("SELECT is_default, name FROM subscription_reminder_rules WHERE id = $1 AND workspace_id = $2", [rule_id, ws.id]).rows
    if not found:
        raise not_found("Rule not found")
    if found[0]["is_default"]:
        raise conflict("The default rule cannot be deleted. Remove its reminders to send none.")
    query("DELETE FROM subscription_reminder_rules WHERE id = $1", [rule_id])
    audit(None, workspace_id=ws.id, actor_id=user.id, action="subscription_reminders.rule_deleted", entity_type="workspace", entity_id=ws.id,
          metadata={"rule": found[0]["name"]})


def assign(ws, target: str, target_id, renewal_rule_id, payment_rule_id) -> None:
    """target: 'services' or 'client_subscriptions'."""
    for rid, kind in ((renewal_rule_id, "renewal"), (payment_rule_id, "payment")):
        if rid and not query("SELECT 1 FROM subscription_reminder_rules WHERE id = $1 AND workspace_id = $2 AND rule_type = $3",
                             [rid, ws.id, kind]).rowcount:
            raise bad_request(f"Unknown {kind} rule")
    table = {"services": "services", "client_subscriptions": "client_subscriptions"}[target]
    if not query(f"UPDATE {table} SET renewal_rule_id = $3, payment_rule_id = $4 WHERE id = $1 AND workspace_id = $2",
                 [target_id, ws.id, renewal_rule_id, payment_rule_id]).rowcount:
        raise not_found("Not found")


def _rules(db, workspace_id) -> tuple[dict, dict]:
    """(rules by id, default rule by type)."""
    rows = db.query("SELECT * FROM subscription_reminder_rules WHERE workspace_id = $1", [workspace_id]).rows
    return {r["id"]: r for r in rows}, {r["rule_type"]: r for r in rows if r["is_default"]}


def _send_day(anchor: str, offset: int, move: bool, calendar: tuple) -> str:
    """`move` is the rule's choice to avoid days off. A reminder due before the anchor never moves past it."""
    wanted = add_days(anchor, offset)
    if not move:
        return wanted
    day = work_calendar.move_to_working(wanted, calendar)
    return work_calendar.move_to_working(wanted, calendar, -1) if offset < 0 and day > anchor else day


# ================================================================== queueing
def _recipients(db, client_id, primary_email, who: str) -> list[str]:
    emails = [primary_email]
    if who == "all":
        emails += [r["email"] for r in db.query(
            "SELECT email FROM client_contacts WHERE client_id = $1 AND is_active AND receives_renewal_emails", [client_id]).rows]
    return list(dict.fromkeys(str(e).strip().lower() for e in emails if e))


def _queue(db, *, workspace_id, client_id, code, message, recipients, key, subscription_id, invoice_id, anchor, user_id=None,
           audience="client", document_id=None, template="subscription_reminder", task_id=None) -> int:
    now = datetime.now(timezone.utc)
    queued = 0
    for addr in recipients:
        queued += db.query(
            """INSERT INTO client_notification_logs(workspace_id, client_id, template, message_code, recipient_email, subject, body_text,
                  dedupe_key, origin, triggered_by, subscription_id, invoice_id, anchor_date, scheduled_for, next_attempt_at,
                  audience, document_id, task_id)
               VALUES ($1,$2,$16,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$13,$14,$15,$17)
               ON CONFLICT (dedupe_key) DO NOTHING""",
            [workspace_id, client_id, code, addr, message["subject"], message["text"], f"{key}:{addr}", "manual" if user_id else "schedule",
             user_id, subscription_id, invoice_id, anchor, now, audience, document_id, template, task_id]).rowcount
    return queued


def _recently_reminded(db, client_id, hours: int) -> bool:
    return bool(hours and db.query(
        """SELECT 1 FROM client_notification_logs WHERE client_id = $1 AND template = 'subscription_reminder' AND audience = 'client'
            AND status NOT IN ('skipped','cancelled','failed') AND created_at > now() - make_interval(hours => $2) LIMIT 1""",
        [client_id, hours]).rowcount)


def _skipped(db, subscription_id, kind, offset, anchor) -> bool:
    return bool(subscription_id and db.query(
        "SELECT 1 FROM subscription_reminder_skips WHERE subscription_id = $1 AND rule_type = $2 AND offset_days = $3 AND anchor_date = $4",
        [subscription_id, kind, offset, anchor]).rowcount)


def _queue_workspace(db, ws_row: dict, now: datetime) -> int:
    local = now.astimezone(ZoneInfo(ws_row["timezone"]))
    today, clock = local.date().isoformat(), local.strftime("%H:%M")
    earliest = max(add_days(today, -CATCH_UP_DAYS), str(ws_row["enabled_on"]))
    workspace_id, gap = ws_row["workspace_id"], ws_row["min_gap_hours"]
    _ensure_defaults(db, workspace_id)
    rules, defaults = _rules(db, workspace_id)
    consent = client_settings(db, workspace_id)
    company = _company(db, workspace_id)[0]
    days_off = work_calendar.load(db, workspace_id)
    targets = [("renewal", s, s["id"], None, s["expiry_date"]) for s in db.query(
        f"{_SUB_SQL} WHERE s.workspace_id = $1 AND s.status = 'active' AND s.expiry_date IS NOT NULL AND c.status = 'active' AND NOT {_RENEWED}", [workspace_id]).rows]
    targets += [("payment", i, i["subscription_id"], i["id"], i["due_date"]) for i in db.query(
        f"{_INVOICE_SQL} AND i.workspace_id = $1 AND i.status IN ('issued','partially_paid') AND c.status = 'active' "
        "AND s.status IS DISTINCT FROM 'suspended' ORDER BY i.due_date",
        [workspace_id]).rows]
    targets += [("document", d, d["subscription_id"], None, d["expiry_date"]) for d in db.query(
        f"{_DOCUMENT_SQL} AND d.workspace_id = $1 AND c.status = 'active'", [workspace_id]).rows]
    queued = 0
    paused = _paused(db, workspace_id)
    for kind, row, subscription_id, invoice_id, anchor in targets:
        rule = rules.get(row.get(f"{kind}_rule_id")) or defaults.get(kind)
        if not rule or clock < rule["send_time"]:
            continue
        due = [s for s in rule["steps"]["items"] if earliest <= _send_day(str(anchor), s["offsetDays"], rule["skip_weekends"], days_off) <= today]
        if not due:
            continue
        step = max(due, key=lambda s: s["offsetDays"])   # after a gap, only the latest one
        internal = step["recipients"] == "staff"   # our own team: the client's opt-out and message gap do not apply
        if kind != "document" and _skipped(db, subscription_id, kind, step["offsetDays"], anchor):
            continue
        if not internal and (subscription_id in paused or not client_email_allowed(db, row["client_id"], consent)):
            continue
        document_id = row["id"] if kind == "document" else None
        key = f"subrem:{document_id or invoice_id or subscription_id}:{kind}:{step['offsetDays']}:{anchor}"
        if db.query("SELECT 1 FROM client_notification_logs WHERE dedupe_key LIKE $1 LIMIT 1", [key + ":%"]).rowcount:
            continue
        if not internal and _recently_reminded(db, row["client_id"], gap):
            continue   # tried again on the next run, while it is inside the catch-up window
        make = {"renewal": lambda: _renewal_values(row, company, today), "payment": lambda: invoice_values(db, row, today),
                "document": lambda: _document_values(row, company, today)}
        if internal:
            to = [str(row["staff_email"]).lower()] if row["staff_email"] else []
        else:
            to = _recipients(db, row["client_id"], row["primary_email"], step["recipients"])
        queued += _queue(db, workspace_id=workspace_id, client_id=row["client_id"], code=step["template"],
                         message=render(db, workspace_id, step["template"], make[kind]()), recipients=to, key=key,
                         subscription_id=subscription_id, invoice_id=invoice_id, anchor=anchor,
                         audience="internal" if internal else "client", document_id=document_id)
    return queued + _queue_tasks(db, workspace_id, today, earliest, clock, defaults.get("task"), consent, company, gap)


def _paused(db, workspace_id) -> set:
    """Subscriptions whose client gets no automatic reminders. Our own team still gets theirs."""
    return {r["id"] for r in db.query("SELECT id FROM client_subscriptions WHERE workspace_id = $1 AND reminders_paused", [workspace_id]).rows}


def _queue_tasks(db, workspace_id, today: str, earliest: str, clock: str, rule: Optional[dict], consent: dict, company: str, gap: int) -> int:
    """Reminders before a visit or task. The client's copy follows their opt-out and the message gap; ours does not."""
    if not rule or clock < rule["send_time"]:
        return 0
    queued = 0
    days_off = work_calendar.load(db, workspace_id)
    paused = _paused(db, workspace_id)
    tasks = db.query(f"{_TASK_SQL} WHERE t.workspace_id = $1 AND t.status = ANY($2::text[]) AND s.status = 'active' AND c.status = 'active' "
                     "ORDER BY t.due_date", [workspace_id, list(_REMINDED_STATUSES)]).rows
    for task in tasks:
        anchor = str(task["due_date"])
        due = [s for s in rule["steps"]["items"] if earliest <= _send_day(anchor, s["offsetDays"], rule["skip_weekends"], days_off) <= today
               and (s["offsetDays"] > 0 or today <= anchor)]   # a "before" reminder is useless after the day
        if not due:
            continue
        step = max(due, key=lambda s: s["offsetDays"])
        who = step["recipients"]
        for audience in ("client", "internal"):
            if audience == "internal":
                if who not in ("staff", "both") or not task["staff_email"]:
                    continue
                code, to = "task_due_staff", [str(task["staff_email"]).lower()]
            else:
                if who == "staff" or task["subscription_id"] in paused or not client_email_allowed(db, task["client_id"], consent):
                    continue
                code, to = "task_due", _recipients(db, task["client_id"], task["primary_email"], "all" if who == "all" else "primary")
            key = f"subrem:{task['id']}:task-{audience}:{step['offsetDays']}:{anchor}"
            if db.query("SELECT 1 FROM client_notification_logs WHERE dedupe_key LIKE $1 LIMIT 1", [key + ":%"]).rowcount:
                continue
            if audience == "client" and _recently_reminded(db, task["client_id"], gap):
                continue
            queued += _queue(db, workspace_id=workspace_id, client_id=task["client_id"], code=code,
                             message=render(db, workspace_id, code, _task_values(task, company)), recipients=to, key=key,
                             subscription_id=task["subscription_id"], invoice_id=None, anchor=anchor, audience=audience, task_id=task["id"])
    return queued


def queue_visit_update(db, workspace_id, task_id, status: str) -> int:
    """Tells the client that a visit was confirmed or completed. Only while automatic reminders are switched on."""
    code = {"confirmed": "visit_scheduled", "done": "visit_done"}.get(status)
    if not code or not _settings(db, workspace_id)["enabled"]:
        return 0
    rows = db.query(f"{_TASK_SQL} WHERE t.workspace_id = $1 AND t.id = $2 AND t.kind = 'visit'", [workspace_id, task_id]).rows
    if not rows or rows[0]["client_status"] != "active" or not client_email_allowed(db, rows[0]["client_id"], client_settings(db, workspace_id)):
        return 0
    task = rows[0]
    return _queue(db, workspace_id=workspace_id, client_id=task["client_id"], code=code,
                  message=render(db, workspace_id, code, _task_values(task, _company(db, workspace_id)[0])),
                  recipients=_recipients(db, task["client_id"], task["primary_email"], "primary"),
                  key=f"visit:{task_id}:{status}:{task['due_date']}", subscription_id=task["subscription_id"], invoice_id=None,
                  anchor=task["due_date"], task_id=task_id)


def queue_due(now: Optional[datetime] = None, workspace_id=None) -> int:
    """Worker job. Safe to run as often as wanted: each reminder is queued once."""
    now = now or datetime.now(timezone.utc)
    rows = query("""SELECT st.workspace_id, st.enabled_on, st.min_gap_hours, w.timezone FROM subscription_reminder_settings st
                      JOIN workspaces w ON w.id = st.workspace_id
                     WHERE st.enabled AND w.status = 'active' AND w.type = 'company' AND ($1::uuid IS NULL OR w.id = $1)""", [workspace_id]).rows
    total = 0
    for r in rows:
        try:
            total += with_tx(lambda db, r=r: _queue_workspace(db, r, now))
        except Exception as e:  # noqa: BLE001  one workspace must not stop the others
            logger.warning("subscription reminders for workspace %s failed: %s", r["workspace_id"], e)
    return total


def send_now(ws, user, *, code: str, subscription_id=None, invoice_id=None) -> dict:
    """Staff send one reminder immediately. Works with automatic sending off; opt-outs still apply."""
    if code not in TEMPLATES or TEMPLATES[code][1] not in ("renewal", "payment"):
        raise bad_request("Choose a reminder message")
    kind = TEMPLATES[code][1]

    def run(db):
        today = today_in(ws.timezone)
        if kind == "renewal":
            rows = db.query(f"{_SUB_SQL} WHERE s.workspace_id = $1 AND s.id = $2", [ws.id, subscription_id]).rows if subscription_id else []
            if not rows:
                raise bad_request("Choose the subscription to remind about")
            row = rows[0]
            if row["status"] != "active" or not row["expiry_date"]:
                raise conflict("Only an active subscription with an expiry date can get this reminder")
            if db.query(f"SELECT 1 FROM client_subscriptions s WHERE s.id = $1 AND {_RENEWED}", [row["id"]]).rowcount:
                raise conflict("This subscription has already been renewed")
            values, anchor, sid, iid = _renewal_values(row, _company(db, ws.id)[0], today), row["expiry_date"], row["id"], None
        else:
            rows = db.query(f"{_INVOICE_SQL} AND i.workspace_id = $1 AND i.id = $2", [ws.id, invoice_id]).rows if invoice_id else []
            if not rows:
                raise bad_request("Choose the invoice to remind about")
            row = rows[0]
            if row["status"] not in ("issued", "partially_paid"):
                raise conflict("Only an unpaid issued invoice can get a payment reminder")
            values, anchor, sid, iid = invoice_values(db, row, today), row["due_date"], row["subscription_id"], row["id"]
        if row["client_status"] != "active":
            raise conflict("This client is inactive")
        if not client_email_allowed(db, row["client_id"], client_settings(db, ws.id)):
            raise conflict("Email to this client is switched off")
        to = _recipients(db, row["client_id"], row["primary_email"], "primary")
        if not to:
            raise conflict("This client has no email address to send to")
        _queue(db, workspace_id=ws.id, client_id=row["client_id"], code=code, message=render(db, ws.id, code, values), recipients=to,
               key=f"subrem-now:{uuid.uuid4()}", subscription_id=sid, invoice_id=iid, anchor=anchor, user_id=user.id)
        audit(db, workspace_id=ws.id, actor_id=user.id, action="subscription_reminders.sent_now", entity_type="client", entity_id=row["client_id"],
              metadata={"template": code, "recipients": to})
        return {"queued": len(to), "recipients": to}
    return with_tx(run)


def stop_reason(db, n: dict) -> Optional[str]:
    """Checked just before a queued reminder is sent."""
    if n["audience"] == "client" and not client_email_allowed(db, n["client_id"], client_settings(db, n["workspace_id"])):
        return "client email notifications are off"
    if n["origin"] == "schedule" and not _settings(db, n["workspace_id"])["enabled"]:
        return "automatic reminders are off"
    if n["origin"] == "schedule" and n["audience"] == "client" and db.query(
            "SELECT 1 FROM client_subscriptions WHERE id = $1 AND reminders_paused", [n.get("subscription_id")]).rowcount:
        return "reminders are paused for this subscription"
    if n.get("task_id"):
        task = db.query("SELECT t.status, t.due_date, s.status AS subscription_status FROM service_tasks t "
                        "JOIN client_subscriptions s ON s.id = t.subscription_id WHERE t.id = $1", [n["task_id"]]).rows
        wanted = {"visit_scheduled": ("confirmed",), "visit_done": ("done",)}.get(n["message_code"], _REMINDED_STATUSES)
        if not task or task[0]["status"] not in wanted or str(task[0]["due_date"]) != str(n["anchor_date"]):
            return "task changed"
        return "subscription not active" if n["message_code"] != "visit_done" and task[0]["subscription_status"] != "active" else None
    if n.get("document_id"):
        doc = db.query("SELECT expiry_date FROM client_documents WHERE id = $1 AND deleted_at IS NULL", [n["document_id"]]).rows
        return None if doc and str(doc[0]["expiry_date"]) == str(n["anchor_date"]) else "document changed or removed"
    if n.get("invoice_id"):
        if db.query("SELECT 1 FROM client_subscriptions WHERE id = $1 AND status = 'suspended'", [n.get("subscription_id")]).rowcount:
            return "subscription suspended"
        inv = db.query("SELECT status FROM invoices WHERE id = $1", [n["invoice_id"]]).rows
        return None if inv and inv[0]["status"] in ("issued", "partially_paid") else "invoice paid or cancelled"
    sub = db.query(f"SELECT s.status, s.expiry_date, {_RENEWED} AS renewed FROM client_subscriptions s WHERE s.id = $1",
                   [n.get("subscription_id")]).rows
    if not sub or sub[0]["status"] != "active":
        return "subscription not active"
    if sub[0]["renewed"]:
        return "subscription renewed"
    return None if str(sub[0]["expiry_date"]) == str(n["anchor_date"]) else "expiry date changed"


def email_attachment(db, n: dict) -> Optional[dict]:
    """A payment reminder carries its invoice PDF."""
    if not n.get("invoice_id"):
        return None
    from app.services import invoice_service
    inv = invoice_service._load(db, n["workspace_id"], n["invoice_id"])
    data = with_tx(lambda tx: invoice_service.pdf_for(tx, invoice_service._load(tx, n["workspace_id"], inv["id"])))
    return {"invoice": inv, "subject": n["subject"], "text": n["body_text"],
            "attachment": {"filename": invoice_service.pdf_filename(inv), "content": data, "mime": "application/pdf"}}


# ================================================================== one subscription, and the log
def for_subscription(ws, subscription_id) -> dict:
    rows = query(f"{_SUB_SQL.replace('SELECT s.id,', 'SELECT s.renewal_rule_id AS own_renewal, s.payment_rule_id AS own_payment, s.id,')} "
                 "WHERE s.workspace_id = $1 AND s.id = $2", [ws.id, subscription_id]).rows
    if not rows:
        raise not_found("Subscription not found")
    sub = rows[0]
    with_tx(lambda db: _ensure_defaults(db, ws.id))
    rules, defaults = _rules(pool, ws.id)
    today = today_in(ws.timezone)
    bills = query("""SELECT b.due_date, i.id AS invoice_id, i.invoice_number FROM billing_schedules b
                       LEFT JOIN invoice_items x ON x.billing_schedule_id = b.id AND NOT x.is_void
                       LEFT JOIN invoices i ON i.id = x.invoice_id
                      WHERE b.subscription_id = $1 AND b.status IN ('scheduled','invoiced') ORDER BY b.due_date""", [subscription_id]).rows
    renewed = query(f"SELECT 1 FROM client_subscriptions s WHERE s.id = $1 AND {_RENEWED}", [subscription_id]).rowcount
    anchors = [("renewal", sub["expiry_date"], None, None)] if sub["expiry_date"] and not renewed else []
    anchors += [("payment", b["due_date"], b["invoice_id"], b["invoice_number"]) for b in bills]
    upcoming = []
    days_off = work_calendar.load(pool, ws.id)
    if sub["status"] == "active":
        for kind, anchor, invoice_id, number in anchors:
            rule = rules.get(sub[f"{kind}_rule_id"]) or defaults.get(kind)
            for step in rule["steps"]["items"] if rule else []:
                day = _send_day(str(anchor), step["offsetDays"], rule["skip_weekends"], days_off)
                if day >= today:
                    upcoming.append({"type": kind, "sendDate": day, "anchorDate": anchor, "offsetDays": step["offsetDays"],
                                     "template": step["template"], "templateName": TEMPLATES[step["template"]][0], "invoiceId": invoice_id,
                                     "invoiceNumber": number, "needsInvoice": kind == "payment" and not number,
                                     "skipped": _skipped(pool, subscription_id, kind, step["offsetDays"], anchor)})
        task_rule = defaults.get("task")
        for task in query(f"{_TASK_SQL} WHERE t.subscription_id = $1 AND t.status = ANY($2::text[])", [subscription_id, list(_REMINDED_STATUSES)]).rows:
            for step in task_rule["steps"]["items"] if task_rule else []:
                day = _send_day(str(task["due_date"]), step["offsetDays"], task_rule["skip_weekends"], days_off)
                if day >= today:
                    upcoming.append({"type": "task", "sendDate": day, "anchorDate": task["due_date"], "offsetDays": step["offsetDays"],
                                     "template": step["template"], "templateName": f"{task['name']} reminder", "invoiceId": None,
                                     "invoiceNumber": None, "needsInvoice": False, "skipped": False, "taskId": task["id"]})
    upcoming.sort(key=lambda u: (u["sendDate"], u["type"]))
    return {"enabled": _settings(pool, ws.id)["enabled"], "renewalRuleId": sub["own_renewal"], "paymentRuleId": sub["own_payment"],
            "rules": [{"id": r["id"], "name": r["name"], "type": r["rule_type"]} for r in rules.values()], "upcoming": upcoming[:8]}


def set_skip(ws, user, subscription_id, body: dict) -> None:
    if not query("SELECT 1 FROM client_subscriptions WHERE id = $1 AND workspace_id = $2", [subscription_id, ws.id]).rowcount:
        raise not_found("Subscription not found")
    key = [subscription_id, body["type"], body["offsetDays"], body["anchorDate"]]
    if body["skipped"]:
        query("""INSERT INTO subscription_reminder_skips(subscription_id, rule_type, offset_days, anchor_date, created_by)
                 VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING""", [*key, user.id])
    else:
        query("DELETE FROM subscription_reminder_skips WHERE subscription_id = $1 AND rule_type = $2 AND offset_days = $3 AND anchor_date = $4", key)


def log(ws, f: dict):
    rows, meta = page_rows(
        """SELECT n.id, n.message_code, n.recipient_email, n.subject, n.status, n.origin, n.created_at, n.sent_at, n.last_error, c.company_name,
                  COUNT(*) OVER() AS total
             FROM client_notification_logs n JOIN clients c ON c.id = n.client_id
            WHERE n.workspace_id = $1 AND n.template IN ('subscription_reminder','renewal_confirmation','client_message','quotation') ORDER BY n.created_at DESC, n.id""",
        [ws.id], f["page"], f["pageSize"])
    return [{"id": r["id"], "clientName": r["company_name"], "recipient": r["recipient_email"], "subject": r["subject"],
             "templateName": TEMPLATES.get(r["message_code"], (r["message_code"],))[0], "status": r["status"], "automatic": r["origin"] == "schedule",
             "createdAt": r["created_at"], "sentAt": r["sent_at"], "error": r["last_error"]} for r in rows], meta
