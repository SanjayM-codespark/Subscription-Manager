"""Client dashboard, notification log, settings, reports (modules/clients/insight.js)."""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from app.core.errors import conflict, not_found
from app.database.session import pool, query, query_arrays, with_tx
from app.services.client_schedule import client_settings, normalize_days, replan_scope
from app.services.client_services_service import (SELECT, context, payment_dto, service_dto, term_dto)
from app.services.clients_common import cents, log_activity
from app.utils.dates import add_days, add_months, today_in
from app.utils.http import iso
from app.utils.pagination import like_pattern, page_rows


def _sum_by_currency(rows, key="amount"):
    return [{"currency": r["currency"], "amount": r[key]} for r in rows]


def _filter_sql(f: dict, params: list) -> str:
    """Filters shared by every dashboard figure: client, category, status, expiry range, assigned employee."""
    where = []

    def add(sql, v):
        params.append(v)
        where.append(sql.replace("?", f"${len(params)}"))

    if f.get("clientId"):
        add("client_id = ?", f["clientId"])
    if f.get("categoryId"):
        add("category_id = ?", f["categoryId"])
    if f.get("assignedUserId"):
        add("responsible_user_id = ?", f["assignedUserId"])
    if f.get("status"):
        add("display_status = ?", f["status"])
    if f.get("from_"):
        add("current_expiry_date >= ?", f["from_"])
    if f.get("to"):
        add("current_expiry_date <= ?", f["to"])
    return f" AND {' AND '.join(where)}" if where else ""


def notification_dto(r) -> dict:
    return {
        "id": r["id"], "number": r["seq_no"], "clientId": r["client_id"], "clientName": r.get("company_name"), "serviceId": r["service_id"],
        "serviceName": r.get("service_name"), "audience": r["audience"], "channel": r["channel"], "template": r["template"],
        "daysBefore": r["days_before"], "recipient": r["recipient_email"], "subject": r["subject"], "status": r["status"],
        "attempts": r["attempts"], "lastError": r["last_error"], "origin": r["origin"], "scheduledFor": r["scheduled_for"],
        "sentAt": r["sent_at"], "createdAt": r["created_at"],
    }


