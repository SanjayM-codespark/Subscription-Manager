"""The reports of scope section 7 for the subscription flow. The older renewal reports are separate and unchanged.

Every report returns the same shape, so one screen and one exporter serve all of them:
  {key, title, columns: [{key, label, type}], rows: [[...]], totals: [...] | None, note}
Column types: text, date, month, money, number, percent. Money is in the company's default currency only.
"""
from __future__ import annotations

from decimal import ROUND_HALF_UP, Decimal
from typing import Optional

from app.core.errors import bad_request, not_found
from app.database.session import query
from app.services.billing_schedule_service import CYCLE_MONTHS
from app.services.client_subscription_service import LIVE_RENEWAL
from app.services.insights_service import _ROWS
from app.services.own_records import assert_own, only_client_id, only_clients, only_invoice_id, only_subscriptions
from app.utils.dates import add_days, add_months, diff_days, today_in

LIMIT = 5000
ZERO = Decimal("0.00")
METHODS = {"bank_transfer": "Bank transfer", "duitnow": "DuitNow", "fpx": "FPX", "upi": "UPI", "cash": "Cash", "cheque": "Cheque",
           "card": "Card", "other": "Other"}


def money(v) -> str:
    return str(Decimal(v or 0).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP))


def col(key: str, label: str, type_: str = "text") -> dict:
    return {"key": key, "label": label, "type": type_}


def number_of(sub_no) -> str:
    return f"SUB-{int(sub_no):04d}"


def _totals(columns: list, rows: list) -> Optional[list]:
    """Sums the money and number columns; the first column says so."""
    if not rows or not any(c["type"] in ("money", "number") for c in columns):
        return None
    out = ["Total"]
    for i, c in enumerate(columns[1:], start=1):
        if c["type"] == "money":
            out.append(money(sum(Decimal(r[i] or 0) for r in rows)))
        elif c["type"] == "number":
            out.append(sum(int(r[i] or 0) for r in rows))
        else:
            out.append(None)
    return out


# rows joined to the filters of forecast / receivable reports; $1 workspace, $2 currency
_FILTERED_ROWS = _ROWS.replace("SELECT b.due_date,", "SELECT b.id, b.subscription_id, s.service_id, s.assigned_user_id, b.due_date,", 1)


def _filtered(ws, f: dict, params: list) -> str:
    sql = ""
    for key, column in (("serviceId", "service_id"), ("staffId", "assigned_user_id")):
        if f.get(key):
            params.append(f[key])
            sql += f" AND r.{column} = ${len(params)}"
    return sql


# ------------------------------------------------------------------ money due
def receivable_forecast(ws, f, today):
    month = today[:8] + "01"
    params = [ws.id, ws.currency, month, add_months(month, 12)]
    where = _filtered(ws, f, params)
    found = {r["m"]: r for r in query(
        f"""SELECT to_char(due_date, 'YYYY-MM') AS m, sum(amount) AS due, sum(collected) AS paid FROM ({_FILTERED_ROWS + only_subscriptions(ws, 's')}) r
             WHERE due_date >= $3::date AND due_date < $4::date {where} GROUP BY 1""", params).rows}
    rows = []
    for n in range(12):
        m = add_months(month, n)[:7]
        due, paid = Decimal(found.get(m, {}).get("due") or 0), Decimal(found.get(m, {}).get("paid") or 0)
        rows.append([m, money(due), money(paid), money(due - paid)])
    return [col("month", "Month", "month"), col("due", "Billing due", "money"), col("paid", "Paid", "money"),
            col("expected", "Still expected", "money")], rows, "Billing periods by due month. Renewals not made yet are not included."


