"""Money received from clients: one payment across several invoices, overpayment kept as client credit, receipts.

A client_payments row is the money received (it has the receipt number). Each application of it to an invoice is an
invoice_payments row. Credit = payment amount minus what has been applied.
"""
from __future__ import annotations

import uuid
from datetime import datetime, timezone
from typing import Optional

from app.core.config import env
from app.core.errors import bad_request, conflict, not_found
from app.database.session import pool, query, with_tx
from app.services import invoice_calc as calc
from app.services import invoice_service as invoices
from app.services import receipt_pdf
from app.services import subscription_reminder_service as reminders
from app.services.audit import audit
from app.services.clients_common import log_activity
from app.utils.dates import today_in
from app.utils.pagination import like_pattern, page_rows

METHOD_LABELS = {"bank_transfer": "Bank transfer", "duitnow": "DuitNow", "fpx": "FPX", "upi": "UPI", "cash": "Cash", "cheque": "Cheque",
                 "card": "Card", "other": "Other"}
RECEIPT_PREFIX = "RCP"


# ------------------------------------------------------------------ writing
def _next_receipt_number(db, workspace_id, payment_date: str) -> str:
    settings = invoices.get_settings(db, workspace_id)
    period = payment_date[:4] if settings["number_reset"] == "yearly" else "all"
    # '#' is not allowed in an invoice prefix, so receipts never share a counter with invoices
    n = db.query(
        """INSERT INTO invoice_number_sequences(workspace_id, prefix, period, last_value) VALUES ($1, $2, $3, 1)
       ON CONFLICT (workspace_id, prefix, period) DO UPDATE SET last_value = invoice_number_sequences.last_value + 1, updated_at = now()
       RETURNING last_value""", [workspace_id, f"#{RECEIPT_PREFIX}", period]).rows[0]["last_value"]
    seq = f"{int(n):0{int(settings['number_padding'])}d}"
    return f"{RECEIPT_PREFIX}-{period}-{seq}" if period != "all" else f"{RECEIPT_PREFIX}-{seq}"


def _apply(db, user_id, payment: dict, inv: dict, amount, applied_on: str) -> tuple[dict, str]:
    """Puts `amount` of a client payment against a locked, open invoice."""
    row = db.query(
        """INSERT INTO invoice_payments(workspace_id, invoice_id, client_payment_id, payment_date, amount, currency, method,
                                        transaction_ref, notes, recorded_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *""",
        [inv["workspace_id"], inv["id"], payment["id"], applied_on, str(amount), inv["currency"], payment["method"],
         payment["transaction_ref"], payment["notes"], user_id]).rows[0]
    paid = calc.d(inv["amount_paid"]) + amount
    status = "paid" if paid >= calc.d(inv["grand_total"]) else "partially_paid"
    db.query("UPDATE invoices SET amount_paid = $2, status = $3 WHERE id = $1", [inv["id"], str(paid), status])
    invoices._refresh_billing_rows(db, inv["id"])
    audit(db, workspace_id=inv["workspace_id"], actor_id=user_id, action="invoice.payment_recorded", entity_type="invoice", entity_id=inv["id"],
          metadata={"paymentId": row["id"], "amount": str(amount), "method": payment["method"], "status": status})
    log_activity(db, workspace_id=inv["workspace_id"], client_id=inv["client_id"], actor_id=user_id, action="invoice.payment_recorded",
                 details={"invoiceId": inv["id"], "number": inv["invoice_number"], "amount": str(amount), "currency": inv["currency"], "status": status})
    return row, status


def create_in_tx(db, workspace_id, user_id, client_id, p: dict, currency: str, applications: list) -> tuple[dict, list]:
    """Records the money and applies it. `applications` is [(locked invoice row, Decimal amount)].
    Returns the client payment and the invoice_payments rows."""
    amount = calc.r2(p["amount"])
    applied = sum((a for _, a in applications), calc.ZERO)
    if amount <= 0:
        raise bad_request("Enter the amount received", {"amount": "Must be more than zero"})
    if applied > amount:
        raise bad_request("You applied more than the amount received", {"allocations": f"At most {amount} in total"})
    ws = invoices._workspace(db, workspace_id)
    settings = invoices.get_settings(db, workspace_id)
    receipt = {
        "company": invoices._company(settings, ws["name"]),
        "customer": invoices._customer_snapshot(db, workspace_id, client_id),
        "lines": [{"invoiceNumber": inv["invoice_number"], "amount": str(a)} for inv, a in applications],
        "credit": str(amount - applied),
    }
    payment_date = str(p["paymentDate"])
    payment = db.query(
        """INSERT INTO client_payments(workspace_id, client_id, receipt_number, payment_date, amount, currency, method, transaction_ref,
                                       notes, receipt, recorded_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *""",
        [workspace_id, client_id, _next_receipt_number(db, workspace_id, payment_date), payment_date, str(amount), currency, p["method"],
         p.get("transactionRef"), p.get("notes"), receipt, user_id]).rows[0]
    rows = [_apply(db, user_id, payment, inv, a, payment_date)[0] for inv, a in applications]
    audit(db, workspace_id=workspace_id, actor_id=user_id, action="payment.received", entity_type="client_payment", entity_id=payment["id"],
          metadata={"receipt": payment["receipt_number"], "amount": str(amount), "invoices": len(rows)})
    if p.get("sendReceipt"):
        _queue_receipt(db, user_id, payment)
    return payment, rows


