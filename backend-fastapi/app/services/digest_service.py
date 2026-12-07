"""The daily digest to staff and managers (scope 4.10.13): expiring soon, overdue, tasks and failed emails.

Owners, admins and managers get the whole company; Staff get only their own records. A person who switched email off for
the company gets none, and no email is sent on a day with nothing to report.
"""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Optional
from zoneinfo import ZoneInfo

from app.core.config import env
from app.core.errors import conflict
from app.core.logging import logger
from app.database.session import pool, query
from app.notifications.client_email_templates import format_amount, long_date, text_to_html
from app.notifications.mailer import send_mail
from app.services.audit import audit
from app.services.client_subscription_service import LIVE_RENEWAL
from app.services.own_records import client_clause, subscription_clause
from app.utils.dates import add_days, today_in

ROLES = ("owner", "admin", "manager", "staff")
SOON_DAYS = 30
SHOWN = 10
MAX_ATTEMPTS = 3


def get_settings(ws) -> dict:
    rows = query("SELECT enabled, send_time FROM digest_settings WHERE workspace_id = $1", [ws.id]).rows
    return {"enabled": rows[0]["enabled"], "sendTime": rows[0]["send_time"]} if rows else {"enabled": False, "sendTime": "08:30"}


def save_settings(ws, user, enabled: bool, send_time: str) -> dict:
    query("""INSERT INTO digest_settings(workspace_id, enabled, send_time, updated_by) VALUES ($1,$2,$3,$4)
             ON CONFLICT (workspace_id) DO UPDATE SET enabled = EXCLUDED.enabled, send_time = EXCLUDED.send_time,
             updated_by = EXCLUDED.updated_by, updated_at = now()""", [ws.id, enabled, send_time, user.id])
    audit(None, workspace_id=ws.id, actor_id=user.id, action="daily_digest.settings", entity_type="workspace", entity_id=ws.id,
          metadata={"enabled": enabled, "time": send_time})
    return get_settings(ws)


def sections(workspace_id, today: str, own: Optional[str]) -> list:
    """[(heading, [lines])], only the headings that have something. `own` limits to one Staff member's records."""
    def only(clause: str) -> str:
        return f" AND ($3::uuid IS NULL OR {clause})"

    expiring = query(
        f"""SELECT c.company_name, v.name AS service_name, s.seq_no, s.expiry_date
              FROM client_subscriptions s JOIN clients c ON c.id = s.client_id JOIN services v ON v.id = s.service_id
             WHERE s.workspace_id = $1 AND s.status = 'active' AND s.expiry_date >= $2::date AND s.expiry_date <= $4::date
               AND NOT EXISTS (SELECT 1 FROM client_subscriptions n WHERE n.renewed_from_id = s.id AND {LIVE_RENEWAL})
               {only(subscription_clause('s', 3))}
             ORDER BY s.expiry_date, s.seq_no""", [workspace_id, today, own, add_days(today, SOON_DAYS)]).rows
    overdue = query(
        f"""SELECT c.company_name, i.invoice_number, i.due_date, i.currency, i.grand_total - i.amount_paid AS balance
              FROM invoices i JOIN clients c ON c.id = i.client_id
             WHERE i.workspace_id = $1 AND i.status IN ('issued','partially_paid') AND i.due_date < $2::date {only(client_clause('c', 3))}
             ORDER BY i.due_date, i.invoice_number""", [workspace_id, today, own]).rows
    tasks = query(
        f"""SELECT t.name, t.due_date, c.company_name, u.full_name
              FROM service_tasks t JOIN client_subscriptions s ON s.id = t.subscription_id JOIN clients c ON c.id = s.client_id
              LEFT JOIN users u ON u.id = t.assigned_user_id
             WHERE t.workspace_id = $1 AND t.status IN ('scheduled','confirmed','in_progress','rescheduled') AND t.due_date <= $2::date
               {only(f"(t.assigned_user_id = $3 OR {subscription_clause('s', 3)})")}
             ORDER BY t.due_date, lower(c.company_name)""", [workspace_id, today, own]).rows
    failed = query(
        f"""SELECT c.company_name, n.recipient_email, n.subject
              FROM client_notification_logs n JOIN clients c ON c.id = n.client_id
             WHERE n.workspace_id = $1 AND n.status = 'failed' AND n.created_at > $2::date - 1 {only(client_clause('c', 3))}
             ORDER BY n.created_at DESC""", [workspace_id, today, own]).rows

    found = (
        (f"Expiring in the next {SOON_DAYS} days", [f"{r['company_name']}: {r['service_name']} (SUB-{int(r['seq_no']):04d}) on "
                                                    f"{long_date(r['expiry_date'])}" for r in expiring]),
        ("Overdue invoices", [f"{r['company_name']}: {r['invoice_number']}, {format_amount(r['balance'], r['currency'])}, due "
                              f"{long_date(r['due_date'])}" for r in overdue]),
        ("Tasks today", [f"{r['company_name']}: {r['name']} ({r['full_name'] or 'not assigned'})" for r in tasks if r["due_date"] == today]),
        ("Overdue tasks", [f"{r['company_name']}: {r['name']}, {long_date(r['due_date'])} ({r['full_name'] or 'not assigned'})"
                           for r in tasks if r["due_date"] < today]),
        ("Emails that failed", [f"{r['company_name']}: {r['subject']} to {r['recipient_email']}" for r in failed]),
    )
    return [(title, lines) for title, lines in found if lines]