def receivable_month(ws, f, today):
    start = f.get("from") or today[:8] + "01"
    end = f.get("to") or add_days(add_months(today[:8] + "01", 1), -1)
    params = [ws.id, ws.currency, start, end]
    where = _filtered(ws, f, params)
    found = query(
        f"""SELECT r.due_date, r.amount, r.collected, r.status, c.company_name, v.name AS service_name, s.seq_no
              FROM ({_FILTERED_ROWS + only_subscriptions(ws, 's')}) r JOIN client_subscriptions s ON s.id = r.subscription_id
              JOIN clients c ON c.id = s.client_id JOIN services v ON v.id = s.service_id
             WHERE r.due_date >= $3::date AND r.due_date <= $4::date {where}
             ORDER BY r.due_date, lower(c.company_name) LIMIT {LIMIT}""", params).rows
    status = {"scheduled": "Not invoiced", "invoiced": "Invoiced", "paid": "Paid"}
    rows = [[r["due_date"], r["company_name"], r["service_name"], number_of(r["seq_no"]), status.get(r["status"], r["status"]),
             money(r["amount"]), money(r["collected"]), money(Decimal(r["amount"]) - Decimal(r["collected"]))] for r in found]
    return [col("dueDate", "Due date", "date"), col("client", "Client"), col("service", "Service"), col("sub", "Subscription"),
            col("status", "Status"), col("due", "Due", "money"), col("collected", "Collected", "money"),
            col("outstanding", "Outstanding", "money")], rows, "Billing periods due between the two dates (this month unless changed)."


def aging(ws, f, today):
    params = [ws.id, ws.currency, today]
    where = ""
    if f.get("clientId"):
        params.append(f["clientId"])
        where = f" AND i.client_id = ${len(params)}"
    found = query(
        f"""SELECT c.company_name,
                   sum(i.grand_total - i.amount_paid) FILTER (WHERE $3::date - i.due_date BETWEEN 1 AND 30) AS a,
                   sum(i.grand_total - i.amount_paid) FILTER (WHERE $3::date - i.due_date BETWEEN 31 AND 60) AS b,
                   sum(i.grand_total - i.amount_paid) FILTER (WHERE $3::date - i.due_date BETWEEN 61 AND 90) AS c,
                   sum(i.grand_total - i.amount_paid) FILTER (WHERE $3::date - i.due_date > 90) AS d,
                   sum(i.grand_total - i.amount_paid) AS total
              FROM invoices i JOIN clients c ON c.id = i.client_id
             WHERE i.workspace_id = $1 AND i.currency = $2 AND i.status IN ('issued','partially_paid') AND i.due_date < $3::date {where}{only_clients(ws, 'c')}
             GROUP BY c.id, c.company_name ORDER BY sum(i.grand_total - i.amount_paid) DESC LIMIT {LIMIT}""", params).rows
    rows = [[r["company_name"], money(r["a"]), money(r["b"]), money(r["c"]), money(r["d"]), money(r["total"])] for r in found]
    return [col("client", "Client"), col("d30", "1-30 days", "money"), col("d60", "31-60 days", "money"), col("d90", "61-90 days", "money"),
            col("over", "Over 90 days", "money"), col("total", "Total overdue", "money")], rows, "Days since the invoice due date. Invoices not yet due are not listed."


# ------------------------------------------------------------------ money received
def collections(ws, f, today):
    start, end = f.get("from") or today[:8] + "01", f.get("to") or today
    params = [ws.id, ws.currency, start, end]
    extra = ""
    for key, column in (("clientId", "p.client_id"), ("method", "p.method")):
        if f.get(key):
            params.append(f[key])
            extra += f" AND {column} = ${len(params)}"
    found = query(
        f"""SELECT p.payment_date, p.reference, c.company_name, p.method, p.amount, u.full_name
              FROM (SELECT payment_date, receipt_number AS reference, client_id, method, amount, recorded_by, created_at
                      FROM client_payments WHERE workspace_id = $1 AND currency = $2
                    UNION ALL
                    SELECT x.payment_date, i.invoice_number, i.client_id, x.method, x.amount, x.recorded_by, x.created_at
                      FROM invoice_payments x JOIN invoices i ON i.id = x.invoice_id
                     WHERE x.workspace_id = $1 AND x.currency = $2 AND x.client_payment_id IS NULL) p
              JOIN clients c ON c.id = p.client_id LEFT JOIN users u ON u.id = p.recorded_by
             WHERE p.payment_date >= $3::date AND p.payment_date <= $4::date {extra}{only_clients(ws, 'c')}
             ORDER BY p.payment_date, p.created_at LIMIT {LIMIT}""", params).rows
    rows = [[r["payment_date"], r["reference"], r["company_name"], METHODS.get(r["method"], r["method"]), r["full_name"], money(r["amount"])] for r in found]
    by_method: dict = {}
    for r in found:
        by_method[r["method"]] = by_method.get(r["method"], ZERO) + Decimal(r["amount"])
    summary = ", ".join(f"{METHODS.get(k, k)} {money(v)}" for k, v in sorted(by_method.items()))
    return [col("date", "Date", "date"), col("reference", "Receipt"), col("client", "Client"), col("method", "Method"),
            col("staff", "Recorded by"), col("amount", "Amount", "money")], rows, (f"By method: {summary}. " if summary else "") + "Money received; using credit is not counted again."