def _open_invoice(db, workspace_id, invoice_id) -> dict:
    inv = invoices._load(db, workspace_id, invoice_id, lock=True)
    if inv["status"] not in invoices.OPEN_STATES:
        raise conflict("Payments can be recorded only on an issued invoice with a balance due")
    return inv


def receive(ws, user, body: dict) -> dict:
    """One amount from a client. `allocations` None = oldest due invoices first; [] = keep it all as credit."""
    def run(db):
        if not db.query("SELECT 1 FROM clients WHERE id = $1 AND workspace_id = $2", [body["clientId"], ws.id]).rowcount:
            raise bad_request("Unknown client", {"clientId": "Unknown client"})
        currency = body.get("currency") or invoices._workspace(db, ws.id)["default_currency"]
        amount = calc.r2(body["amount"])
        applications = []
        if body.get("allocations") is None:
            left = amount
            for inv in db.query(
                    """SELECT * FROM invoices WHERE workspace_id = $1 AND client_id = $2 AND currency = $3 AND status IN ('issued','partially_paid')
                        ORDER BY due_date, seq_no FOR UPDATE""", [ws.id, body["clientId"], currency]).rows:
                take = min(left, calc.d(inv["grand_total"]) - calc.d(inv["amount_paid"]))
                if take > 0:
                    applications.append((inv, take))
                    left -= take
        else:
            wanted = body["allocations"]
            if len({a["invoiceId"] for a in wanted}) != len(wanted):
                raise bad_request("The same invoice is listed twice")
            for a in sorted(wanted, key=lambda x: x["invoiceId"]):
                inv = _open_invoice(db, ws.id, a["invoiceId"])
                if inv["client_id"] != body["clientId"]:
                    raise bad_request("Every invoice must belong to the client who paid")
                if inv["currency"] != currency:
                    raise bad_request(f"{inv['invoice_number']} is in {inv['currency']}, not {currency}")
                take = calc.r2(a["amount"])
                balance = calc.d(inv["grand_total"]) - calc.d(inv["amount_paid"])
                if take <= 0 or take > balance:
                    raise bad_request(f"{inv['invoice_number']}: apply between 0.01 and {balance}", {"allocations": f"At most {balance}"})
                applications.append((inv, take))
        payment, _ = create_in_tx(db, ws.id, user.id, body["clientId"], body, currency, applications)
        return payment["id"]
    return get_one(ws, with_tx(run))


def _credit_payments(db, workspace_id, client_id, currency: str, lock: bool = False) -> list:
    """The client's payments that still have money not applied, oldest first."""
    if lock:
        db.query("SELECT id FROM client_payments WHERE workspace_id = $1 AND client_id = $2 AND currency = $3 ORDER BY id FOR UPDATE",
                 [workspace_id, client_id, currency])
    return db.query(
        """SELECT * FROM (SELECT p.*, p.amount - COALESCE((SELECT SUM(a.amount) FROM invoice_payments a WHERE a.client_payment_id = p.id), 0) AS credit
                            FROM client_payments p WHERE p.workspace_id = $1 AND p.client_id = $2 AND p.currency = $3) x
            WHERE credit > 0 ORDER BY payment_date, seq_no""", [workspace_id, client_id, currency]).rows


def credit_of(db, workspace_id, client_id, currency: str):
    return sum((calc.d(p["credit"]) for p in _credit_payments(db, workspace_id, client_id, currency)), calc.ZERO)


def apply_credit(ws, user, invoice_id) -> dict:
    def run(db):
        inv = _open_invoice(db, ws.id, invoice_id)
        sources = _credit_payments(db, ws.id, inv["client_id"], inv["currency"], lock=True)
        if not sources:
            raise conflict("This client has no credit to use")
        today = today_in(ws.timezone)
        for payment in sources:
            balance = calc.d(inv["grand_total"]) - calc.d(inv["amount_paid"])
            if balance <= 0:
                break
            take = min(balance, calc.d(payment["credit"]))
            _apply(db, user.id, payment, inv, take, today)
            inv = invoices._load(db, ws.id, invoice_id)
    with_tx(run)
    return invoices.get_detail(ws, invoice_id)