def dashboard(ws, f: dict) -> dict:
    c = context(ws)
    base = [ws.id, c["today"], c["soon"], c["tz"]]
    in7 = add_days(c["today"], 7)
    in30 = add_days(c["today"], 30)
    month_start = f"{c['today'][:7]}-01"
    next_month = add_months(month_start, 1)

    def in_service(cols: str, tail: str = ""):
        params = list(base)
        filters = _filter_sql(f, params)
        # server-made dates (never user input) are written into the SQL
        text_ = f"SELECT {cols} FROM ({SELECT}) x WHERE true{filters} {tail}".replace(":in7", f"'{in7}'::date").replace(":in30", f"'{in30}'::date")
        return query(text_, params)

    counts = in_service("""count(*) FILTER (WHERE status <> 'cancelled') AS active,
               count(*) FILTER (WHERE status <> 'cancelled' AND current_expiry_date = $2::date) AS due_today,
               count(*) FILTER (WHERE status <> 'cancelled' AND current_expiry_date >= $2::date AND current_expiry_date <= :in7) AS due7,
               count(*) FILTER (WHERE status <> 'cancelled' AND current_expiry_date >= $2::date AND current_expiry_date <= :in30) AS due30,
               count(*) FILTER (WHERE status <> 'cancelled' AND current_expiry_date < $2::date) AS overdue""")
    clients = query("SELECT count(*) AS total, count(*) FILTER (WHERE status = 'active') AS active FROM clients WHERE workspace_id = $1", [ws.id])
    upcoming_amt = in_service("currency, SUM(total_amount) AS amount", "AND status <> 'cancelled' AND current_expiry_date >= $2::date AND current_expiry_date <= :in30 GROUP BY currency ORDER BY currency")
    overdue_amt = in_service("currency, SUM(total_amount) AS amount", "AND status <> 'cancelled' AND current_expiry_date < $2::date GROUP BY currency ORDER BY currency")
    upcoming = in_service("*", "AND status <> 'cancelled' AND current_expiry_date >= $2::date ORDER BY current_expiry_date, seq_no LIMIT 8")
    overdue = in_service("*", "AND status <> 'cancelled' AND current_expiry_date < $2::date ORDER BY current_expiry_date, seq_no LIMIT 8")

    # Outstanding = renewals past their date and not renewed + the unpaid balance on terms that were only part paid.
    cid = f.get("clientId")
    partial = query(
        f"""SELECT t.currency, SUM(t.total_amount - pay.collected) AS amount
       FROM service_renewals t JOIN client_services s ON s.id = t.service_id
       JOIN LATERAL (SELECT COALESCE(SUM(p.amount), 0) AS collected FROM renewal_payments p WHERE p.service_renewal_id = t.id AND p.status IN ('paid','partially_paid')) pay ON true
      WHERE t.workspace_id = $1 AND s.status <> 'cancelled' AND t.status <> 'cancelled' AND pay.collected > 0 AND pay.collected < t.total_amount
        {'AND t.client_id = $2' if cid else ''} GROUP BY t.currency""", [ws.id, cid] if cid else [ws.id]).rows
    outstanding: dict[str, int] = {}
    for r in [*overdue_amt.rows, *partial]:
        outstanding[r["currency"]] = outstanding.get(r["currency"], 0) + cents(r["amount"])

    cl = " AND client_id = $2" if cid else ""
    clp = [ws.id, cid] if cid else [ws.id]
    n_ = len(clp)
    completed_month = query(
        f"SELECT count(*) AS c FROM service_renewals WHERE workspace_id = $1 AND term_no > 1 AND (created_at AT TIME ZONE ${n_ + 1})::date >= ${n_ + 2}::date AND (created_at AT TIME ZONE ${n_ + 1})::date < ${n_ + 3}::date{cl}",
        [*clp, ws.timezone, month_start, next_month])
    renewed = query(
        f"""SELECT t.*, s.name AS service_name, c.company_name, '0.00' AS collected, 0 AS payments FROM service_renewals t JOIN client_services s ON s.id = t.service_id JOIN clients c ON c.id = t.client_id
            WHERE t.workspace_id = $1 AND t.term_no > 1{cl.replace('client_id', 't.client_id')} ORDER BY t.created_at DESC LIMIT 8""", clp)
    payments = query(
        f"""SELECT p.*, c.company_name, s.name AS service_name, t.term_no, u.full_name AS recorded_name FROM renewal_payments p JOIN clients c ON c.id = p.client_id
             JOIN client_services s ON s.id = p.service_id JOIN service_renewals t ON t.id = p.service_renewal_id LEFT JOIN users u ON u.id = p.recorded_by
            WHERE p.workspace_id = $1{cl.replace('client_id', 'p.client_id')} ORDER BY p.created_at DESC, p.seq_no DESC LIMIT 8""", clp)
    notes = query(
        f"""SELECT n.*, c.company_name, s.name AS service_name FROM client_notification_logs n JOIN clients c ON c.id = n.client_id LEFT JOIN client_services s ON s.id = n.service_id
            WHERE n.workspace_id = $1{cl.replace('client_id', 'n.client_id')} ORDER BY n.created_at DESC, n.seq_no DESC LIMIT 8""", clp)
    summary = _client_summary(ws, c, f)

    n = counts.rows[0]
    return {
        "metrics": {
            "totalClients": int(clients.rows[0]["total"]), "activeClients": int(clients.rows[0]["active"]), "activeServices": int(n["active"]),
            "dueToday": int(n["due_today"]), "dueIn7Days": int(n["due7"]), "dueIn30Days": int(n["due30"]), "overdue": int(n["overdue"]),
            "renewedThisMonth": int(completed_month.rows[0]["c"]),
            "upcomingAmount": _sum_by_currency(upcoming_amt.rows),
            "outstandingAmount": [{"currency": cur, "amount": f"{v / 100:.2f}"} for cur, v in sorted(outstanding.items())],
        },
        "upcoming": [service_dto(r) for r in upcoming.rows],
        "overdue": [service_dto(r) for r in overdue.rows],
        "recentlyRenewed": [term_dto(r) for r in renewed.rows],
        "recentPayments": [payment_dto(r) for r in payments.rows],
        "recentNotifications": [notification_dto(r) for r in notes.rows],
        "clientSummary": summary,
    }