def revenue(ws, f, today):
    start, end = f.get("from") or today[:5] + "01-01", f.get("to") or today
    by_staff = f.get("groupBy") == "staff"
    label = "COALESCE(u.full_name, 'Unassigned')" if by_staff else "COALESCE(v.name, 'Not from a subscription')"
    joins = """LEFT JOIN billing_schedules b ON b.id = link.billing_schedule_id
               LEFT JOIN client_subscriptions s ON s.id = b.subscription_id
               LEFT JOIN services v ON v.id = s.service_id LEFT JOIN users u ON u.id = s.assigned_user_id"""
    params = [ws.id, ws.currency, start, end]
    billed = query(
        f"""SELECT {label} AS name, sum(link.total) AS total
              FROM invoices i JOIN invoice_items link ON link.invoice_id = i.id AND NOT link.is_void {joins}
             WHERE i.workspace_id = $1 AND i.currency = $2 AND i.status IN ('issued','partially_paid','paid')
               AND i.invoice_date >= $3::date AND i.invoice_date <= $4::date{only_client_id(ws, 'i.client_id')} GROUP BY 1""", params).rows
    collected = query(
        f"""SELECT {label} AS name, sum(p.amount) AS total
              FROM invoice_payments p
              LEFT JOIN LATERAL (SELECT billing_schedule_id FROM invoice_items x WHERE x.invoice_id = p.invoice_id AND NOT x.is_void
                                  ORDER BY (billing_schedule_id IS NULL), position LIMIT 1) link ON true {joins}
             WHERE p.workspace_id = $1 AND p.currency = $2 AND p.payment_date >= $3::date AND p.payment_date <= $4::date{only_invoice_id(ws, 'p.invoice_id')} GROUP BY 1""", params).rows
    names = {r["name"]: [ZERO, ZERO] for r in [*billed, *collected]}
    for i, found in enumerate((billed, collected)):
        for r in found:
            names[r["name"]][i] += Decimal(r["total"])
    rows = [[n, money(v[0]), money(v[1])] for n, v in sorted(names.items(), key=lambda x: -x[1][0])]
    return [col("name", "Staff" if by_staff else "Service"), col("billed", "Billed", "money"), col("collected", "Applied to invoices", "money")], rows, (
        "Billed: invoice lines by invoice date (this year unless changed). Applied: payments and credit applied to invoices in the period.")


