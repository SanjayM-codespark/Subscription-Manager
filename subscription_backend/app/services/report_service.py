"""Workspace dashboard + reports + CSV (modules/reports/service.js)."""
from __future__ import annotations

import re
from datetime import datetime, timezone

from app.core.errors import bad_request
from app.database.session import query, query_arrays
from app.services.entitlements import BASIC_REPORTS
from app.utils.dates import add_days, add_months, today_in
from app.utils.http import iso


def _money(rows, key="amount"):
    """[{currency, amount}] grouped rows; amounts are decimal strings and never summed across currencies."""
    return [{"currency": r["currency"], "amount": r[key]} for r in rows]


def dashboard(ws, user_id) -> dict:
    """Server-side dashboard aggregation, scoped to one workspace."""
    today = today_in(ws.timezone)
    month_start = f"{today[:7]}-01"
    next_month = add_months(month_start, 1)
    in7 = add_days(today, 7)
    in30 = add_days(today, 30)
    w = ws.id
    # open = active renewal whose current period has started (i.e. not already renewed ahead)
    OPEN = """FROM renewals r JOIN renewal_periods cp ON cp.renewal_id = r.id AND cp.status = 'current'
     WHERE r.workspace_id = $1 AND r.status = 'active' AND cp.period_start <= $2::date"""

    counts = query(
        f"""SELECT (SELECT count(*) FROM renewals WHERE workspace_id = $1 AND status = 'active') AS active,
              count(*) FILTER (WHERE r.expiry_date >= $2 AND r.expiry_date <= $3) AS exp7,
              count(*) FILTER (WHERE r.expiry_date >= $2 AND r.expiry_date <= $4) AS exp30,
              count(*) FILTER (WHERE r.expiry_date < $2) AS expired
         {OPEN}""", [w, today, in7, in30])
    upcoming_cost = query(f"SELECT r.currency, SUM(r.expected_cost) AS amount {OPEN} AND r.expiry_date >= $3 AND r.expiry_date <= $4 GROUP BY r.currency ORDER BY r.currency",
                          [w, today, today, in30])
    completed_month = query(
        """SELECT count(*) AS c FROM renewal_periods WHERE workspace_id = $1 AND status = 'completed'
          AND (completed_at AT TIME ZONE $2)::date >= $3 AND (completed_at AT TIME ZONE $2)::date < $4""",
        [w, ws.timezone, month_start, next_month])
    payments_month = query(
        """SELECT currency, SUM(amount) AS amount FROM payments WHERE workspace_id = $1 AND status = 'confirmed'
          AND payment_date >= $2 AND payment_date < $3 GROUP BY currency ORDER BY currency""", [w, month_start, next_month])

    by_month = query(
        """SELECT to_char(r.expiry_date, 'YYYY-MM') AS month, count(*) AS count FROM renewals r
         JOIN renewal_periods cp ON cp.renewal_id = r.id AND cp.status = 'current'
        WHERE r.workspace_id = $1 AND r.status = 'active' AND r.expiry_date >= $2 AND r.expiry_date < $3 GROUP BY 1 ORDER BY 1""",
        [w, today, add_months(month_start, 12)])
    by_category = query(
        """SELECT COALESCE(c.name, 'Uncategorised') AS category, count(*) AS count FROM renewals r
         LEFT JOIN categories c ON c.id = r.category_id WHERE r.workspace_id = $1 AND r.status = 'active' GROUP BY 1 ORDER BY 2 DESC, 1""", [w])
    paid_by_month = query(
        """SELECT to_char(payment_date, 'YYYY-MM') AS month, currency, SUM(amount) AS amount FROM payments
        WHERE workspace_id = $1 AND status = 'confirmed' AND payment_date >= $2 GROUP BY 1, 2 ORDER BY 1, 2""", [w, add_months(month_start, -11)])
    renewed_by_month = query(
        """SELECT to_char(completed_at AT TIME ZONE $2, 'YYYY-MM') AS month, count(*) AS count FROM renewal_periods
        WHERE workspace_id = $1 AND status = 'completed' AND (completed_at AT TIME ZONE $2)::date >= $3 GROUP BY 1 ORDER BY 1""",
        [w, ws.timezone, add_months(month_start, -5)])
    expired_by_month = query(
        f"SELECT to_char(r.expiry_date, 'YYYY-MM') AS month, count(*) AS count {OPEN} AND r.expiry_date < $2 AND r.expiry_date >= $3 GROUP BY 1 ORDER BY 1",
        [w, today, add_months(month_start, -5)])

    upcoming = query(f"SELECT r.id, r.name, r.vendor, r.expiry_date, r.expected_cost, r.currency {OPEN} AND r.expiry_date >= $2 ORDER BY r.expiry_date, r.name LIMIT 5", [w, today])
    expired = query(f"SELECT r.id, r.name, r.vendor, r.expiry_date, r.expected_cost, r.currency {OPEN} AND r.expiry_date < $2 ORDER BY r.expiry_date DESC LIMIT 5", [w, today])
    completed = query(
        """SELECT p.id, p.renewal_id, r.name, p.period_start, p.period_end, p.completed_at, p.cost, p.currency FROM renewal_periods p
         JOIN renewals r ON r.id = p.renewal_id WHERE p.workspace_id = $1 AND p.status = 'completed' ORDER BY p.completed_at DESC LIMIT 5""", [w])
    payments = query(
        """SELECT p.id, p.renewal_id, r.name, p.amount, p.currency, p.payment_date, p.method FROM payments p
         JOIN renewals r ON r.id = p.renewal_id WHERE p.workspace_id = $1 AND p.status = 'confirmed' ORDER BY p.payment_date DESC, p.created_at DESC LIMIT 5""", [w])
    notes = query(
        """SELECT id, title, body, link, kind, scheduled_for, read_at FROM notifications
        WHERE workspace_id = $1 AND user_id = $2 AND channel = 'in_app' AND status IN ('pending','processing','sent') AND scheduled_for <= now()
        ORDER BY scheduled_for DESC LIMIT 5""", [w, user_id])

    c = counts.rows[0]
    months: dict[str, list] = {}
    for r in paid_by_month.rows:
        months.setdefault(r["month"], []).append({"currency": r["currency"], "amount": r["amount"]})
    return {
        "asOf": today, "timezone": ws.timezone,
        "definitions": {
            "upcomingCost": "Expected cost of open periods expiring in the next 30 days",
            "paymentsThisMonth": "Confirmed payments recorded with a payment date in the current month",
            "monthlyCost": "Confirmed payments recorded, by payment month",
        },
        "summary": {
            "activeRenewals": int(c["active"]), "expiring7": int(c["exp7"]), "expiring30": int(c["exp30"]), "expired": int(c["expired"]),
            "completedThisMonth": int(completed_month.rows[0]["c"]),
            "upcomingCost": _money(upcoming_cost.rows), "paymentsThisMonth": _money(payments_month.rows),
        },
        "charts": {
            "upcomingByMonth": [{"month": r["month"], "count": int(r["count"])} for r in by_month.rows],
            "byCategory": [{"category": r["category"], "count": int(r["count"])} for r in by_category.rows],
            "monthlyCost": [{"month": m, "amounts": a} for m, a in months.items()],
            "renewedVsExpired": {
                "renewed": [{"month": r["month"], "count": int(r["count"])} for r in renewed_by_month.rows],
                "expired": [{"month": r["month"], "count": int(r["count"])} for r in expired_by_month.rows],
            },
        },
        "lists": {"nextUpcoming": upcoming.rows, "recentlyExpired": expired.rows, "recentlyCompleted": completed.rows,
                  "recentPayments": payments.rows, "recentNotifications": notes.rows},
    }