# ------------------------------------------------------------------ reading
_LIST = """SELECT p.*, c.company_name, u.full_name AS recorded_name,
    COALESCE((SELECT SUM(a.amount) FROM invoice_payments a WHERE a.client_payment_id = p.id), 0) AS applied,
    (p.attachment_path IS NOT NULL
       OR EXISTS (SELECT 1 FROM invoice_payments a WHERE a.client_payment_id = p.id AND a.attachment_path IS NOT NULL)) AS has_attachment,
    (SELECT string_agg(i.invoice_number, ', ' ORDER BY i.invoice_number)
       FROM (SELECT DISTINCT invoice_id FROM invoice_payments a WHERE a.client_payment_id = p.id) a JOIN invoices i ON i.id = a.invoice_id) AS invoice_numbers
  FROM client_payments p JOIN clients c ON c.id = p.client_id LEFT JOIN users u ON u.id = p.recorded_by
 WHERE p.workspace_id = $1"""


def _dto(r: dict) -> dict:
    return {"id": r["id"], "number": r["seq_no"], "receiptNumber": r["receipt_number"], "clientId": r["client_id"], "clientName": r["company_name"],
            "paymentDate": r["payment_date"], "amount": r["amount"], "currency": r["currency"], "method": r["method"],
            "transactionRef": r["transaction_ref"], "notes": r["notes"], "applied": str(calc.r2(r["applied"])),
            "credit": str(calc.r2(calc.d(r["amount"]) - calc.d(r["applied"]))), "invoiceNumbers": r["invoice_numbers"],
            "hasAttachment": bool(r["has_attachment"]), "recordedByName": r["recorded_name"], "createdAt": r["created_at"]}


def list_payments(ws, f: dict):
    params: list = [ws.id]
    where = ""
    if f.get("clientId"):
        params.append(f["clientId"])
        where += f" AND p.client_id = ${len(params)}"
    if f.get("q"):
        params.append(like_pattern(f["q"]))
        n = len(params)
        where += f" AND (p.receipt_number ILIKE ${n} OR p.transaction_ref ILIKE ${n} OR c.company_name ILIKE ${n})"
    sql = f"SELECT *, COUNT(*) OVER() AS total FROM ({_LIST}{where}) x ORDER BY seq_no DESC"
    rows, meta = page_rows(sql, params, f["page"], f["pageSize"])
    return [_dto(r) for r in rows], meta


def get_one(ws, payment_id) -> dict:
    rows = query(f"{_LIST} AND p.id = $2", [ws.id, payment_id]).rows
    if not rows:
        raise not_found("Payment not found")
    return _dto(rows[0])


def open_for_client(ws, client_id) -> dict:
    """What the Receive payment screen needs: the client's unpaid invoices and any credit."""
    rows = query(
        """SELECT id, invoice_number, due_date, currency, grand_total, grand_total - amount_paid AS balance FROM invoices
            WHERE workspace_id = $1 AND client_id = $2 AND status IN ('issued','partially_paid') ORDER BY due_date, seq_no""",
        [ws.id, client_id]).rows
    credit = query(
        """SELECT p.currency, SUM(p.amount - COALESCE((SELECT SUM(a.amount) FROM invoice_payments a WHERE a.client_payment_id = p.id), 0)) AS amount
             FROM client_payments p WHERE p.workspace_id = $1 AND p.client_id = $2 GROUP BY p.currency ORDER BY p.currency""",
        [ws.id, client_id]).rows
    return {"invoices": [{"id": r["id"], "invoiceNumber": r["invoice_number"], "dueDate": r["due_date"], "currency": r["currency"],
                          "grandTotal": r["grand_total"], "balance": r["balance"]} for r in rows],
            "credit": [{"currency": c["currency"], "amount": str(calc.r2(c["amount"]))} for c in credit if calc.d(c["amount"]) > 0]}


# ------------------------------------------------------------------ receipt
def _load(db, workspace_id, payment_id) -> dict:
    rows = db.query("SELECT * FROM client_payments WHERE id = $1 AND workspace_id = $2", [payment_id, workspace_id]).rows
    if not rows:
        raise not_found("Payment not found")
    return rows[0]


def receipt_document(db, payment: dict) -> dict:
    settings = invoices.get_settings(db, payment["workspace_id"], with_images=True)
    stored = payment["receipt"]
    company = dict(stored["company"])
    company["logoData"] = bytes(settings["logo_data"]) if settings.get("logo_data") else None
    return {"number": payment["receipt_number"], "paymentDate": str(payment["payment_date"]), "amount": payment["amount"],
            "currency": payment["currency"], "method": METHOD_LABELS[payment["method"]], "reference": payment["transaction_ref"],
            "company": company, "customer": stored["customer"], "lines": stored["lines"], "credit": stored["credit"]}