def statement(ws, f, today):
    if not f.get("clientId"):
        raise bad_request("Choose a client for the statement", {"clientId": "Choose a client"})
    assert_own(ws, client_id=f["clientId"])
    client = query("SELECT company_name FROM clients WHERE id = $1 AND workspace_id = $2", [f["clientId"], ws.id]).rows
    if not client:
        raise not_found("Client not found")
    start, end = f.get("from") or today[:5] + "01-01", f.get("to") or today
    entries = query(
        """SELECT i.invoice_date AS day, 0 AS ord, i.created_at, 'Invoice' AS kind, i.invoice_number AS reference, i.grand_total AS debit, 0 AS credit
             FROM invoices i WHERE i.workspace_id = $1 AND i.currency = $2 AND i.client_id = $3 AND i.status IN ('issued','partially_paid','paid')
           UNION ALL
           SELECT payment_date, 1, created_at, 'Payment', receipt_number, 0, amount
             FROM client_payments WHERE workspace_id = $1 AND currency = $2 AND client_id = $3
           UNION ALL
           SELECT p.payment_date, 1, p.created_at, 'Payment', i.invoice_number, 0, p.amount
             FROM invoice_payments p JOIN invoices i ON i.id = p.invoice_id
            WHERE p.workspace_id = $1 AND p.currency = $2 AND i.client_id = $3 AND p.client_payment_id IS NULL
           ORDER BY 1, 2, 3""", [ws.id, ws.currency, f["clientId"]]).rows
    balance = sum((Decimal(e["debit"]) - Decimal(e["credit"]) for e in entries if e["day"] < start), ZERO)
    rows = [[start, "Opening balance", None, None, None, money(balance)]]
    for e in entries:
        if start <= e["day"] <= end:
            balance += Decimal(e["debit"]) - Decimal(e["credit"])
            rows.append([e["day"], e["kind"], e["reference"], money(e["debit"]), money(e["credit"]), money(balance)])
    columns = [col("date", "Date", "date"), col("type", "Type"), col("reference", "Reference"), col("debit", "Charged", "money"),
               col("credit", "Paid", "money"), col("balance", "Balance", "money")]
    return columns, rows, f"{client[0]['company_name']}, {start} to {end}. A negative balance is credit in the client's favour."


# ------------------------------------------------------------------ subscriptions
_SUBS = f"""SELECT s.id, s.seq_no, s.status, s.start_date, s.expiry_date, s.cancel_date, s.cancel_reason, s.total_amount, s.tax_amount, s.currency,
       s.billing_cycle, s.cycle_months, s.auto_renew, s.renewed_from_id, s.service_id, s.client_id, c.company_name, c.primary_email, c.phone,
       v.name AS service_name,
       EXISTS (SELECT 1 FROM client_subscriptions n WHERE n.renewed_from_id = s.id AND {LIVE_RENEWAL}) AS renewed
  FROM client_subscriptions s JOIN clients c ON c.id = s.client_id JOIN services v ON v.id = s.service_id
 WHERE s.workspace_id = $1 AND s.status <> 'draft'"""


def _subs(ws, f: dict) -> list:
    sql, params = _SUBS + only_subscriptions(ws, "s"), [ws.id]
    for key, column in (("serviceId", "s.service_id"), ("clientId", "s.client_id"), ("staffId", "s.assigned_user_id")):
        if f.get(key):
            params.append(f[key])
            sql += f" AND {column} = ${len(params)}"
    return query(f"{sql} ORDER BY s.expiry_date NULLS LAST, s.seq_no LIMIT {LIMIT}", params).rows


def _never_started(s) -> bool:
    """A renewal cancelled before its first day is a withdrawn renewal, not a lost client."""
    return bool(s["renewed_from_id"] and s["status"] == "cancelled" and s["cancel_date"] and s["cancel_date"] <= s["start_date"])


def renewals_due(ws, f, today):
    days = f.get("days") or 30
    rows = []
    for s in _subs(ws, f):
        if s["status"] != "active" or not s["expiry_date"] or not today <= s["expiry_date"] <= add_days(today, days):
            continue
        state = "Renewed" if s["renewed"] else "Renews automatically" if s["auto_renew"] else "Not renewed"
        rows.append([s["expiry_date"], diff_days(s["expiry_date"], today), s["company_name"], s["service_name"], number_of(s["seq_no"]),
                     state, money(s["total_amount"])])
    return [col("expiry", "Expiry date", "date"), col("days", "Days left"), col("client", "Client"), col("service", "Service"),
            col("sub", "Subscription"), col("state", "Status"), col("price", "Price per bill", "money")], rows, f"Subscriptions expiring in the next {days} days."