# --------------------------------------------------------------------- reports
REPORTS: dict[str, dict] = {
    "upcoming": {
        "title": "Upcoming renewals",
        "columns": ["Name", "Vendor", "Category", "Assigned to", "Expiry date", "Days left", "Expected cost", "Currency", "Auto-renew"],
        "build": lambda f, today, tz: {
            "sql": """SELECT r.name, r.vendor, c.name AS category, u.full_name AS assigned, r.expiry_date, (r.expiry_date - $2::date) AS days_left,
                   r.expected_cost, r.currency, r.auto_renew
              FROM renewals r JOIN renewal_periods cp ON cp.renewal_id = r.id AND cp.status = 'current'
              LEFT JOIN categories c ON c.id = r.category_id LEFT JOIN users u ON u.id = r.assigned_user_id
             WHERE r.workspace_id = $1 AND r.status = 'active' AND r.expiry_date >= $2 AND cp.period_start <= $2::date""",
            "params": [f["workspaceId"], today], "dateCol": "r.expiry_date", "cat": "r.category_id", "assigned": "r.assigned_user_id",
            "cur": "r.currency", "status": None, "order": "r.expiry_date, r.name"},
    },
    "expired": {
        "title": "Expired renewals",
        "columns": ["Name", "Vendor", "Category", "Assigned to", "Expiry date", "Days overdue", "Expected cost", "Currency"],
        "build": lambda f, today, tz: {
            "sql": """SELECT r.name, r.vendor, c.name AS category, u.full_name AS assigned, r.expiry_date, ($2::date - r.expiry_date) AS days_overdue,
                   r.expected_cost, r.currency
              FROM renewals r JOIN renewal_periods cp ON cp.renewal_id = r.id AND cp.status = 'current'
              LEFT JOIN categories c ON c.id = r.category_id LEFT JOIN users u ON u.id = r.assigned_user_id
             WHERE r.workspace_id = $1 AND r.status = 'active' AND r.expiry_date < $2 AND cp.period_start <= $2::date""",
            "params": [f["workspaceId"], today], "dateCol": "r.expiry_date", "cat": "r.category_id", "assigned": "r.assigned_user_id",
            "cur": "r.currency", "status": None, "order": "r.expiry_date DESC"},
    },
    "history": {
        "title": "Renewal history",
        "statuses": ["current", "completed", "lapsed", "cancelled"],  # period status
        "columns": ["Renewal", "Category", "Period start", "Period end", "Period status", "Cost", "Currency", "Paid", "Completed at"],
        "build": lambda f, today, tz: {
            "sql": """SELECT r.name, c.name AS category, p.period_start, p.period_end, p.status, p.cost, p.currency,
                   COALESCE((SELECT SUM(pay.amount) FROM payments pay WHERE pay.renewal_period_id = p.id AND pay.status = 'confirmed'), 0) AS paid,
                   p.completed_at
              FROM renewal_periods p JOIN renewals r ON r.id = p.renewal_id LEFT JOIN categories c ON c.id = r.category_id
             WHERE p.workspace_id = $1""",
            "params": [f["workspaceId"]], "dateCol": "p.period_end", "cat": "r.category_id", "assigned": "r.assigned_user_id",
            "cur": "p.currency", "status": "p.status", "order": "p.period_end DESC, r.name"},
    },
    "payments-monthly": {
        "title": "Monthly payments",
        "columns": ["Month", "Currency", "Payments", "Total"],
        "build": lambda f, today, tz: {
            "sql": """SELECT to_char(p.payment_date, 'YYYY-MM') AS month, p.currency, count(*) AS payments, SUM(p.amount) AS total
              FROM payments p JOIN renewals r ON r.id = p.renewal_id WHERE p.workspace_id = $1 AND p.status = 'confirmed'""",
            "params": [f["workspaceId"]], "dateCol": "p.payment_date", "cat": "r.category_id", "assigned": "r.assigned_user_id",
            "cur": "p.currency", "status": None, "group": "GROUP BY 1, 2", "order": "1 DESC, 2"},
    },
    "cost-by-category": {
        "title": "Cost by category",
        "statuses": ["active", "cancelled", "archived"],  # renewal status
        "columns": ["Category", "Currency", "Renewals", "Expected cost", "Paid"],
        "build": lambda f, today, tz: {
            "sql": """SELECT COALESCE(c.name, 'Uncategorised') AS category, r.currency, count(*) AS renewals, SUM(r.expected_cost) AS expected,
                   COALESCE(SUM((SELECT SUM(pay.amount) FROM payments pay WHERE pay.renewal_id = r.id AND pay.status = 'confirmed')), 0) AS paid
              FROM renewals r LEFT JOIN categories c ON c.id = r.category_id WHERE r.workspace_id = $1""",
            "params": [f["workspaceId"]], "dateCol": "r.expiry_date", "cat": "r.category_id", "assigned": "r.assigned_user_id",
            "cur": "r.currency", "status": "r.status", "group": "GROUP BY 1, 2", "order": "1, 2"},
    },
    "completions": {
        "title": "Renewal completions",
        "columns": ["Renewal", "Category", "Period end", "Completed at", "Cost", "Currency", "Completed on time"],
        "build": lambda f, today, tz: {
            "sql": f"""SELECT r.name, c.name AS category, p.period_end, p.completed_at, p.cost, p.currency,
                   ((p.completed_at AT TIME ZONE '{tz.replace("'", "")}')::date <= p.period_end) AS on_time
              FROM renewal_periods p JOIN renewals r ON r.id = p.renewal_id LEFT JOIN categories c ON c.id = r.category_id
             WHERE p.workspace_id = $1 AND p.status = 'completed'""",
            "params": [f["workspaceId"]], "dateCol": "p.period_end", "cat": "r.category_id", "assigned": "r.assigned_user_id",
            "cur": "p.currency", "status": None, "order": "p.completed_at DESC"},
    },
    "employee-assignments": {
        "title": "Employee assignments",
        "columns": ["Employee", "Email", "Active renewals", "Expired", "Expiring in 30 days"],
        "companyOnly": True,
        "noDateRange": True,
        "build": lambda f, today, tz: {
            "sql": """SELECT COALESCE(u.full_name, 'Unassigned') AS employee, u.email,
                   count(*) AS renewals,
                   count(*) FILTER (WHERE r.expiry_date < $2) AS expired,
                   count(*) FILTER (WHERE r.expiry_date >= $2 AND r.expiry_date <= $2::date + 30) AS soon
              FROM renewals r LEFT JOIN users u ON u.id = r.assigned_user_id WHERE r.workspace_id = $1 AND r.status = 'active'""",
            "params": [f["workspaceId"], today], "dateCol": None, "cat": "r.category_id", "assigned": "r.assigned_user_id",
            "cur": "r.currency", "status": None, "group": "GROUP BY 1, 2", "order": "1"},
    },
}


