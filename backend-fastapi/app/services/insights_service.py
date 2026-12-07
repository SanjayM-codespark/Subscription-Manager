"""The dashboard of the subscription flow (scope 4.13). The older client dashboard is separate and unchanged.

Money is shown in the company's default currency only; currencies are never added together.
  receivable   billing schedule rows by due month, minus what has been paid on their invoices (scope section 7)
  collected    money actually received: client payments, plus older invoice payments that have no receipt.
               Applying credit moves no new money, so it is not counted again
  MRR          each running subscription's price without tax, divided by the months in its billing cycle
"""
from __future__ import annotations

from datetime import date
from decimal import ROUND_HALF_UP, Decimal

from app.database.session import query
from app.services.billing_schedule_service import CYCLE_MONTHS
from app.services.client_subscription_service import LIVE_RENEWAL
from app.services.own_records import only_client_id, only_clients, only_invoice_id, only_subscriptions
from app.utils.dates import add_days, add_months, today_in

SOON_DAYS = 30
WEEKS = 8
MONTHS = 12
ROWS = 8   # longest list shown; each list also reports its full count

# $1 workspace, $2 today
_SUBS = f"""SELECT s.id, s.seq_no, s.status, s.start_date, s.expiry_date, s.cancel_date, s.total_amount, s.tax_amount, s.currency,
       s.billing_cycle, s.cycle_months, s.auto_renew, c.company_name, v.name AS service_name,
       EXISTS (SELECT 1 FROM client_subscriptions n WHERE n.renewed_from_id = s.id AND {LIVE_RENEWAL}) AS renewed
  FROM client_subscriptions s JOIN clients c ON c.id = s.client_id JOIN services v ON v.id = s.service_id
 WHERE s.workspace_id = $1 AND (s.status = 'active' OR (s.status = 'cancelled' AND s.cancel_date > $2::date) OR s.status = 'suspended')"""

# every live billing row with the part of it already paid; $1 workspace, $2 currency
_ROWS = """SELECT b.due_date, b.amount, b.status,
       CASE WHEN b.status = 'paid' THEN b.amount
            WHEN i.id IS NULL OR i.grand_total = 0 THEN 0
            ELSE round(b.amount * i.amount_paid / i.grand_total, 2) END AS collected
  FROM billing_schedules b
  JOIN client_subscriptions s ON s.id = b.subscription_id
  LEFT JOIN invoice_items x ON x.billing_schedule_id = b.id AND NOT x.is_void
  LEFT JOIN invoices i ON i.id = x.invoice_id AND i.status <> 'cancelled'
 WHERE b.workspace_id = $1 AND b.currency = $2 AND b.status <> 'void'
   AND NOT (s.status = 'suspended' AND b.status = 'scheduled')"""

def _money_in(ws) -> str:
    return f"""SELECT payment_date, amount FROM client_payments
                WHERE workspace_id = $1 AND currency = $2{only_client_id(ws, "client_payments.client_id")}
               UNION ALL
               SELECT payment_date, amount FROM invoice_payments
                WHERE workspace_id = $1 AND currency = $2 AND client_payment_id IS NULL{only_invoice_id(ws, "invoice_payments.invoice_id")}"""

_OPEN_INVOICES = """FROM invoices i JOIN clients c ON c.id = i.client_id
                   WHERE i.workspace_id = $1 AND i.currency = $2 AND i.status IN ('issued','partially_paid') AND i.due_date < $3::date"""


def _money(v) -> str:
    return str(Decimal(v or 0).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP))


def _sub_item(s: dict) -> dict:
    return {"id": s["id"], "number": s["seq_no"], "clientName": s["company_name"], "serviceName": s["service_name"],
            "expiryDate": s["expiry_date"], "amount": s["total_amount"], "currency": s["currency"], "autoRenew": s["auto_renew"]}


def _listing(items: list) -> dict:
    return {"count": len(items), "items": items[:ROWS]}