def renewal_rate(ws, f, today):
    start, end = f.get("from") or add_months(today, -12), f.get("to") or today
    counts: dict = {}
    for s in _subs(ws, f):
        if _never_started(s):
            continue
        if s["status"] == "cancelled":
            kind = 2 if s["cancel_date"] and start <= s["cancel_date"] <= end else None
        elif s["expiry_date"] and start <= s["expiry_date"] <= end:
            kind = 0 if s["renewed"] else 1 if s["expiry_date"] < today else None
        else:
            kind = None
        if kind is not None:
            counts.setdefault(s["service_name"], [0, 0, 0])[kind] += 1
    rows = [[name, r, e, c, round(100 * r / (r + e + c))] for name, (r, e, c) in sorted(counts.items())]
    return [col("service", "Service"), col("renewed", "Renewed", "number"), col("expired", "Expired", "number"),
            col("cancelled", "Cancelled", "number"), col("rate", "Renewal rate", "percent")], rows, (
        f"{start} to {end}. Rate = renewed / (renewed + expired + cancelled). Terms still running are not counted.")


def lapsed(ws, f, today):
    start, end = f.get("from") or add_days(today, -90), f.get("to") or today
    rows = []
    for s in _subs(ws, f):
        if _never_started(s) or s["renewed"]:
            continue
        if s["status"] == "cancelled":
            ended, state = s["cancel_date"], "Cancelled"
        elif s["expiry_date"] and s["expiry_date"] < today:
            ended, state = s["expiry_date"], "Expired"
        else:
            continue
        if ended and start <= ended <= end:
            rows.append([ended, s["company_name"], s["primary_email"], s["phone"], s["service_name"], state, s["cancel_reason"], money(s["total_amount"])])
    rows.sort(key=lambda r: r[0], reverse=True)
    return [col("ended", "Ended on", "date"), col("client", "Client"), col("email", "Email"), col("phone", "Phone"), col("service", "Service"),
            col("state", "Status"), col("reason", "Reason"), col("price", "Last price per bill", "money")], rows, f"Not renewed, ended {start} to {end}."


def mrr(ws, f, today):
    found: dict = {}
    for s in _subs(ws, f):
        live = s["status"] == "active" or (s["status"] == "cancelled" and s["cancel_date"] and s["cancel_date"] > today)
        span = CYCLE_MONTHS.get(s["billing_cycle"]) or s["cycle_months"]
        if (live and s["currency"] == ws.currency and s["billing_cycle"] != "one_time" and span and s["start_date"] <= today
                and (not s["expiry_date"] or s["expiry_date"] >= today)):
            item = found.setdefault(s["service_name"], [0, ZERO])
            item[0] += 1
            item[1] += (Decimal(s["total_amount"]) - Decimal(s["tax_amount"])) / span
    rows = [[name, n, money(v), money(v * 12)] for name, (n, v) in sorted(found.items(), key=lambda x: -x[1][1])]
    return [col("service", "Service"), col("count", "Running subscriptions", "number"), col("mrr", "Monthly (MRR)", "money"),
            col("arr", "Yearly (ARR)", "money")], rows, "Price without tax divided by the months in the billing cycle. One-time services are left out."


def contract_value(ws, f, today):
    totals = {r["subscription_id"]: r for r in query(
        """SELECT subscription_id, count(*) AS periods, sum(amount) AS value, sum(amount) FILTER (WHERE status IN ('invoiced','paid')) AS billed
             FROM billing_schedules WHERE workspace_id = $1 AND currency = $2 AND status <> 'void' GROUP BY subscription_id""",
        [ws.id, ws.currency]).rows}
    rows = []
    for s in _subs(ws, f):
        t = totals.get(s["id"])
        if s["status"] == "cancelled" or not t or (s["expiry_date"] and s["expiry_date"] < today):
            continue
        rows.append([s["company_name"], s["service_name"], number_of(s["seq_no"]), s["start_date"], s["expiry_date"], int(t["periods"]),
                     money(t["value"]), money(t["billed"])])
    return [col("client", "Client"), col("service", "Service"), col("sub", "Subscription"), col("start", "Start", "date"),
            col("end", "Expiry", "date"), col("periods", "Billing periods", "number"), col("value", "Contract value", "money"),
            col("billed", "Invoiced so far", "money")], rows, "Current and future terms, tax included. Open-ended ones count the 12 months scheduled ahead."