def _client_summary(ws, c, f) -> list:
    params = [ws.id, c["today"], c["soon"], c["tz"]]
    filters = _filter_sql(f, params)
    rows = query(
        f"""SELECT client_id, company_name, client_no, currency, count(*) FILTER (WHERE status <> 'cancelled') AS active,
            count(*) FILTER (WHERE status <> 'cancelled' AND current_expiry_date < $2::date) AS overdue,
            min(current_expiry_date) FILTER (WHERE status <> 'cancelled' AND current_expiry_date >= $2::date) AS next_expiry,
            SUM(total_amount) FILTER (WHERE status <> 'cancelled') AS amount
       FROM ({SELECT}) x WHERE true{filters} GROUP BY client_id, company_name, client_no, currency""", params).rows
    by_client: dict[Any, dict] = {}
    for r in rows:
        e = by_client.setdefault(r["client_id"], {"clientId": r["client_id"], "number": r["client_no"], "companyName": r["company_name"],
                                                  "services": 0, "overdue": 0, "nextExpiry": None, "renewalAmount": []})
        e["services"] += int(r["active"])
        e["overdue"] += int(r["overdue"])
        if r["next_expiry"] and (not e["nextExpiry"] or r["next_expiry"] < e["nextExpiry"]):
            e["nextExpiry"] = r["next_expiry"]
        if int(r["active"]):
            e["renewalAmount"].append({"currency": r["currency"], "amount": r["amount"]})
    out = [e for e in by_client.values() if e["services"] > 0]
    out.sort(key=lambda e: (-e["overdue"], str(e["nextExpiry"] or "9"), e["companyName"].casefold()))
    return out[:10]


# ------------------------------------------------------------- notification log
_NOTE_SORTS = {"created": "created_at", "status": "status", "client": "lower(company_name)", "number": "seq_no"}


def list_notifications(ws, user, can_see_all: bool, f: dict):
    if f["channel"] in ("push", "in_app"):
        # our own team's browser / in-app alerts live in the per-user table
        params: list = [ws.id, f["channel"]]
        where = []
        if not can_see_all:
            params.append(user.id)
            where.append(f"n.user_id = ${len(params)}")
        if f.get("status"):
            params.append(f["status"])
            where.append(f"n.status = ${len(params)}")
        if f.get("q"):
            params.append(like_pattern(f["q"]))
            where.append(f"(n.title ILIKE ${len(params)} OR u.full_name ILIKE ${len(params)})")
        rows, meta = page_rows(
            f"""SELECT n.*, u.full_name, u.email, row_number() OVER (ORDER BY n.created_at, n.id) AS display_no, COUNT(*) OVER() AS total
         FROM notifications n JOIN users u ON u.id = n.user_id
        WHERE n.workspace_id = $1 AND n.kind = 'client_reminder' AND n.channel = $2 {'AND ' + ' AND '.join(where) if where else ''}
        ORDER BY n.created_at DESC, n.id""", params, f["page"], f["pageSize"])
        return [{
            "id": r["id"], "number": r["display_no"], "clientId": None, "clientName": None, "serviceId": None, "serviceName": None,
            "audience": "internal", "channel": r["channel"], "template": "internal_alert", "daysBefore": None, "recipient": r["full_name"],
            "subject": r["title"], "status": r["status"], "attempts": r["attempts"], "lastError": r["last_error"], "origin": "schedule",
            "scheduledFor": r["scheduled_for"], "sentAt": r["sent_at"], "createdAt": r["created_at"],
        } for r in rows], meta
    params = [ws.id]
    where = []

    def add(sql, v):
        params.append(v)
        where.append(sql.replace("?", f"${len(params)}"))

    if f.get("audience"):
        add("audience = ?", f["audience"])
    if f.get("status"):
        add("status = ?", f["status"])
    if f.get("clientId"):
        add("client_id = ?", f["clientId"])
    if f.get("serviceId"):
        add("service_id = ?", f["serviceId"])
    if f.get("q"):
        params.append(like_pattern(f["q"]))
        n = len(params)
        where.append(f"(recipient_email ILIKE ${n} OR subject ILIKE ${n} OR company_name ILIKE ${n})")
    sql = (f"""SELECT *, COUNT(*) OVER() AS total FROM (
      SELECT n.*, c.company_name, s.name AS service_name FROM client_notification_logs n JOIN clients c ON c.id = n.client_id
        LEFT JOIN client_services s ON s.id = n.service_id WHERE n.workspace_id = $1) x {'WHERE ' + ' AND '.join(where) if where else ''}
     ORDER BY {_NOTE_SORTS[f['sort']]} {'ASC' if f['order'] == 'asc' else 'DESC'}, seq_no DESC""")
    rows, meta = page_rows(sql, params, f["page"], f["pageSize"])
    return [notification_dto(r) for r in rows], meta