def _pdf(db, payment: dict) -> tuple[bytes, str]:
    return receipt_pdf.render(receipt_document(db, payment)), f"{payment['receipt_number']}.pdf".replace("/", "-")


def get_receipt(ws, payment_id) -> tuple[bytes, str]:
    return _pdf(pool, _load(pool, ws.id, payment_id))


# ------------------------------------------------------------------ email
def _recipients(db, client_id) -> list[str]:
    primary = db.query("SELECT primary_email AS email FROM clients WHERE id = $1", [client_id]).rows
    contacts = db.query("SELECT email FROM client_contacts WHERE client_id = $1 AND is_active AND receives_renewal_emails", [client_id]).rows
    return list(dict.fromkeys(str(r["email"]).strip().lower() for r in [*primary, *contacts] if r["email"]))


def _queue_receipt(db, user_id, payment: dict) -> list[str]:
    to = _recipients(db, payment["client_id"])
    company = payment["receipt"]["company"]["name"]
    customer = payment["receipt"]["customer"]
    message = reminders.render(db, payment["workspace_id"], "receipt", {
        "client": customer.get("companyName"), "contact_person": customer.get("contactPerson") or customer.get("companyName"), "company": company,
        "amount": f"{payment['currency']} {calc.r2(payment['amount']):,}", "receipt_number": payment["receipt_number"]})
    run_id = str(uuid.uuid4())
    now = datetime.now(timezone.utc)
    for addr in to:
        db.query(
            """INSERT INTO client_notification_logs(workspace_id, client_id, audience, template, recipient_email, subject, body_text, dedupe_key,
                  origin, triggered_by, client_payment_id, scheduled_for, next_attempt_at)
               VALUES ($1,$2,'client','receipt',$3,$4,$5,$6,'manual',$7,$8,$9,$9)""",
            [payment["workspace_id"], payment["client_id"], addr, message["subject"], message["text"], f"receipt:{payment['id']}:{run_id}:{addr}", user_id,
             payment["id"], now])
    return to


def send_receipt(ws, user, payment_id) -> dict:
    def run(db):
        payment = _load(db, ws.id, payment_id)
        to = _queue_receipt(db, user.id, payment)
        if not to:
            raise conflict("This client has no email address to send to")
        audit(db, workspace_id=ws.id, actor_id=user.id, action="payment.receipt_queued", entity_type="client_payment", entity_id=payment_id,
              metadata={"recipients": to})
        return {"queued": len(to), "recipients": to}
    return with_tx(run)


def email_attachment(db, n: dict) -> dict:
    """For a queued 'receipt' email: the PDF to attach (same shape as invoice_service.reminder_attachment)."""
    payment = _load(db, n["workspace_id"], n["client_payment_id"])
    data, name = _pdf(db, payment)
    return {"invoice": None, "subject": n["subject"], "text": n["body_text"],
            "attachment": {"filename": name, "content": data, "mime": "application/pdf"}}


# ------------------------------------------------------------------ payment slip
def save_attachment(ws, user, payment_id, data: Optional[bytes]) -> None:
    if not data:
        raise bad_request("Empty upload")
    kind = next(((m, ext) for m, (sig, ext) in invoices.ATTACHMENT_TYPES.items() if data.startswith(sig)), None)
    if not kind:
        raise bad_request("The attachment must be a PDF, PNG or JPEG file")
    _load(pool, ws.id, payment_id)
    rel = f"invoices/{ws.id}/payments/{payment_id}.{kind[1]}"
    path = env.upload_dir / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    query("UPDATE client_payments SET attachment_path = $2, attachment_type = $3 WHERE id = $1", [payment_id, rel, kind[0]])
    audit(None, workspace_id=ws.id, actor_id=user.id, action="payment.attachment_added", entity_type="client_payment", entity_id=payment_id)


def read_attachment(ws, payment_id) -> tuple[bytes, str]:
    payment = _load(pool, ws.id, payment_id)
    found = payment if payment["attachment_path"] else next(iter(query(
        "SELECT attachment_path, attachment_type FROM invoice_payments WHERE client_payment_id = $1 AND attachment_path IS NOT NULL LIMIT 1",
        [payment_id]).rows), None)
    root = env.upload_dir.resolve()
    path = (root / found["attachment_path"]).resolve() if found else None
    if not path or root not in path.parents or not path.is_file():
        raise not_found("No attachment on file")
    return path.read_bytes(), found["attachment_type"]