def report_catalog(ws) -> list:
    """What the UI may offer for each report, so it never shows a filter that would do nothing."""
    out = []
    for type_, d in REPORTS.items():
        if d.get("companyOnly") and ws.type != "company":
            continue
        out.append({"type": type_, "title": d["title"],
                    "locked": type_ not in BASIC_REPORTS and not ws.entitlements["features"].get("advancedReports"),
                    "filters": {"dateRange": not d.get("noDateRange"), "category": True, "currency": True,
                                "assignee": ws.type == "company", "status": d.get("statuses")}})
    return out


def _workspace_currencies(workspace_id) -> list:
    rows = query("SELECT currency FROM renewals WHERE workspace_id = $1 UNION SELECT currency FROM payments WHERE workspace_id = $1 ORDER BY 1", [workspace_id]).rows
    return [r["currency"] for r in rows]


def run_report(ws, type_: str, f: dict) -> dict:
    d = REPORTS.get(type_)
    if not d:
        raise bad_request("Unknown report")
    if d.get("companyOnly") and ws.type != "company":
        raise bad_request("This report is only available in company workspaces")
    # refuse filters that this report cannot honour instead of quietly ignoring them
    if f.get("status") and not d.get("statuses"):
        raise bad_request(f'The "{d["title"]}" report cannot be filtered by status')
    if f.get("status") and f["status"] not in d["statuses"]:
        raise bad_request(f'Status for "{d["title"]}" must be one of: {", ".join(d["statuses"])}')
    if (f.get("from_") or f.get("to")) and d.get("noDateRange"):
        raise bad_request(f'The "{d["title"]}" report cannot be filtered by date')
    if f.get("from_") and f.get("to") and f["from_"] > f["to"]:
        raise bad_request('"From" date must not be after "To" date')
    today = today_in(ws.timezone)
    b = d["build"]({"workspaceId": ws.id}, today, ws.timezone)
    params = list(b["params"])

    def add(sql, v):
        params.append(v)
        return f" AND {sql.replace('?', f'${len(params)}')}"

    sql = b["sql"]
    if b["dateCol"] and f.get("from_"):
        sql += add(f"{b['dateCol']} >= ?", f["from_"])
    if b["dateCol"] and f.get("to"):
        sql += add(f"{b['dateCol']} <= ?", f["to"])
    if f.get("categoryId"):
        sql += add(f"{b['cat']} = ?", f["categoryId"])
    if f.get("assignedUserId"):
        sql += add(f"{b['assigned']} = ?", f["assignedUserId"])
    if f.get("currency"):
        sql += add(f"{b['cur']} = ?", f["currency"])
    if f.get("status") and b["status"]:
        sql += add(f"{b['status']} = ?", f["status"])
    sql += f" {b.get('group') or ''} ORDER BY {b['order']} LIMIT 10000"
    rows = query_arrays(sql, params)
    return {"type": type_, "title": d["title"], "columns": d["columns"], "rows": rows,
            "currencies": _workspace_currencies(ws.id), "generatedAt": iso(datetime.now(timezone.utc))}


def csv_cell(v) -> str:
    """Neutralises spreadsheet formulas: cells starting with = + - @ tab or CR are prefixed with a quote."""
    if v is None:
        return ""
    if isinstance(v, datetime):
        s = iso(v)
    elif isinstance(v, bool):
        s = "yes" if v else "no"
    else:
        s = str(v)
    if re.match(r"^[=+\-@\t\r]", s) and not isinstance(v, (int, float)) and not re.match(r"^-?\d+(\.\d+)?$", s):
        s = "'" + s
    return '"' + s.replace('"', '""') + '"' if re.search(r'[",\n\r]', s) else s


def to_csv(report: dict) -> str:
    lines = [",".join(csv_cell(c) for c in report["columns"]), *[",".join(csv_cell(c) for c in r) for r in report["rows"]]]
    return "﻿" + "\r\n".join(lines) + "\r\n"