def retry_notification(ws, user, id_) -> dict:
    def run(db):
        rows = db.query("SELECT * FROM client_notification_logs WHERE id = $1 AND workspace_id = $2 FOR UPDATE", [id_, ws.id]).rows
        if not rows:
            raise not_found("Notification not found")
        n = rows[0]
        if n["status"] not in ("failed", "skipped"):
            raise conflict("Only failed or skipped notifications can be retried")
        db.query("UPDATE client_notification_logs SET status = 'pending', attempts = 0, last_error = NULL, locked_at = NULL, next_attempt_at = now(), scheduled_for = now() WHERE id = $1", [id_])
        log_activity(db, workspace_id=ws.id, client_id=n["client_id"], service_id=n["service_id"], term_id=n["service_renewal_id"], actor_id=user.id,
                     action="notification.retried", details={"notificationId": id_})
        return {"retried": True}
    return with_tx(run)


# ------------------------------------------------------------------ settings
def get_settings(ws) -> dict:
    return client_settings(pool, ws.id)


def save_settings(ws, user, d: dict) -> dict:
    def run(db):
        db.query(
            """INSERT INTO client_settings(workspace_id, client_reminder_days, internal_reminder_days, internal_emails, notify_clients, notify_internal,
         expiring_soon_days, sender_name, email_signature, updated_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (workspace_id) DO UPDATE SET client_reminder_days = EXCLUDED.client_reminder_days, internal_reminder_days = EXCLUDED.internal_reminder_days,
         internal_emails = EXCLUDED.internal_emails, notify_clients = EXCLUDED.notify_clients, notify_internal = EXCLUDED.notify_internal,
         expiring_soon_days = EXCLUDED.expiring_soon_days, sender_name = EXCLUDED.sender_name, email_signature = EXCLUDED.email_signature,
         updated_by = EXCLUDED.updated_by, updated_at = now()""",
            [ws.id, normalize_days(d["clientReminderDays"]), normalize_days(d["internalReminderDays"]), d["internalEmails"], d["notifyClients"],
             d["notifyInternal"], d["expiringSoonDays"], d.get("senderName"), d.get("emailSignature"), user.id])
        log_activity(db, workspace_id=ws.id, actor_id=user.id, action="settings.reminders_changed",
                     details={"clientReminderDays": d["clientReminderDays"], "internalReminderDays": d["internalReminderDays"]})
        # new intervals and recipients apply to everything not yet sent
        replan_scope(db, ws.id)
        return client_settings(db, ws.id)
    return with_tx(run)


# -------------------------------------------------------------------- reports
def _map(client, category, currency, assigned, date):
    return {"client": client, "category": category, "currency": currency, "assigned": assigned, "date": date}


_SVC_MAP = _map("s.client_id", "s.category_id", "s.currency", "s.responsible_user_id", "s.current_expiry_date")
_PAY_MAP = _map("p.client_id", "s.category_id", "p.currency", "s.responsible_user_id", "p.payment_date")