def message(company: str, today: str, found: list) -> dict:
    parts = [f"Summary for {long_date(today)}."]
    for title, lines in found:
        shown = [f"- {x}" for x in lines[:SHOWN]]
        if len(lines) > SHOWN:
            shown.append(f"- and {len(lines) - SHOWN} more")
        parts += [f"{title} ({len(lines)})", "\n".join(shown)]
    parts.append(f"Open the system: {env.APP_URL}")
    return {"subject": f"Daily summary: {company}, {long_date(today)}"[:300], "text": "\n\n".join(parts)}


def _deliver(to: str, mail: dict) -> None:
    res = send_mail(to=to, subject=mail["subject"], text=mail["text"], html=text_to_html(mail["subject"], mail["text"], None))
    if res.get("delivered") is False:
        raise conflict("Email sending is not set up on this server")


def send_to_me(ws, user) -> dict:
    """Today's digest, now, only to the person asking."""
    today = today_in(ws.timezone)
    found = sections(ws.id, today, user.id if ws.role == "staff" else None)
    if not found:
        return {"sent": False, "sentTo": user.email}
    _deliver(user.email, message(ws.name, today, found))
    return {"sent": True, "sentTo": user.email}


def send_due(now: Optional[datetime] = None, workspace_id=None) -> int:
    """Worker job. Each person gets at most one digest a day; a failed send is tried again, up to three times."""
    now = now or datetime.now(timezone.utc)
    companies = query("""SELECT w.id, w.name, w.timezone, d.send_time FROM digest_settings d JOIN workspaces w ON w.id = d.workspace_id
                          WHERE d.enabled AND w.status = 'active' AND w.type = 'company' AND ($1::uuid IS NULL OR w.id = $1)""",
                      [workspace_id]).rows
    sent = 0
    for w in companies:
        local = now.astimezone(ZoneInfo(w["timezone"]))
        today = local.date().isoformat()
        if local.strftime("%H:%M") < w["send_time"]:
            continue
        people = query("""SELECT u.id, u.email, m.role FROM workspace_members m JOIN users u ON u.id = m.user_id
                            LEFT JOIN notification_preferences p ON p.workspace_id = m.workspace_id AND p.user_id = m.user_id
                           WHERE m.workspace_id = $1 AND m.status = 'active' AND m.role = ANY($2::text[])
                             AND COALESCE(p.email_enabled, true)""", [w["id"], list(ROLES)]).rows
        for person in people:
            key = [w["id"], person["id"], today]
            claimed = pool.query(
                """INSERT INTO digest_sends(workspace_id, user_id, day, status) VALUES ($1,$2,$3,'sending')
                   ON CONFLICT (workspace_id, user_id, day) DO UPDATE SET status = 'sending', attempts = digest_sends.attempts + 1,
                     updated_at = now() WHERE digest_sends.status = 'failed' AND digest_sends.attempts < $4""",
                [*key, MAX_ATTEMPTS]).rowcount
            if not claimed:
                continue
            status, error = "sent", None
            try:
                found = sections(w["id"], today, person["id"] if person["role"] == "staff" else None)
                if found:
                    _deliver(person["email"], message(w["name"], today, found))
                    sent += 1
                else:
                    status = "nothing"
            except Exception as e:  # noqa: BLE001  one address must not stop the others
                status, error = "failed", str(e)[:500]
                logger.warning("daily digest for user %s failed: %s", person["id"], e)
            query("UPDATE digest_sends SET status = $4, error = $5, updated_at = now() WHERE workspace_id = $1 AND user_id = $2 AND day = $3",
                  [*key, status, error])
    return sent