def dashboard(ws) -> dict:
    cur = ws.currency
    today = today_in(ws.timezone)
    month = today[:8] + "01"
    months = [add_months(month, n) for n in range(MONTHS)]
    past = [add_months(month, n - MONTHS + 1) for n in range(MONTHS)]

    subs = query(_SUBS + only_subscriptions(ws, "s"), [ws.id, today]).rows
    bill_rows = _ROWS + only_subscriptions(ws, "s")
    open_invoices = _OPEN_INVOICES + only_clients(ws, "c")
    mine = only_clients(ws, "c")
    running = [s for s in subs if s["status"] != "suspended" and s["start_date"] <= today
               and (not s["expiry_date"] or s["expiry_date"] >= today)]
    upcoming = [s for s in subs if s["status"] != "suspended" and s["start_date"] > today]
    ending = [s for s in subs if s["status"] == "active" and s["expiry_date"] and not s["renewed"]]
    soon = sorted((s for s in ending if today <= s["expiry_date"] <= add_days(today, SOON_DAYS)), key=lambda s: s["expiry_date"])
    lapsed = sorted((s for s in ending if add_days(today, -SOON_DAYS) <= s["expiry_date"] < today), key=lambda s: s["expiry_date"], reverse=True)

    mrr = Decimal(0)
    for s in running:
        span = CYCLE_MONTHS.get(s["billing_cycle"]) or s["cycle_months"]
        if s["currency"] == cur and s["billing_cycle"] != "one_time" and span:
            mrr += (Decimal(s["total_amount"]) - Decimal(s["tax_amount"])) / span

    forecast = {r["m"]: r for r in query(
        f"""SELECT to_char(due_date, 'YYYY-MM') AS m, sum(amount) AS due, sum(collected) AS collected FROM ({bill_rows}) r
             WHERE due_date >= $3::date AND due_date < $4::date GROUP BY 1""", [ws.id, cur, month, add_months(month, MONTHS)]).rows}
    received = {r["m"]: r["total"] for r in query(
        f"""SELECT to_char(payment_date, 'YYYY-MM') AS m, sum(amount) AS total FROM ({_money_in(ws)}) p
             WHERE payment_date >= $3::date AND payment_date < $4::date GROUP BY 1""", [ws.id, cur, past[0], add_months(month, 1)]).rows}
    this = forecast.get(month[:7], {})
    due, paid = Decimal(this.get("due") or 0), Decimal(this.get("collected") or 0)

    overdue = query(f"SELECT count(*) AS n, COALESCE(sum(i.grand_total - i.amount_paid), 0) AS total {open_invoices}",
                    [ws.id, cur, today]).rows[0]
    overdue_rows = query(f"""SELECT i.id, i.invoice_number, c.company_name, i.due_date, i.grand_total - i.amount_paid AS balance {open_invoices}
                             ORDER BY i.due_date, i.invoice_number LIMIT {ROWS}""", [ws.id, cur, today]).rows
    unbilled = query(f"SELECT count(*) AS n, COALESCE(sum(amount), 0) AS total FROM ({bill_rows}) r "
                     "WHERE status = 'scheduled' AND amount > 0 AND due_date <= $3::date", [ws.id, cur, today]).rows[0]

    # weeks of seven days starting today
    weeks = []
    for n in range(WEEKS):
        first, last = add_days(today, 7 * n), add_days(today, 7 * n + 6)
        weeks.append({"from": first, "to": last, "count": sum(1 for s in ending if first <= s["expiry_date"] <= last)})

    # emails: what is waiting or was sent today, and what failed in the last 30 days
    queue = query(
        f"""SELECT n.id, c.company_name, n.recipient_email, n.subject, n.status, n.last_error, n.next_attempt_at, n.created_at, COUNT(*) OVER() AS total
             FROM client_notification_logs n JOIN clients c ON c.id = n.client_id
            WHERE n.workspace_id = $1 AND (
                  (n.status IN ('pending','processing') AND (n.next_attempt_at AT TIME ZONE $2)::date <= $3::date)
               OR (n.status = 'sent' AND (n.sent_at AT TIME ZONE $2)::date = $3::date)){mine}
            ORDER BY n.created_at DESC LIMIT $4""", [ws.id, ws.timezone, today, ROWS]).rows
    failed = query(
        f"""SELECT n.id, c.company_name, n.recipient_email, n.subject, n.status, n.last_error, n.created_at, COUNT(*) OVER() AS total
             FROM client_notification_logs n JOIN clients c ON c.id = n.client_id
            WHERE n.workspace_id = $1 AND n.status = 'failed' AND n.created_at > now() - interval '30 days'{mine}
            ORDER BY n.created_at DESC LIMIT $2""", [ws.id, ROWS]).rows

    def mails(rows):
        return {"count": int(rows[0]["total"]) if rows else 0,
                "items": [{"id": r["id"], "clientName": r["company_name"], "recipient": r["recipient_email"], "subject": r["subject"],
                           "status": r["status"], "error": r["last_error"]} for r in rows]}

    others = query("""SELECT DISTINCT currency FROM billing_schedules WHERE workspace_id = $1 AND currency <> $2 AND status <> 'void'
                      UNION SELECT DISTINCT currency FROM invoices WHERE workspace_id = $1 AND currency <> $2 AND status <> 'cancelled'""",
                   [ws.id, cur]).rows

    return {
        "today": today, "currency": cur, "otherCurrencies": sorted(r["currency"] for r in others),
        "figures": {
            "activeSubscriptions": len(running), "startingLater": len(upcoming), "expiringSoon": len(soon),
            "receivableThisMonth": {"due": _money(due), "collected": _money(paid), "outstanding": _money(due - paid)},
            "collectedThisMonth": _money(received.get(month[:7])),
            "overdue": {"count": int(overdue["n"]), "amount": _money(overdue["total"])},
            "dueNotInvoiced": {"count": int(unbilled["n"]), "amount": _money(unbilled["total"])},
            "mrr": _money(mrr), "arr": _money(mrr * 12),
        },
        "forecast": [{"month": m[:7], "amount": _money(Decimal(forecast.get(m[:7], {}).get("due") or 0)
                                                       - Decimal(forecast.get(m[:7], {}).get("collected") or 0))} for m in months],
        "collections": [{"month": m[:7], "amount": _money(received.get(m[:7]))} for m in past],
        "renewalWeeks": weeks,
        "expiringSoon": _listing([_sub_item(s) for s in soon]),
        "recentlyExpired": _listing([_sub_item(s) for s in lapsed]),
        "overdueInvoices": {"count": int(overdue["n"]),
                            "items": [{"id": r["id"], "number": r["invoice_number"], "clientName": r["company_name"], "dueDate": r["due_date"],
                                       "daysOverdue": (date.fromisoformat(today) - date.fromisoformat(r["due_date"])).days,
                                       "balance": _money(r["balance"])} for r in overdue_rows]},
        "emailsToday": mails(queue),
        "failedEmails": mails(failed),
    }