REPORTS: dict[str, dict] = {
    "client_wise": {
        "title": "Client-wise renewals",
        "columns": ["Client", "Services", "Active services", "Next expiry", "Overdue", "Renewal value", "Currency"],
        "build": lambda f, today, ws: {
            "sql": """SELECT c.company_name, count(s.id), count(s.id) FILTER (WHERE s.status <> 'cancelled'),
                   min(s.current_expiry_date) FILTER (WHERE s.status <> 'cancelled' AND s.current_expiry_date >= $2::date),
                   count(s.id) FILTER (WHERE s.status <> 'cancelled' AND s.current_expiry_date < $2::date),
                   SUM(s.total_amount) FILTER (WHERE s.status <> 'cancelled'), s.currency
              FROM clients c JOIN client_services s ON s.client_id = c.id
             WHERE c.workspace_id = $1 {{filters}} GROUP BY c.company_name, s.currency ORDER BY lower(c.company_name), s.currency""",
            "params": [ws.id, today], "map": _map("c.id", "s.category_id", "s.currency", "s.responsible_user_id", "s.current_expiry_date")},
    },
    "service_wise": {
        "title": "Service-wise renewals",
        "columns": ["Service category", "Services", "Active", "Due in 30 days", "Overdue", "Renewal value", "Currency"],
        "build": lambda f, today, ws: {
            "sql": """SELECT COALESCE(cat.name, 'Uncategorised'), count(*), count(*) FILTER (WHERE s.status <> 'cancelled'),
                   count(*) FILTER (WHERE s.status <> 'cancelled' AND s.current_expiry_date BETWEEN $2::date AND $3::date),
                   count(*) FILTER (WHERE s.status <> 'cancelled' AND s.current_expiry_date < $2::date),
                   SUM(s.total_amount) FILTER (WHERE s.status <> 'cancelled'), s.currency
              FROM client_services s LEFT JOIN service_categories cat ON cat.id = s.category_id
             WHERE s.workspace_id = $1 {{filters}} GROUP BY 1, s.currency ORDER BY 1, s.currency""",
            "params": [ws.id, today, add_days(today, 30)], "map": _SVC_MAP},
    },
    "upcoming": {
        "title": "Upcoming renewals",
        "columns": ["Client", "Service", "Category", "Domain", "Expiry date", "Days left", "Amount", "Currency", "Responsible", "Client email"],
        "build": lambda f, today, ws: {
            "sql": """SELECT c.company_name, s.name, cat.name, s.domain_name, s.current_expiry_date, (s.current_expiry_date - $2::date), s.total_amount, s.currency, u.full_name, c.primary_email
              FROM client_services s JOIN clients c ON c.id = s.client_id LEFT JOIN service_categories cat ON cat.id = s.category_id LEFT JOIN users u ON u.id = s.responsible_user_id
             WHERE s.workspace_id = $1 AND s.status <> 'cancelled' AND s.current_expiry_date >= $2::date {{filters}} ORDER BY s.current_expiry_date, lower(c.company_name)""",
            "params": [ws.id, today], "map": _SVC_MAP},
    },
    "overdue": {
        "title": "Overdue renewals",
        "columns": ["Client", "Service", "Category", "Domain", "Expiry date", "Days overdue", "Amount", "Currency", "Responsible", "Client email"],
        "build": lambda f, today, ws: {
            "sql": """SELECT c.company_name, s.name, cat.name, s.domain_name, s.current_expiry_date, ($2::date - s.current_expiry_date), s.total_amount, s.currency, u.full_name, c.primary_email
              FROM client_services s JOIN clients c ON c.id = s.client_id LEFT JOIN service_categories cat ON cat.id = s.category_id LEFT JOIN users u ON u.id = s.responsible_user_id
             WHERE s.workspace_id = $1 AND s.status <> 'cancelled' AND s.current_expiry_date < $2::date {{filters}} ORDER BY s.current_expiry_date, lower(c.company_name)""",
            "params": [ws.id, today], "map": _SVC_MAP},
    },
    "monthly_revenue": {
        "title": "Monthly renewal revenue",
        "columns": ["Month", "Payments", "Collected", "Currency"],
        "build": lambda f, today, ws: {
            "sql": """SELECT to_char(p.payment_date, 'YYYY-MM'), count(*), SUM(p.amount), p.currency FROM renewal_payments p JOIN client_services s ON s.id = p.service_id
             WHERE p.workspace_id = $1 AND p.status IN ('paid','partially_paid') {{filters}} GROUP BY 1, p.currency ORDER BY 1 DESC, p.currency""",
            "params": [ws.id], "map": _PAY_MAP, "defaultFrom": add_months(f"{today[:7]}-01", -11)},
    },
    "yearly_revenue": {
        "title": "Yearly renewal revenue",
        "columns": ["Year", "Payments", "Collected", "Currency"],
        "build": lambda f, today, ws: {
            "sql": """SELECT to_char(p.payment_date, 'YYYY'), count(*), SUM(p.amount), p.currency FROM renewal_payments p JOIN client_services s ON s.id = p.service_id
             WHERE p.workspace_id = $1 AND p.status IN ('paid','partially_paid') {{filters}} GROUP BY 1, p.currency ORDER BY 1 DESC, p.currency""",
            "params": [ws.id], "map": _PAY_MAP},
    },
    "payment_collection": {
        "title": "Payment collection",
        "columns": ["Payment date", "Client", "Service", "Amount", "Currency", "Method", "Reference", "Invoice", "Status", "Recorded by"],
        "build": lambda f, today, ws: {
            "sql": """SELECT p.payment_date, c.company_name, s.name, p.amount, p.currency, p.method, p.transaction_ref, p.invoice_number, p.status, u.full_name
              FROM renewal_payments p JOIN clients c ON c.id = p.client_id JOIN client_services s ON s.id = p.service_id LEFT JOIN users u ON u.id = p.recorded_by
             WHERE p.workspace_id = $1 {{filters}} ORDER BY p.payment_date DESC, p.seq_no DESC""",
            "params": [ws.id], "map": _PAY_MAP},
    },
    "client_history": {
        "title": "Client renewal history",
        "columns": ["Client", "Service", "Term", "Start date", "Expiry date", "Amount", "Collected", "Balance", "Currency", "Status"],
        "build": lambda f, today, ws: {
            "sql": """SELECT c.company_name, s.name, t.term_no, t.period_start, t.period_end, t.total_amount, COALESCE(pay.collected, 0), t.total_amount - COALESCE(pay.collected, 0), t.currency,
                   CASE t.status WHEN 'current' THEN 'Current' WHEN 'renewed' THEN 'Renewed' ELSE 'Cancelled' END
              FROM service_renewals t JOIN client_services s ON s.id = t.service_id JOIN clients c ON c.id = t.client_id
              LEFT JOIN LATERAL (SELECT SUM(p.amount) AS collected FROM renewal_payments p WHERE p.service_renewal_id = t.id AND p.status IN ('paid','partially_paid')) pay ON true
             WHERE t.workspace_id = $1 {{filters}} ORDER BY lower(c.company_name), s.name, t.term_no DESC""",
            "params": [ws.id], "map": _map("t.client_id", "s.category_id", "t.currency", "s.responsible_user_id", "t.period_end")},
    },
}