def missing_documents(ws, f, today):
    found = query(
        f"""SELECT s.id, s.seq_no, c.company_name, v.name AS service_name, r.name AS document, r.position,
                  count(d.id) AS files, count(d.id) FILTER (WHERE d.expiry_date IS NULL OR d.expiry_date >= $2::date) AS valid
             FROM client_subscriptions s JOIN clients c ON c.id = s.client_id JOIN services v ON v.id = s.service_id
             JOIN service_documents r ON r.service_id = s.service_id
             LEFT JOIN client_documents d ON d.subscription_id = s.id AND d.deleted_at IS NULL AND lower(d.checklist_name) = lower(r.name)
            WHERE s.workspace_id = $1 AND s.status IN ('active','suspended') AND (s.expiry_date IS NULL OR s.expiry_date >= $2::date)
              AND ($3::uuid IS NULL OR s.service_id = $3) AND ($4::uuid IS NULL OR s.client_id = $4){only_subscriptions(ws, 's')}
            GROUP BY s.id, s.seq_no, c.company_name, v.name, r.name, r.position
            ORDER BY lower(c.company_name), s.seq_no, r.position""", [ws.id, today, f.get("serviceId"), f.get("clientId")]).rows
    subs: dict = {}
    for r in found:
        item = subs.setdefault(r["id"], [r["company_name"], r["service_name"], number_of(r["seq_no"]), [], []])
        if not int(r["valid"]):
            item[4 if int(r["files"]) else 3].append(r["document"])
    rows = [[a, b, c, ", ".join(missing) or None, ", ".join(old) or None] for a, b, c, missing, old in subs.values() if missing or old]
    return [col("client", "Client"), col("service", "Service"), col("sub", "Subscription"), col("missing", "Missing"),
            col("expired", "Expired")], rows, "Current subscriptions without all the documents their service requires."


def task_report(ws, f, today):
    start, end = f.get("from") or today[:8] + "01", f.get("to") or add_days(add_months(today[:8] + "01", 1), -1)
    found = query(
        f"""SELECT t.due_date, t.name, t.kind, t.status, c.company_name, v.name AS service_name, s.seq_no, u.full_name
              FROM service_tasks t JOIN client_subscriptions s ON s.id = t.subscription_id JOIN clients c ON c.id = s.client_id
              JOIN services v ON v.id = s.service_id LEFT JOIN users u ON u.id = t.assigned_user_id
             WHERE t.workspace_id = $1 AND t.due_date >= $2::date AND t.due_date <= $3::date
               AND ($4::uuid IS NULL OR s.service_id = $4) AND ($5::uuid IS NULL OR t.assigned_user_id = $5){only_subscriptions(ws, 's')}
             ORDER BY t.due_date, lower(c.company_name) LIMIT {LIMIT}""", [ws.id, start, end, f.get("serviceId"), f.get("staffId")]).rows

    def state(r):
        if r["status"] in ("scheduled", "confirmed", "in_progress", "rescheduled") and r["due_date"] < today:
            return "Overdue"
        return r["status"].replace("_", " ").capitalize()

    rows = [[r["due_date"], r["company_name"], r["service_name"], number_of(r["seq_no"]), r["name"], r["kind"].capitalize(),
             r["full_name"], state(r)] for r in found]
    return [col("date", "Date", "date"), col("client", "Client"), col("service", "Service"), col("sub", "Subscription"), col("task", "Task"),
            col("kind", "Type"), col("assignee", "Assigned to"), col("status", "Status")], rows, f"Tasks dated {start} to {end}."


