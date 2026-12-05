"""Billing schedule of a client subscription: one row per billing cycle (scope 4.6.4, 4.6.8, 4.8.1).

Every cycle that starts within the term is charged in full (no proration). An open-ended subscription is scheduled
12 months ahead and topped up by the `schedules` job.
"""
from __future__ import annotations

from app.database.session import query, with_tx
from app.utils.dates import add_days, add_months, today_in

CYCLE_MONTHS = {"monthly": 1, "quarterly": 3, "half_yearly": 6, "yearly": 12}
OPEN_ENDED_AHEAD_MONTHS = 12
MAX_ROWS = 1200


def term_expiry(start: str, months):
    """Last day of a term. 1 Jan + 12 months ends 31 Dec; a start on a day the end month lacks (31 Jan + 1) ends on its last day."""
    if not months:
        return None
    anniversary = add_months(start, months)
    return anniversary if int(anniversary[8:10]) < int(start[8:10]) else add_days(anniversary, -1)


def _shifted(spans: list, pauses: list) -> list:
    """(begin, end, days moved) after suspensions that extended the term: what began on or after a pause moves later by its
    length; the period running when it began just ends later."""
    out = [(b, e, 0) for b, e in spans]
    for pause in pauses:
        since, days = pause["from"], pause["days"]
        out = [(add_days(b, days), add_days(e, days) if e else e, moved + days) if b >= since
               else (b, add_days(e, days), moved) if e and e >= since else (b, e, moved) for b, e, moved in out]
    return out


def periods(sub: dict, today: str) -> list[dict]:
    """The rows a subscription should have. Cycles are counted from the start date, so month ends never drift."""
    start, expiry = sub["start_date"], sub["expiry_date"]
    if expiry and sub.get("extended_days"):
        expiry = add_days(expiry, -sub["extended_days"])   # the days added by suspensions are not charged again
    months = CYCLE_MONTHS.get(sub["billing_cycle"]) or sub["cycle_months"]
    if sub["billing_cycle"] == "one_time":
        spans = [(start, expiry)]
    else:
        horizon = add_months(today, OPEN_ENDED_AHEAD_MONTHS)
        spans, begin, n = [], start, 1
        while n <= MAX_ROWS:
            if expiry and begin > expiry:
                break
            if not expiry and spans and begin > horizon:
                break
            end = term_expiry(start, months * n)
            spans.append((begin, min(end, expiry) if expiry else end))
            begin, n = add_days(end, 1), n + 1

    rows = []
    for no, (begin, end, moved) in enumerate(_shifted(spans, (sub.get("pauses") or {}).get("items", [])), start=1):
        if sub["billing_mode"] == "advance":
            invoice = add_days(begin, -sub["invoice_lead_days"])
            due = begin
        else:
            invoice = add_days(end or begin, 1)
            due = add_days(invoice, sub["payment_terms_days"])
        if no == 1:
            invoice = add_days(sub["first_invoice_date"], moved)
            # billed after the period began (or in arrears): allow the payment terms from the invoice
            due = begin if sub["billing_mode"] == "advance" and invoice <= begin else add_days(invoice, sub["payment_terms_days"])
        rows.append({"period_no": no, "period_start": begin, "period_end": end, "invoice_date": invoice, "due_date": due})
    return rows


def sync(db, subscription_id, today: str) -> int:
    """Brings the unbilled rows of an ACTIVE subscription in line with it. Billed and void rows are never changed."""
    found = db.query("SELECT * FROM client_subscriptions WHERE id = $1 AND status = 'active' FOR UPDATE", [subscription_id]).rows
    if not found:
        return 0
    sub = found[0]
    wanted = periods(sub, today)
    for row in wanted:
        db.query(
            """INSERT INTO billing_schedules(workspace_id, subscription_id, period_no, period_start, period_end, invoice_date, due_date,
                                             amount, tax_amount, currency)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
               ON CONFLICT (subscription_id, period_no) DO UPDATE SET period_start = EXCLUDED.period_start, period_end = EXCLUDED.period_end,
                 invoice_date = EXCLUDED.invoice_date, due_date = EXCLUDED.due_date, amount = EXCLUDED.amount,
                 tax_amount = EXCLUDED.tax_amount, currency = EXCLUDED.currency
               WHERE billing_schedules.status = 'scheduled'""",
            [sub["workspace_id"], sub["id"], row["period_no"], row["period_start"], row["period_end"], row["invoice_date"], row["due_date"],
             sub["total_amount"], sub["tax_amount"], sub["currency"]])
    db.query("DELETE FROM billing_schedules WHERE subscription_id = $1 AND status = 'scheduled' AND period_no > $2", [subscription_id, len(wanted)])
    return len(wanted)