def report_catalog() -> list:
    return [{"type": t, "title": d["title"]} for t, d in REPORTS.items()]


def _cell(v):
    return iso(v) if isinstance(v, datetime) else v


def run_report(ws, type_: str, f: dict) -> dict:
    d = REPORTS[type_]
    today = today_in(ws.timezone)
    spec = d["build"](f, today, ws)
    params = list(spec["params"])
    clauses: list[str] = []

    def add(col, op, v):
        params.append(v)
        clauses.append(f"{col} {op} ${len(params)}")

    m = spec["map"]
    if f.get("clientId"):
        add(m["client"], "=", f["clientId"])
    if f.get("categoryId"):
        add(m["category"], "=", f["categoryId"])
    if f.get("currency"):
        add(m["currency"], "=", f["currency"])
    if f.get("assignedUserId"):
        add(m["assigned"], "=", f["assignedUserId"])
    from_ = f.get("from_") or spec.get("defaultFrom")
    if from_:
        add(m["date"], ">=", from_)
    if f.get("to"):
        add(m["date"], "<=", f["to"])
    sql = spec["sql"].replace("{{filters}}", f"AND {' AND '.join(clauses)}" if clauses else "")
    rows = query_arrays(sql, params)
    filters = {("from" if k == "from_" else k): v for k, v in f.items() if v is not None}
    if from_:
        filters["from"] = from_
    return {"type": type_, "title": d["title"], "generatedAt": iso(datetime.now(timezone.utc)), "filters": filters,
            "columns": d["columns"], "rows": [[_cell(v) for v in r] for r in rows]}