# ------------------------------------------------------------------ messages
def reminder_delivery(ws, f, today):
    start, end = f.get("from") or add_days(today, -30), f.get("to") or today
    kinds = {"subscription_reminder": "Reminder", "renewal_confirmation": "Renewal confirmation", "client_message": "Welcome, activation, cancellation", "statement": "Statement", "quotation": "Quotation", "portal_link": "Portal link", "quotation_answer": "Quotation answer", "client_reminder": "Reminder (older flow)",
             "invoice": "Invoice", "receipt": "Receipt", "documents": "Documents"}
    found = query(
        f"""SELECT template, count(*) FILTER (WHERE status = 'sent') AS sent, count(*) FILTER (WHERE status IN ('pending','processing')) AS waiting,
                  count(*) FILTER (WHERE status = 'failed') AS failed, count(*) FILTER (WHERE status IN ('skipped','cancelled')) AS stopped,
                  count(*) AS total
             FROM client_notification_logs
            WHERE workspace_id = $1 AND (created_at AT TIME ZONE $2)::date >= $3::date AND (created_at AT TIME ZONE $2)::date <= $4::date{only_client_id(ws, 'client_notification_logs.client_id')}
            GROUP BY template ORDER BY template""", [ws.id, ws.timezone, start, end]).rows
    rows = [[kinds.get(r["template"], r["template"].replace("_", " ").capitalize()), "Email", int(r["sent"]), int(r["waiting"]),
             int(r["failed"]), int(r["stopped"]), int(r["total"])] for r in found]
    return [col("message", "Message"), col("channel", "Channel"), col("sent", "Sent", "number"), col("waiting", "Waiting", "number"),
            col("failed", "Failed", "number"), col("stopped", "Not sent (stopped)", "number"), col("total", "Total", "number")], rows, (
        f"{start} to {end}. 'Sent' means the mail server accepted it; delivery and reading are not tracked.")


# key -> (title, description, filters, function)
REPORTS = {
    "receivable-forecast": ("Receivable forecast", "Expected money per month for 12 months", ("serviceId", "staffId"), receivable_forecast),
    "receivable-month": ("Receivable this month", "Due, collected and outstanding", ("from", "to", "serviceId", "staffId"), receivable_month),
    "aging": ("Aging", "Overdue money by age", ("clientId",), aging),
    "collections": ("Collections", "Payments received", ("from", "to", "clientId", "method"), collections),
    "renewals-due": ("Renewals due", "What expires soon", ("days", "serviceId", "staffId"), renewals_due),
    "renewal-rate": ("Renewal rate", "Renewed against lapsed", ("from", "to", "serviceId"), renewal_rate),
    "lapsed": ("Expired and win-back", "Clients who did not continue", ("from", "to", "serviceId"), lapsed),
    "mrr": ("MRR and ARR", "Recurring revenue by service", ("staffId",), mrr),
    "contract-value": ("Contract value", "Value of current contracts", ("serviceId", "clientId", "staffId"), contract_value),
    "revenue": ("Revenue by service or staff", "Billed and collected", ("from", "to", "groupBy"), revenue),
    "statement": ("Client statement", "Invoices, payments and balance of one client", ("clientId", "from", "to"), statement),
    "tasks": ("Task report", "Visits and compliance tasks by status and person", ("from", "to", "serviceId", "staffId"), task_report),
    "reminder-delivery": ("Reminder delivery", "Emails by result", ("from", "to"), reminder_delivery),
    "missing-documents": ("Missing documents", "Required documents not uploaded", ("serviceId", "clientId"), missing_documents),
}


def catalog() -> list:
    return [{"key": k, "title": t, "description": d, "filters": list(f)} for k, (t, d, f, _fn) in REPORTS.items()]


def run(ws, key: str, filters: dict) -> dict:
    if key not in REPORTS:
        raise not_found("Unknown report")
    title, _description, allowed, fn = REPORTS[key]
    f = {k: v for k, v in filters.items() if k in allowed and v is not None}
    if f.get("from") and f.get("to") and f["to"] < f["from"]:
        raise bad_request("The end date is before the start date", {"to": "Must be on or after the start date"})
    today = today_in(ws.timezone)
    columns, rows, note = fn(ws, f, today)
    # a statement is a running balance and a forecast of one currency; totals of balances or rates would mislead
    totals = None if key in ("statement", "renewal-rate") else _totals(columns, rows)
    return {"key": key, "title": title, "columns": columns, "rows": rows, "totals": totals, "note": note, "currency": ws.currency,
            "generatedOn": today}