def void_from(db, subscription_id, day: str) -> int:
    """Cancellation: cycles that would start on or after the effective date are no longer owed."""
    return db.query("UPDATE billing_schedules SET status = 'void' WHERE subscription_id = $1 AND status = 'scheduled' AND period_start >= $2",
                    [subscription_id, day]).rowcount


def refresh_status(db, row_ids) -> None:
    """A row's status follows the live invoice that charges it. A released row is scheduled again, or void when the
    subscription was cancelled before that period."""
    ids = [str(i) for i in row_ids if i]
    if not ids:
        return
    rows = db.query(
        """UPDATE billing_schedules b SET status = COALESCE(
             (SELECT CASE WHEN i.status = 'paid' THEN 'paid' ELSE 'invoiced' END
                FROM invoice_items x JOIN invoices i ON i.id = x.invoice_id
               WHERE x.billing_schedule_id = b.id AND NOT x.is_void AND i.status <> 'cancelled' LIMIT 1),
             (SELECT CASE WHEN s.status = 'cancelled' AND b.period_start >= s.cancel_date THEN 'void' ELSE 'scheduled' END
                FROM client_subscriptions s WHERE s.id = b.subscription_id))
           WHERE b.id = ANY($1::uuid[]) AND b.status <> 'void'
           RETURNING b.subscription_id, b.status, (SELECT w.timezone FROM workspaces w WHERE w.id = b.workspace_id) AS timezone""", [ids]).rows
    # a released row may be out of date if the subscription changed while it was billed
    for sid, tz in {(r["subscription_id"], r["timezone"]) for r in rows if r["status"] == "scheduled"}:
        sync(db, sid, today_in(tz))


def has_billed_rows(db, subscription_id) -> bool:
    return bool(db.query("SELECT 1 FROM billing_schedules WHERE subscription_id = $1 AND status IN ('invoiced','paid') LIMIT 1",
                         [subscription_id]).rowcount)


def rows_for(db, subscription_id) -> list:
    rows = db.query(
        """SELECT b.*, i.id AS invoice_id, i.invoice_number FROM billing_schedules b
             LEFT JOIN invoice_items x ON x.billing_schedule_id = b.id AND NOT x.is_void
             LEFT JOIN invoices i ON i.id = x.invoice_id
            WHERE b.subscription_id = $1 ORDER BY b.period_no""", [subscription_id]).rows
    return [{"id": r["id"], "periodNo": r["period_no"], "periodStart": r["period_start"], "periodEnd": r["period_end"],
             "invoiceDate": r["invoice_date"], "dueDate": r["due_date"], "amount": r["amount"], "taxAmount": r["tax_amount"],
             "currency": r["currency"], "status": r["status"], "invoiceId": r["invoice_id"], "invoiceNumber": r["invoice_number"]} for r in rows]


def refresh_schedules() -> int:
    """Job: tops up open-ended subscriptions and fills in any active one that has no schedule yet."""
    due = query("""SELECT s.id, w.timezone FROM client_subscriptions s JOIN workspaces w ON w.id = s.workspace_id
                    WHERE s.status = 'active'
                      AND (s.expiry_date IS NULL OR NOT EXISTS (SELECT 1 FROM billing_schedules b WHERE b.subscription_id = s.id))""").rows
    for r in due:
        with_tx(lambda db, r=r: sync(db, r["id"], today_in(r["timezone"])))
    return len(due)
