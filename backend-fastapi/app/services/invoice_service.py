"""Invoice management for company workspaces: invoices for the renewal services we sell to our clients.

Lifecycle
  draft           built from one or more of a client's renewal terms (billing cycles) and/or free lines; editable.
  issued          numbered (INV-2026-0001), seller and customer details frozen, PDF generated and stored. Final:
                  only payments and cancellation change it (the database refuses anything else).
  partially_paid  some payments recorded, a balance remains.
  paid            fully settled.
  cancelled       withdrawn. Its lines are voided, which frees their billing cycles for a new invoice.
  "overdue" is not stored: it is an issued / partially paid invoice past its due date with a balance (computed on read).

One billing cycle (service_renewals row) is billed by at most one invoice that is not cancelled. The database enforces
it (uq_invoice_items_one_per_cycle); ensure_for_term() also takes a per-term advisory lock so concurrent or retried
reminder jobs wait for each other and reuse the invoice the first one made.
"""
from __future__ import annotations

import hashlib
import uuid
from datetime import datetime, timezone
from typing import Optional

from app.core.config import env
from app.core.errors import AppError, bad_request, conflict, not_found
from app.core.logging import logger
from app.database.session import pool, query, sqlstate, with_tx
from app.services import billing_schedule_service as schedule
from app.services import invoice_calc as calc
from app.services import invoice_pdf
from app.services.audit import audit
from app.services.client_dependent_service import SERVICE_LABEL
from app.services.clients_common import client_code, log_activity, service_code
from app.utils.dates import add_days, add_months, diff_days, today_in
from app.utils.pagination import like_pattern, page_rows

PERIOD_MONTHS = {"monthly": 1, "quarterly": 3, "half_yearly": 6, "yearly": 12}
IMAGE_TYPES = {"image/png": b"\x89PNG\r\n\x1a\n", "image/jpeg": b"\xff\xd8\xff"}
IMAGE_MAX_BYTES = 512 * 1024
ATTACHMENT_TYPES = {"application/pdf": (b"%PDF", "pdf"), "image/png": (b"\x89PNG", "png"), "image/jpeg": (b"\xff\xd8\xff", "jpg")}
OPEN_STATES = ("issued", "partially_paid")
FINAL_STATES = ("issued", "partially_paid", "paid")
TYPE_LABELS = {"tax_invoice": "Tax Invoice", "invoice": "Invoice", "proforma": "Proforma Invoice"}


def _uuid(v) -> bool:
    try:
        uuid.UUID(str(v))
        return True
    except (TypeError, ValueError):
        return False


# ================================================================== settings
SETTINGS_DEFAULTS = {
    "company_name": None, "address": None, "city": None, "state": None, "state_code": None, "postal_code": None, "country": None,
    "phone": None, "email": None, "website": None, "gstin": None, "pan": None, "signatory_name": None, "signatory_title": None,
    "number_prefix": "INV", "number_padding": 4, "number_reset": "yearly", "default_due_days": 15, "tax_mode": "gst", "tax_label": "Tax",
    "default_tax_rate": "18.00", "payment_terms": None, "bank_details": None, "terms_conditions": None, "footer_note": None,
    "auto_invoice": "off", "auto_invoice_days": 30, "attach_to_reminders": True,
}
# API name -> column
SETTINGS_FIELDS = {
    "companyName": "company_name", "address": "address", "city": "city", "state": "state", "stateCode": "state_code", "postalCode": "postal_code",
    "country": "country", "phone": "phone", "email": "email", "website": "website", "gstin": "gstin", "pan": "pan",
    "signatoryName": "signatory_name", "signatoryTitle": "signatory_title", "numberPrefix": "number_prefix", "numberPadding": "number_padding",
    "numberReset": "number_reset", "defaultDueDays": "default_due_days", "taxMode": "tax_mode", "taxLabel": "tax_label",
    "defaultTaxRate": "default_tax_rate", "paymentTerms": "payment_terms", "bankDetails": "bank_details", "termsConditions": "terms_conditions",
    "footerNote": "footer_note", "autoInvoice": "auto_invoice", "autoInvoiceDays": "auto_invoice_days", "attachToReminders": "attach_to_reminders",
}


def get_settings(db, workspace_id, with_images: bool = False) -> dict:
    cols = "*" if with_images else "workspace_id, " + ", ".join(SETTINGS_DEFAULTS) + ", (logo_data IS NOT NULL) AS has_logo, (signature_data IS NOT NULL) AS has_signature, updated_at"
    rows = db.query(f"SELECT {cols} FROM invoice_settings WHERE workspace_id = $1", [workspace_id]).rows
    out = dict(SETTINGS_DEFAULTS)
    if rows:
        out.update({k: v for k, v in rows[0].items()})
    out.setdefault("has_logo", bool(out.get("logo_data")))
    out.setdefault("has_signature", bool(out.get("signature_data")))
    return out


def settings_dto(s: dict) -> dict:
    out = {api: s.get(col) for api, col in SETTINGS_FIELDS.items()}
    out["hasLogo"] = bool(s.get("has_logo"))
    out["hasSignature"] = bool(s.get("has_signature"))
    out["updatedAt"] = s.get("updated_at")
    return out


def save_settings(ws, user, body: dict) -> dict:
    def run(db):
        cur = get_settings(db, ws.id)
        vals = {col: body[api] if api in body else cur.get(col) for api, col in SETTINGS_FIELDS.items()}
        cols = list(vals)
        params = [ws.id, user.id, *vals.values()]
        db.query(
            f"""INSERT INTO invoice_settings(workspace_id, updated_by, {', '.join(cols)}) VALUES ($1, $2, {', '.join(f'${i + 3}' for i in range(len(cols)))})
           ON CONFLICT (workspace_id) DO UPDATE SET updated_by = EXCLUDED.updated_by, updated_at = now(), {', '.join(f'{c} = EXCLUDED.{c}' for c in cols)}""",
            params)
        audit(db, workspace_id=ws.id, actor_id=user.id, action="invoice.settings_updated", entity_type="invoice_settings", entity_id=ws.id,
              metadata={"fields": sorted(k for k in body)})
        return settings_dto(get_settings(db, ws.id))
    return with_tx(run)


def save_image(ws, user, kind: str, data: Optional[bytes], content_type: str) -> dict:
    """kind: 'logo' | 'signature'. PNG or JPEG, checked by the file's signature."""
    if not data:
        raise bad_request("Empty upload")
    if len(data) > IMAGE_MAX_BYTES:
        raise AppError(413, "PAYLOAD_TOO_LARGE", "The image must be 512 KB or smaller")
    ctype = next((t for t, sig in IMAGE_TYPES.items() if data.startswith(sig)), None)
    if not ctype:
        raise bad_request("Upload a PNG or JPEG image")
    col = "logo" if kind == "logo" else "signature"

    def run(db):
        db.query(f"""INSERT INTO invoice_settings(workspace_id, {col}_data, {col}_type, updated_by) VALUES ($1, $2, $3, $4)
                    ON CONFLICT (workspace_id) DO UPDATE SET {col}_data = EXCLUDED.{col}_data, {col}_type = EXCLUDED.{col}_type,
                    updated_by = EXCLUDED.updated_by, updated_at = now()""", [ws.id, data, ctype, user.id])
        audit(db, workspace_id=ws.id, actor_id=user.id, action=f"invoice.{col}_uploaded", entity_type="invoice_settings", entity_id=ws.id)
        return settings_dto(get_settings(db, ws.id))
    return with_tx(run)


def remove_image(ws, user, kind: str) -> dict:
    col = "logo" if kind == "logo" else "signature"

    def run(db):
        db.query(f"UPDATE invoice_settings SET {col}_data = NULL, {col}_type = NULL, updated_by = $2, updated_at = now() WHERE workspace_id = $1", [ws.id, user.id])
        audit(db, workspace_id=ws.id, actor_id=user.id, action=f"invoice.{col}_removed", entity_type="invoice_settings", entity_id=ws.id)
        return settings_dto(get_settings(db, ws.id))
    return with_tx(run)


def read_image(ws, kind: str):
    col = "logo" if kind == "logo" else "signature"
    rows = query(f"SELECT {col}_data AS data, {col}_type AS type FROM invoice_settings WHERE workspace_id = $1", [ws.id]).rows
    if not rows or not rows[0]["data"]:
        raise not_found("No image uploaded")
    return bytes(rows[0]["data"]), rows[0]["type"]


def _company(settings: dict, workspace_name: str) -> dict:
    """The seller block printed on the invoice (frozen into the invoice when it is issued)."""
    s = settings
    return {
        "name": s.get("company_name") or workspace_name, "address": s.get("address"), "city": s.get("city"), "state": s.get("state"),
        "stateCode": s.get("state_code"), "postalCode": s.get("postal_code"), "country": s.get("country"), "phone": s.get("phone"),
        "email": s.get("email"), "website": s.get("website"), "gstin": s.get("gstin"), "pan": s.get("pan"),
        "signatoryName": s.get("signatory_name"), "signatoryTitle": s.get("signatory_title"),
        "bankDetails": s.get("bank_details"), "footerNote": s.get("footer_note"),
    }


# ================================================================== building lines
def _workspace(db, workspace_id) -> dict:
    rows = db.query("SELECT id, name, timezone, default_currency, status, type FROM workspaces WHERE id = $1", [workspace_id]).rows
    if not rows:
        raise not_found("Workspace not found")
    return rows[0]


def _customer_snapshot(db, workspace_id, client_id) -> dict:
    rows = db.query("SELECT * FROM clients WHERE id = $1 AND workspace_id = $2", [client_id, workspace_id]).rows
    if not rows:
        raise bad_request("Unknown client")
    c = rows[0]
    return {"id": c["id"], "code": client_code(c["seq_no"]), "companyName": c["company_name"], "contactPerson": c["contact_person"],
            "address": c["address"], "city": c["city"], "state": c["state"], "country": c["country"], "email": c["primary_email"],
            "phone": c["phone"], "gstin": c["gst_number"], "status": c["status"]}


_TERM_SQL = """SELECT t.id AS term_id, t.workspace_id, t.client_id, t.service_id, t.term_no, t.period_start, t.period_end, t.status AS term_status,
       t.currency, s.name AS service_name, s.domain_name, s.renewal_amount, s.renewal_period, s.custom_interval_months, s.status AS service_status,
       s.seq_no AS service_no, cat.name AS category_name
  FROM service_renewals t JOIN client_services s ON s.id = t.service_id LEFT JOIN service_categories cat ON cat.id = s.category_id
 WHERE t.id = $1 AND t.workspace_id = $2"""


def _term_line(db, workspace_id, term_id, settings: dict) -> dict:
    """The invoice line for renewing one billing cycle: the service's current renewal price for the next period."""
    rows = db.query(_TERM_SQL, [term_id, workspace_id]).rows
    if not rows:
        raise bad_request("Unknown renewal")
    t = rows[0]
    months = t["custom_interval_months"] if t["renewal_period"] == "custom" else PERIOD_MONTHS.get(t["renewal_period"], 12)
    return {
        "termId": t["term_id"], "serviceId": t["service_id"], "clientId": t["client_id"], "currency": t["currency"],
        "description": t["service_name"], "category": t["category_name"], "reference": t["domain_name"],
        "periodStart": t["period_end"], "periodEnd": add_months(t["period_end"], months), "renewalDate": t["period_end"],
        "quantity": "1", "unitPrice": t["renewal_amount"], "discount": "0",
        "taxRate": "0" if settings["tax_mode"] == "none" else str(settings["default_tax_rate"]),
        "_ref": f"{service_code(t['service_no'])} · Term {t['term_no']}",
    }


def _computed(lines: list[dict], tax_mode: str, supply_type: str):
    out = []
    for i, ln in enumerate(lines):
        try:
            a = calc.line_amounts(ln.get("quantity") or "1", ln.get("unitPrice") or "0", ln.get("discount") or "0", ln.get("taxRate") or "0", tax_mode)
        except ValueError as e:
            raise bad_request(str(e), {f"items.{i}.discount": str(e)})
        out.append({**ln, **a})
    return out, calc.totals(out, tax_mode, supply_type)


def _write_lines(db, workspace_id, invoice_id, client_id, lines: list[dict], tax_mode: str, supply_type: str) -> None:
    """Replaces a draft's lines and stores the recalculated totals."""
    if len(lines) > 200:
        raise bad_request("An invoice can have at most 200 lines")
    seen = set()
    currency = None
    row_ids = []
    for ln in lines:
        rid = ln.get("billingScheduleId")
        if rid:
            if rid in row_ids:
                raise bad_request("The same billing period is on this invoice twice")
            row_ids.append(rid)
            found = db.query(
                """SELECT s.client_id, b.currency, b.status FROM billing_schedules b
                     JOIN client_subscriptions s ON s.id = b.subscription_id WHERE b.id = $1 AND b.workspace_id = $2 FOR UPDATE OF b""",
                [rid, workspace_id]).rows
            if not found or found[0]["status"] == "void":
                raise bad_request("Unknown billing period")
            if found[0]["client_id"] != client_id:
                raise bad_request("Every billing period on an invoice must belong to the invoice's client")
            if currency and found[0]["currency"] != currency:
                raise bad_request("All lines on one invoice must be in the same currency")
            currency = found[0]["currency"]
        tid = ln.get("termId")
        if tid:
            if tid in seen:
                raise bad_request("The same renewal is on this invoice twice")
            seen.add(tid)
            rows = db.query("SELECT client_id, service_id, currency FROM service_renewals WHERE id = $1 AND workspace_id = $2", [tid, workspace_id]).rows
            if not rows:
                raise bad_request("Unknown renewal")
            if rows[0]["client_id"] != client_id:
                raise bad_request("Every renewal on an invoice must belong to the invoice's client")
            ln["serviceId"] = rows[0]["service_id"]
            if currency and rows[0]["currency"] != currency:
                raise bad_request("All renewals on one invoice must be in the same currency")
            currency = rows[0]["currency"]
    computed, tot = _computed(lines, tax_mode, supply_type)
    released = [r["billing_schedule_id"] for r in db.query(
        "SELECT billing_schedule_id FROM invoice_items WHERE invoice_id = $1 AND billing_schedule_id IS NOT NULL", [invoice_id]).rows]
    db.query("DELETE FROM invoice_items WHERE invoice_id = $1", [invoice_id])
    for pos, ln in enumerate(computed, start=1):
        try:
            db.query(
                """INSERT INTO invoice_items(workspace_id, invoice_id, position, service_id, service_renewal_id, description, category, reference,
               period_start, period_end, renewal_date, quantity, unit_price, discount, tax_rate, taxable_amount, tax_amount, total,
               billing_schedule_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)""",
                [workspace_id, invoice_id, pos, ln.get("serviceId"), ln.get("termId"), ln["description"], ln.get("category"), ln.get("reference"),
                 ln.get("periodStart"), ln.get("periodEnd"), ln.get("renewalDate"), str(calc.d(ln.get("quantity") or "1")), str(calc.r2(ln.get("unitPrice"))),
                 str(ln["discount"]), str(ln["taxRate"]), str(ln["taxable"]), str(ln["tax"]), str(ln["total"]), ln.get("billingScheduleId")])
        except Exception as e:  # noqa: BLE001
            if sqlstate(e) == "23505":
                raise conflict(f"\"{ln['description']}\" for this renewal period is already on another invoice")
            raise
    db.query(
        """UPDATE invoices SET subtotal = $2, discount_total = $3, taxable_amount = $4, cgst_amount = $5, sgst_amount = $6, igst_amount = $7,
          tax_total = $8, grand_total = $9, currency = COALESCE($10, currency) WHERE id = $1""",
        [invoice_id, str(tot["subtotal"]), str(tot["discount"]), str(tot["taxable"]), str(tot["cgst"]), str(tot["sgst"]), str(tot["igst"]),
         str(tot["tax"]), str(tot["grand"]), currency])
    schedule.refresh_status(db, [*released, *row_ids])


def _refresh_billing_rows(db, invoice_id) -> None:
    schedule.refresh_status(db, [r["billing_schedule_id"] for r in db.query(
        "SELECT billing_schedule_id FROM invoice_items WHERE invoice_id = $1 AND billing_schedule_id IS NOT NULL", [invoice_id]).rows])


def _default_due(invoice_date: str, lines: list[dict], due_days: int) -> str:
    """Due by the earliest renewal date on the invoice when that is still ahead, else the configured number of days."""
    dates = sorted(ln["renewalDate"] for ln in lines if ln.get("renewalDate"))
    if dates and dates[0] >= invoice_date:
        return dates[0]
    return add_days(invoice_date, due_days)


def _create(db, workspace_id, client_id, lines: list[dict], *, actor_id=None, origin="manual", d: Optional[dict] = None) -> str:
    d = d or {}
    ws = _workspace(db, workspace_id)
    settings = get_settings(db, workspace_id)
    customer = _customer_snapshot(db, workspace_id, client_id)
    if customer["status"] != "active":
        raise conflict("This client is inactive. Make it active before invoicing.")
    today = today_in(ws["timezone"])
    invoice_date = d.get("invoiceDate") or today
    due_date = d.get("dueDate") or _default_due(invoice_date, lines, settings["default_due_days"])
    if due_date < invoice_date:
        raise bad_request("The due date cannot be before the invoice date", {"dueDate": "Must be on or after the invoice date"})
    supply = d.get("supplyType") or (calc.supply_type_for(settings["state"], customer["state"]) if settings["tax_mode"] == "gst" else "intra")
    currency = next((ln["currency"] for ln in lines if ln.get("currency")), None) or d.get("currency") or ws["default_currency"]
    inv = db.query(
        """INSERT INTO invoices(workspace_id, client_id, invoice_type, invoice_date, due_date, currency, tax_mode, tax_label, supply_type,
           place_of_supply, notes, payment_terms, terms_conditions, customer_snapshot, origin, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id""",
        [workspace_id, client_id, d.get("invoiceType") or "tax_invoice", invoice_date, due_date, currency, settings["tax_mode"], settings["tax_label"],
         supply, d.get("placeOfSupply") or customer["state"] or settings["state"], d.get("notes"),
         d["paymentTerms"] if "paymentTerms" in d else settings["payment_terms"],
         d["termsConditions"] if "termsConditions" in d else settings["terms_conditions"], customer, origin, actor_id]).rows[0]
    _write_lines(db, workspace_id, inv["id"], client_id, lines, settings["tax_mode"], supply)
    audit(db, workspace_id=workspace_id, actor_id=actor_id, action="invoice.created", entity_type="invoice", entity_id=inv["id"],
          metadata={"origin": origin, "lines": len(lines), "terms": [ln["termId"] for ln in lines if ln.get("termId")]})
    return inv["id"]


# ================================================================== issue / PDF
def _next_number(db, workspace_id, settings: dict, invoice_date: str) -> str:
    period = invoice_date[:4] if settings["number_reset"] == "yearly" else "all"
    prefix = settings["number_prefix"]
    n = db.query(
        """INSERT INTO invoice_number_sequences(workspace_id, prefix, period, last_value) VALUES ($1, $2, $3, 1)
       ON CONFLICT (workspace_id, prefix, period) DO UPDATE SET last_value = invoice_number_sequences.last_value + 1, updated_at = now()
       RETURNING last_value""", [workspace_id, prefix, period]).rows[0]["last_value"]
    seq = f"{int(n):0{int(settings['number_padding'])}d}"
    return f"{prefix}-{period}-{seq}" if period != "all" else f"{prefix}-{seq}"


def _load(db, workspace_id, invoice_id, lock: bool = False):
    rows = db.query(f"SELECT * FROM invoices WHERE id = $1 AND workspace_id = $2{' FOR UPDATE' if lock else ''}", [invoice_id, workspace_id]).rows
    if not rows:
        raise not_found("Invoice not found")
    return rows[0]


def _items(db, invoice_id) -> list:
    return db.query(
        """SELECT i.*, t.term_no, s.seq_no AS service_no FROM invoice_items i
         LEFT JOIN service_renewals t ON t.id = i.service_renewal_id LEFT JOIN client_services s ON s.id = i.service_id
        WHERE i.invoice_id = $1 ORDER BY i.position""", [invoice_id]).rows


def _renewal_reference(items) -> Optional[str]:
    refs = [f"{service_code(i['service_no'])} · Term {i['term_no']}" for i in items if i.get("service_no") and i.get("term_no")]
    if not refs:
        return None
    return refs[0] if len(refs) == 1 else f"{refs[0]} +{len(refs) - 1} more"


def document(db, inv: dict) -> dict:
    """Everything the PDF prints, from the stored invoice (frozen details once issued)."""
    settings = get_settings(db, inv["workspace_id"], with_images=True)
    ws = _workspace(db, inv["workspace_id"])
    company = dict(inv["company_snapshot"]) if inv.get("company_snapshot") else _company(settings, ws["name"])
    company["logoData"] = bytes(settings["logo_data"]) if settings.get("logo_data") else None
    company["signatureData"] = bytes(settings["signature_data"]) if settings.get("signature_data") else None
    items = _items(db, inv["id"])
    lines = [{"gross": calc.r2(calc.d(i["quantity"]) * calc.d(i["unit_price"])), "discount": calc.d(i["discount"]), "taxable": calc.d(i["taxable_amount"]),
              "taxRate": calc.d(i["tax_rate"]), "tax": calc.d(i["tax_amount"]), "total": calc.d(i["total"])} for i in items]
    tot = calc.totals(lines, inv["tax_mode"], inv["supply_type"])
    balance = calc.d(inv["grand_total"]) - calc.d(inv["amount_paid"])
    return {
        "number": inv["invoice_number"], "invoiceType": inv["invoice_type"], "invoiceDate": inv["invoice_date"], "dueDate": inv["due_date"],
        "currency": inv["currency"], "taxMode": inv["tax_mode"], "taxLabel": inv["tax_label"], "supplyType": inv["supply_type"],
        "placeOfSupply": inv["place_of_supply"], "company": company, "customer": inv["customer_snapshot"] or {},
        "renewalReference": _renewal_reference(items),
        "items": [{"description": i["description"], "category": i["category"], "reference": i["reference"], "periodStart": i["period_start"],
                   "periodEnd": i["period_end"], "renewalDate": i["renewal_date"], "quantity": i["quantity"], "unitPrice": i["unit_price"],
                   "discount": i["discount"], "taxRate": i["tax_rate"], "taxableAmount": i["taxable_amount"], "taxAmount": i["tax_amount"],
                   "total": i["total"]} for i in items],
        # the stored totals are authoritative; the per-rate breakdown is derived from the stored lines
        "totals": {"subtotal": inv["subtotal"], "discount": inv["discount_total"], "taxable": inv["taxable_amount"], "cgst": inv["cgst_amount"],
                   "sgst": inv["sgst_amount"], "igst": inv["igst_amount"], "tax": inv["tax_total"], "grand": inv["grand_total"], "breakdown": tot["breakdown"]},
        "amountPaid": inv["amount_paid"], "balanceDue": str(balance), "amountInWords": calc.amount_in_words(inv["grand_total"], inv["currency"]),
        "paymentTerms": inv["payment_terms"], "bankDetails": company.get("bankDetails"), "notes": inv["notes"], "termsConditions": inv["terms_conditions"],
        "footerNote": company.get("footerNote"),
        "stamp": "DRAFT" if inv["status"] == "draft" else "CANCELLED" if inv["status"] == "cancelled" else None,
    }


def _pdf_rel(inv) -> str:
    return f"invoices/{inv['workspace_id']}/{inv['id']}.pdf"


def _store_pdf(db, inv: dict) -> bytes:
    data = invoice_pdf.render(document(db, inv))
    rel = _pdf_rel(inv)
    path = env.upload_dir / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_bytes(data)
    tmp.replace(path)
    db.query("UPDATE invoices SET pdf_path = $2, pdf_sha256 = $3, pdf_generated_at = now() WHERE id = $1", [inv["id"], rel, hashlib.sha256(data).hexdigest()])
    return data


def _issue(db, workspace_id, invoice_id, actor_id) -> dict:
    inv = _load(db, workspace_id, invoice_id, lock=True)
    if inv["status"] != "draft":
        raise conflict("Only a draft can be issued")
    if not db.query("SELECT 1 FROM invoice_items WHERE invoice_id = $1", [invoice_id]).rowcount:
        raise bad_request("Add at least one line before issuing")
    if calc.d(inv["grand_total"]) <= 0:
        raise bad_request("The invoice total must be more than zero")
    settings = get_settings(db, workspace_id)
    ws = _workspace(db, workspace_id)
    number = _next_number(db, workspace_id, settings, str(inv["invoice_date"]))
    customer = _customer_snapshot(db, workspace_id, inv["client_id"])
    inv = db.query(
        """UPDATE invoices SET status = 'issued', invoice_number = $2, company_snapshot = $3, customer_snapshot = $4, issued_at = now(), issued_by = $5
        WHERE id = $1 RETURNING *""", [invoice_id, number, _company(settings, ws["name"]), customer, actor_id]).rows[0]
    _store_pdf(db, inv)  # a PDF failure rolls the whole issue back, number included
    audit(db, workspace_id=workspace_id, actor_id=actor_id, action="invoice.issued", entity_type="invoice", entity_id=invoice_id,
          metadata={"number": number, "total": inv["grand_total"], "currency": inv["currency"]})
    log_activity(db, workspace_id=workspace_id, client_id=inv["client_id"], actor_id=actor_id, action="invoice.issued",
                 details={"invoiceId": invoice_id, "number": number, "total": inv["grand_total"], "currency": inv["currency"]})
    return inv


def pdf_for(db, inv: dict) -> bytes:
    """The PDF of an invoice. Issued invoices are served from the stored file (re-created from the frozen data if the file
    is missing or damaged); drafts and cancelled invoices are rendered on the fly with a DRAFT / CANCELLED mark."""
    if inv["status"] in FINAL_STATES:
        if inv.get("pdf_path"):
            path = (env.upload_dir / inv["pdf_path"]).resolve()
            if env.upload_dir.resolve() in path.parents and path.is_file():
                data = path.read_bytes()
                if hashlib.sha256(data).hexdigest() == inv.get("pdf_sha256"):
                    return data
        return _store_pdf(db, inv)
    return invoice_pdf.render(document(db, inv))


def pdf_filename(inv: dict) -> str:
    name = inv["invoice_number"] or f"Draft-{inv['seq_no']}"
    return f"{name}.pdf".replace("/", "-")


# ================================================================== DTOs + reads
def _display_status(r: dict, today: str) -> str:
    if r["status"] in OPEN_STATES and str(r["due_date"]) < today and calc.d(r["grand_total"]) > calc.d(r["amount_paid"]):
        return "overdue"
    return r["status"]


def invoice_dto(r: dict, today: str) -> dict:
    cust = r.get("customer_snapshot") or {}
    return {
        "id": r["id"], "number": r["seq_no"], "invoiceNumber": r["invoice_number"], "invoiceType": r["invoice_type"], "status": r["status"],
        "displayStatus": _display_status(r, today), "clientId": r["client_id"], "clientName": r.get("company_name") or cust.get("companyName"),
        "invoiceDate": r["invoice_date"], "dueDate": r["due_date"], "currency": r["currency"], "taxMode": r["tax_mode"], "taxLabel": r["tax_label"],
        "supplyType": r["supply_type"], "placeOfSupply": r["place_of_supply"],
        "subtotal": r["subtotal"], "discountTotal": r["discount_total"], "taxableAmount": r["taxable_amount"], "cgstAmount": r["cgst_amount"],
        "sgstAmount": r["sgst_amount"], "igstAmount": r["igst_amount"], "taxTotal": r["tax_total"], "grandTotal": r["grand_total"],
        "amountPaid": r["amount_paid"], "balanceDue": str(calc.d(r["grand_total"]) - calc.d(r["amount_paid"])),
        "renewalReference": r.get("renewal_ref"), "lineCount": int(r.get("line_count") or 0), "origin": r["origin"],
        "hasPdf": bool(r.get("pdf_path")), "issuedAt": r["issued_at"], "cancelledAt": r["cancelled_at"], "cancelReason": r["cancel_reason"],
        "createdAt": r["created_at"], "updatedAt": r["updated_at"],
    }


def _ws_today(db, workspace_id) -> str:
    return today_in(_workspace(db, workspace_id)["timezone"])


_LIST = """SELECT i.*, c.company_name, li.line_count, li.renewal_ref,
    CASE WHEN i.status IN ('issued','partially_paid') AND i.due_date < $2::date AND i.grand_total > i.amount_paid THEN 'overdue' ELSE i.status END AS display_status,
    (i.grand_total - i.amount_paid) AS balance
  FROM invoices i JOIN clients c ON c.id = i.client_id
  LEFT JOIN LATERAL (
    SELECT count(*) AS line_count,
           (SELECT 'SVC-' || lpad(s.seq_no::text, 4, '0') || ' · Term ' || t.term_no
              FROM invoice_items x JOIN service_renewals t ON t.id = x.service_renewal_id JOIN client_services s ON s.id = t.service_id
             WHERE x.invoice_id = i.id ORDER BY x.position LIMIT 1) AS renewal_ref
      FROM invoice_items x WHERE x.invoice_id = i.id) li ON true
 WHERE i.workspace_id = $1"""

_SORTS = {"number": "seq_no", "invoiceNumber": "invoice_number", "date": "invoice_date", "due": "due_date", "amount": "grand_total",
          "paid": "amount_paid", "balance": "balance", "client": "lower(company_name)", "created": "created_at", "status": "display_status"}


def list_invoices(ws, f: dict):
    today = today_in(ws.timezone)
    params: list = [ws.id, today]
    where: list[str] = []

    def add(sql, v):
        params.append(v)
        where.append(sql.replace("?", f"${len(params)}"))

    if f.get("q"):
        params.append(like_pattern(f["q"]))
        n = len(params)
        where.append(f"""(invoice_number ILIKE ${n} OR company_name ILIKE ${n} OR renewal_ref ILIKE ${n}
                     OR EXISTS (SELECT 1 FROM invoice_items x WHERE x.invoice_id = x_inv.id AND (x.description ILIKE ${n} OR x.reference ILIKE ${n})))""")
    if f.get("status") == "unpaid":
        where.append("status IN ('issued','partially_paid')")
    elif f.get("status"):
        add("display_status = ?", f["status"])
    if f.get("clientId"):
        add("client_id = ?", f["clientId"])
    if f.get("serviceId"):
        add("EXISTS (SELECT 1 FROM invoice_items x WHERE x.invoice_id = x_inv.id AND x.service_id = ?)", f["serviceId"])
    if f.get("from_"):
        add("invoice_date >= ?", f["from_"])
    if f.get("to"):
        add("invoice_date <= ?", f["to"])
    if f.get("dueFrom"):
        add("due_date >= ?", f["dueFrom"])
    if f.get("dueTo"):
        add("due_date <= ?", f["dueTo"])
    sort = _SORTS.get(f.get("sort") or "number", "seq_no")
    sql = (f"SELECT *, COUNT(*) OVER() AS total FROM ({_LIST}) x_inv {'WHERE ' + ' AND '.join(where) if where else ''} "
           f"ORDER BY {sort} {'ASC' if f.get('order') == 'asc' else 'DESC'} NULLS LAST, seq_no DESC")
    rows, meta = page_rows(sql, params, f["page"], f["pageSize"])
    totals = query(f"""SELECT currency, SUM(grand_total) AS invoiced, SUM(amount_paid) AS paid, SUM(grand_total - amount_paid) AS balance
                        FROM ({_LIST}) x_inv {'WHERE ' + ' AND '.join(where) + ' AND' if where else 'WHERE'} status <> 'cancelled' AND status <> 'draft'
                       GROUP BY currency ORDER BY currency""", params).rows
    return {"items": [invoice_dto(r, today) for r in rows], "meta": meta,
            "totals": [{"currency": t["currency"], "invoiced": t["invoiced"], "paid": t["paid"], "balance": t["balance"]} for t in totals]}


def item_dto(i: dict) -> dict:
    return {"id": i["id"], "position": i["position"], "termId": i["service_renewal_id"], "billingScheduleId": i["billing_schedule_id"],
            "serviceId": i["service_id"],
            "serviceCode": service_code(i["service_no"]) if i.get("service_no") else None, "termNo": i.get("term_no"),
            "description": i["description"], "category": i["category"], "reference": i["reference"], "periodStart": i["period_start"],
            "periodEnd": i["period_end"], "renewalDate": i["renewal_date"], "quantity": i["quantity"], "unitPrice": i["unit_price"],
            "discount": i["discount"], "taxRate": i["tax_rate"], "taxableAmount": i["taxable_amount"], "taxAmount": i["tax_amount"],
            "total": i["total"], "isVoid": i["is_void"]}


def payment_dto(p: dict) -> dict:
    return {"id": p["id"], "number": p["seq_no"], "invoiceId": p["invoice_id"], "paymentDate": p["payment_date"], "amount": p["amount"],
            "currency": p["currency"], "method": p["method"], "transactionRef": p["transaction_ref"], "notes": p["notes"],
            "hasAttachment": bool(p["attachment_path"] or p.get("client_attachment")),
            "clientPaymentId": p.get("client_payment_id"), "receiptNumber": p.get("receipt_number"), "recordedBy": p["recorded_by"], "recordedByName": p.get("recorded_name"),
            "createdAt": p["created_at"]}


def get_detail(ws, invoice_id) -> dict:
    today = today_in(ws.timezone)
    rows = query(f"{_LIST} AND i.id = $3", [ws.id, today, invoice_id]).rows
    if not rows:
        raise not_found("Invoice not found")
    inv = rows[0]
    out = invoice_dto(inv, today)
    out["customer"] = inv["customer_snapshot"]
    out["company"] = inv["company_snapshot"]
    out["notes"] = inv["notes"]
    out["paymentTerms"] = inv["payment_terms"]
    out["termsConditions"] = inv["terms_conditions"]
    out["amountInWords"] = calc.amount_in_words(inv["grand_total"], inv["currency"])
    from app.services import client_payment_service as payment_service
    out["clientCredit"] = str(payment_service.credit_of(pool, ws.id, inv["client_id"], inv["currency"]))
    items = _items(pool, invoice_id)
    out["items"] = [item_dto(i) for i in items]
    out["renewalReference"] = _renewal_reference(items)
    out["payments"] = [payment_dto(p) for p in query(
        """SELECT p.*, u.full_name AS recorded_name, cp.receipt_number, cp.attachment_path AS client_attachment
             FROM invoice_payments p LEFT JOIN users u ON u.id = p.recorded_by LEFT JOIN client_payments cp ON cp.id = p.client_payment_id
          WHERE p.invoice_id = $1 AND p.workspace_id = $2 ORDER BY p.payment_date, p.seq_no""", [invoice_id, ws.id]).rows]
    out["emails"] = [{"id": e["id"], "kind": e["kind"], "recipient": e["recipient_email"], "subject": e["subject"], "status": e["status"],
                      "attachment": e["attachment_name"], "error": e["error"], "createdAt": e["created_at"]} for e in query(
        "SELECT * FROM invoice_email_logs WHERE invoice_id = $1 AND workspace_id = $2 ORDER BY created_at DESC LIMIT 100", [invoice_id, ws.id]).rows]
    out["queuedEmails"] = int(query("SELECT count(*) AS n FROM client_notification_logs WHERE invoice_id = $1 AND status IN ('pending','processing')",
                                    [invoice_id]).rows[0]["n"])
    out["history"] = [{"action": a["action"], "actorName": a["full_name"], "metadata": a["metadata"], "createdAt": a["created_at"]} for a in query(
        """SELECT a.action, a.metadata, a.created_at, u.full_name FROM audit_logs a LEFT JOIN users u ON u.id = a.actor_user_id
          WHERE a.workspace_id = $1 AND a.entity_type = 'invoice' AND a.entity_id = $2 ORDER BY a.created_at DESC, a.id DESC LIMIT 200""",
        [ws.id, invoice_id]).rows]
    return out


def billable_terms(ws, client_id) -> list:
    """A client's open billing cycles that are not on a live invoice yet (for the create screen)."""
    rows = query(
        """SELECT t.id, t.term_no, t.period_end, t.currency, s.id AS service_id, s.seq_no AS service_no, s.name, s.domain_name, s.renewal_amount
         FROM service_renewals t JOIN client_services s ON s.id = t.service_id
        WHERE t.workspace_id = $1 AND t.client_id = $2 AND t.status = 'current' AND s.status <> 'cancelled'
          AND NOT EXISTS (SELECT 1 FROM invoice_items x WHERE x.service_renewal_id = t.id AND NOT x.is_void)
        ORDER BY t.period_end, s.name""", [ws.id, client_id]).rows
    return [{"termId": r["id"], "termNo": r["term_no"], "serviceId": r["service_id"], "serviceCode": service_code(r["service_no"]), "serviceName": r["name"],
             "domainName": r["domain_name"], "renewalDate": r["period_end"], "amount": r["renewal_amount"], "currency": r["currency"]} for r in rows]


# ================================================================== writes (staff)
def _clean_lines(items: list[dict]) -> list[dict]:
    return [{k: v for k, v in it.items() if v is not None} for it in items or []]


def create(ws, user, body: dict) -> dict:
    def run(db):
        if not db.query("SELECT 1 FROM clients WHERE id = $1 AND workspace_id = $2", [body["clientId"], ws.id]).rowcount:
            raise bad_request("Unknown client", {"clientId": "Unknown client"})
        settings = get_settings(db, ws.id)
        lines = [_term_line(db, ws.id, tid, settings) for tid in body.get("termIds") or []]
        lines += _clean_lines(body.get("items"))
        if not lines:
            raise bad_request("Choose at least one renewal or add a line")
        inv_id = _create(db, ws.id, body["clientId"], lines, actor_id=user.id, origin="manual", d=body)
        if body.get("issue"):
            _issue(db, ws.id, inv_id, user.id)
        return inv_id
    try:
        inv_id = with_tx(run)
    except Exception as e:  # noqa: BLE001
        if sqlstate(e) == "23505":
            raise conflict("One of these renewals is already on another invoice")
        raise
    return get_detail(ws, inv_id)


def update_draft(ws, user, invoice_id, patch: dict) -> dict:
    def run(db):
        inv = _load(db, ws.id, invoice_id, lock=True)
        if inv["status"] != "draft":
            raise conflict("Issued invoices cannot be edited. Cancel it and create a new one if it is wrong.")
        sets, params = [], [invoice_id]
        for api, col in (("invoiceType", "invoice_type"), ("invoiceDate", "invoice_date"), ("dueDate", "due_date"), ("notes", "notes"),
                         ("paymentTerms", "payment_terms"), ("termsConditions", "terms_conditions"), ("supplyType", "supply_type"),
                         ("placeOfSupply", "place_of_supply")):
            if api in patch:
                params.append(patch[api])
                sets.append(f"{col} = ${len(params)}")
        params.append(_customer_snapshot(db, ws.id, inv["client_id"]))
        sets.append(f"customer_snapshot = ${len(params)}")
        inv = db.query(f"UPDATE invoices SET {', '.join(sets)} WHERE id = $1 RETURNING *", params).rows[0]
        if str(inv["due_date"]) < str(inv["invoice_date"]):
            raise bad_request("The due date cannot be before the invoice date", {"dueDate": "Must be on or after the invoice date"})
        if "items" in patch:
            lines = _clean_lines(patch["items"])
            if not lines:
                raise bad_request("An invoice needs at least one line")
        else:
            lines = [{"termId": i["service_renewal_id"], "billingScheduleId": i["billing_schedule_id"], "description": i["description"], "category": i["category"], "reference": i["reference"],
                      "periodStart": i["period_start"], "periodEnd": i["period_end"], "renewalDate": i["renewal_date"], "quantity": i["quantity"],
                      "unitPrice": i["unit_price"], "discount": i["discount"], "taxRate": i["tax_rate"]} for i in _items(db, invoice_id)]
        _write_lines(db, ws.id, invoice_id, inv["client_id"], lines, inv["tax_mode"], inv["supply_type"])
        audit(db, workspace_id=ws.id, actor_id=user.id, action="invoice.draft_updated", entity_type="invoice", entity_id=invoice_id,
              metadata={"fields": sorted(patch)})
    try:
        with_tx(run)
    except Exception as e:  # noqa: BLE001
        if sqlstate(e) == "23505":
            raise conflict("One of these renewals is already on another invoice")
        raise
    return get_detail(ws, invoice_id)


def issue(ws, user, invoice_id) -> dict:
    with_tx(lambda db: _issue(db, ws.id, invoice_id, user.id))
    return get_detail(ws, invoice_id)


def cancel(ws, user, invoice_id, reason: str, can_manage: bool) -> dict:
    """Drafts can be discarded by anyone who may write invoices. Issued invoices stay on record (their number is kept, so
    the sequence has no gaps); cancelling one needs an owner or admin and is refused once a payment is recorded."""
    def run(db):
        inv = _load(db, ws.id, invoice_id, lock=True)
        if inv["status"] == "cancelled":
            raise conflict("This invoice is already cancelled")
        if inv["status"] != "draft":
            if not can_manage:
                raise AppError(403, "FORBIDDEN", "Only an owner or admin can cancel an issued invoice")
            if calc.d(inv["amount_paid"]) > 0:
                raise conflict("This invoice has payments recorded against it and cannot be cancelled")
        db.query("UPDATE invoice_items SET is_void = true WHERE invoice_id = $1", [invoice_id])
        db.query("UPDATE invoices SET status = 'cancelled', cancelled_at = now(), cancelled_by = $2, cancel_reason = $3 WHERE id = $1",
                 [invoice_id, user.id, reason])
        _refresh_billing_rows(db, invoice_id)
        # emails about it that have not gone out yet are withdrawn
        db.query("UPDATE client_notification_logs SET status = 'cancelled' WHERE invoice_id = $1 AND status = 'pending'", [invoice_id])
        audit(db, workspace_id=ws.id, actor_id=user.id, action="invoice.cancelled", entity_type="invoice", entity_id=invoice_id,
              metadata={"reason": reason, "number": inv["invoice_number"], "wasStatus": inv["status"]})
        log_activity(db, workspace_id=ws.id, client_id=inv["client_id"], actor_id=user.id, action="invoice.cancelled",
                     details={"invoiceId": invoice_id, "number": inv["invoice_number"], "reason": reason})
    with_tx(run)
    return get_detail(ws, invoice_id)


def record_payment(ws, user, invoice_id, p: dict) -> dict:
    def run(db):
        inv = _load(db, ws.id, invoice_id, lock=True)
        if inv["status"] not in OPEN_STATES:
            raise conflict("Payments can be recorded only on an issued invoice with a balance due"
                           if inv["status"] != "paid" else "This invoice is already paid in full")
        amount = calc.r2(p["amount"])
        balance = calc.d(inv["grand_total"]) - calc.d(inv["amount_paid"])
        if amount <= 0:
            raise bad_request("Enter the amount received", {"amount": "Must be more than zero"})
        if amount > balance:
            raise bad_request(f"This is more than the balance due ({inv['currency']} {balance}). To keep the extra as client credit, "
                              "use Receive payment on the Receipts & Credit page.", {"amount": f"At most {balance}"})
        if p.get("paymentDate") and str(p["paymentDate"]) < str(inv["invoice_date"]):
            raise bad_request("The payment date cannot be before the invoice date", {"paymentDate": "On or after the invoice date"})
        from app.services import client_payment_service as payment_service
        client_payment, rows = payment_service.create_in_tx(db, ws.id, user.id, inv["client_id"], p, inv["currency"], [(inv, amount)])
        return {**rows[0], "receipt_number": client_payment["receipt_number"]}
    pay = with_tx(run)
    return {"payment": payment_dto(pay), "invoice": get_detail(ws, invoice_id)}


def save_payment_attachment(ws, user, invoice_id, payment_id, data: Optional[bytes]) -> None:
    if not data:
        raise bad_request("Empty upload")
    kind = next(((m, ext) for m, (sig, ext) in ATTACHMENT_TYPES.items() if data.startswith(sig)), None)
    if not kind:
        raise bad_request("The attachment must be a PDF, PNG or JPEG file")
    rows = query("SELECT id FROM invoice_payments WHERE id = $1 AND invoice_id = $2 AND workspace_id = $3", [payment_id, invoice_id, ws.id]).rows
    if not rows:
        raise not_found("Payment not found")
    rel = f"invoices/{ws.id}/payments/{payment_id}.{kind[1]}"
    path = env.upload_dir / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    query("UPDATE invoice_payments SET attachment_path = $2, attachment_type = $3 WHERE id = $1", [payment_id, rel, kind[0]])
    audit(None, workspace_id=ws.id, actor_id=user.id, action="invoice.payment_attachment_added", entity_type="invoice", entity_id=invoice_id,
          metadata={"paymentId": payment_id})


def read_payment_attachment(ws, invoice_id, payment_id):
    rows = query(
        """SELECT COALESCE(p.attachment_path, cp.attachment_path) AS attachment_path, COALESCE(p.attachment_type, cp.attachment_type) AS attachment_type
             FROM invoice_payments p LEFT JOIN client_payments cp ON cp.id = p.client_payment_id
            WHERE p.id = $1 AND p.invoice_id = $2 AND p.workspace_id = $3""", [payment_id, invoice_id, ws.id]).rows
    if not rows or not rows[0]["attachment_path"]:
        raise not_found("No attachment on file")
    root = env.upload_dir.resolve()
    path = (root / rows[0]["attachment_path"]).resolve()
    if root not in path.parents or not path.is_file():
        raise not_found("No attachment on file")
    return path.read_bytes(), rows[0]["attachment_type"]


def get_pdf(ws, invoice_id):
    def run(db):
        inv = _load(db, ws.id, invoice_id)
        return pdf_for(db, inv), pdf_filename(inv)
    return with_tx(run)


# ================================================================== email
def client_recipients(db, inv: dict) -> list[str]:
    """The client's primary address, contacts who receive renewal emails, and extra addresses on the invoiced services."""
    c = db.query("SELECT primary_email FROM clients WHERE id = $1", [inv["client_id"]]).rows
    contacts = db.query("SELECT email FROM client_contacts WHERE client_id = $1 AND is_active AND receives_renewal_emails", [inv["client_id"]]).rows
    extra = db.query(
        """SELECT unnest(s.client_notification_emails) AS email FROM client_services s
         WHERE s.id IN (SELECT service_id FROM invoice_items WHERE invoice_id = $1)""", [inv["id"]]).rows
    emails = [*(r["primary_email"] for r in c), *(r["email"] for r in contacts), *(r["email"] for r in extra)]
    return list(dict.fromkeys(str(e).strip().lower() for e in emails if e))


def _payment_status_label(inv: dict, today: str) -> str:
    st = _display_status(inv, today)
    return {"issued": "Unpaid", "partially_paid": "Partially paid", "paid": "Paid", "overdue": "Overdue", "draft": "Draft", "cancelled": "Cancelled"}[st]


def compose_email(db, inv: dict, days: Optional[int] = None) -> dict:
    """Subject and body of an email that carries the invoice, worded from System configuration > Reminder emails (kind 'invoice')."""
    from app.notifications.client_email_templates import format_amount, long_date
    from app.services import email_content
    from app.services.client_schedule import client_settings
    items = _items(db, inv["id"])
    ws = _workspace(db, inv["workspace_id"])
    today = today_in(ws["timezone"])
    company = inv.get("company_snapshot") or _company(get_settings(db, inv["workspace_id"]), ws["name"])
    cs = client_settings(db, inv["workspace_id"])
    first = next((i for i in items if i["renewal_date"]), items[0] if items else None)
    service = (first["description"] if first else "your services") + (f" and {len(items) - 1} more" if len(items) > 1 else "")
    renewal = first["renewal_date"] if first and first["renewal_date"] else None
    if days is None and renewal:
        days = diff_days(renewal, today)
    phrase = ("is due for renewal" if days is None else "is due for renewal today" if days == 0
              else "has passed its renewal date and is now overdue" if days < 0 else "is approaching its renewal date")
    cust = inv.get("customer_snapshot") or {}
    balance = calc.d(inv["grand_total"]) - calc.d(inv["amount_paid"])
    details = [("Customer", cust.get("companyName") or ""), ("Service", service), *([("Renewal Date", long_date(renewal))] if renewal else []),
               ("Invoice Number", inv["invoice_number"] or "Draft"), ("Invoice Date", long_date(inv["invoice_date"])), ("Due Date", long_date(inv["due_date"])),
               ("Invoice Amount", format_amount(inv["grand_total"], inv["currency"])), ("Balance Due", format_amount(balance, inv["currency"])),
               ("Payment Status", _payment_status_label(inv, today))]
    contact = " | ".join(x for x in (company.get("phone"), company.get("email"), company.get("website")) if x)
    instructions = "\n".join(x for x in (inv.get("payment_terms"), (f"Bank details:\n{company['bankDetails']}" if company.get("bankDetails") else None)) if x)
    v = {
        "customer": cust.get("companyName") or "", "contact_person": cust.get("contactPerson") or "", "company": company.get("name") or ws["name"],
        "service": service, "renewal_date": long_date(renewal) if renewal else "", "invoice_number": inv["invoice_number"] or "Draft",
        "invoice_date": long_date(inv["invoice_date"]), "due_date": long_date(inv["due_date"]), "amount": format_amount(inv["grand_total"], inv["currency"]),
        "balance": format_amount(balance, inv["currency"]), "payment_status": _payment_status_label(inv, today), "timing_phrase": phrase,
        "details": "\n".join(f"- {k}: {val}" for k, val in details), "payment_instructions": instructions or "Please contact us for payment details.",
        "company_contact": contact, "signature": cs["emailSignature"] or cs["senderName"] or company.get("name") or ws["name"],
    }
    k = email_content.get_content(db)["invoice"]
    return {"subject": email_content.fill(k["subject"], v)[:300], "text": email_content.fill(k["body"], v)}


def queue_send(ws, user, invoice_id, recipients: Optional[list[str]] = None) -> dict:
    """Queues the invoice email (PDF attached by the worker when it sends). Sending again simply queues another email."""
    def run(db):
        inv = _load(db, ws.id, invoice_id, lock=True)
        if inv["status"] not in FINAL_STATES:
            raise conflict("Issue the invoice before emailing it" if inv["status"] == "draft" else "A cancelled invoice cannot be emailed")
        to = list(dict.fromkeys(e.strip().lower() for e in recipients)) if recipients else client_recipients(db, inv)
        if not to:
            raise conflict("This client has no email address to send to")
        from app.services.subscription_reminder_service import invoice_message
        msg = invoice_message(db, ws.id, invoice_id) or compose_email(db, inv)
        run_id = str(uuid.uuid4())
        now = datetime.now(timezone.utc)
        for addr in to:
            db.query(
                """INSERT INTO client_notification_logs(workspace_id, client_id, audience, template, recipient_email, subject, body_text, dedupe_key,
                  origin, triggered_by, invoice_id, scheduled_for, next_attempt_at)
               VALUES ($1,$2,'client','invoice',$3,$4,$5,$6,'manual',$7,$8,$9,$9)""",
                [ws.id, inv["client_id"], addr, msg["subject"], msg["text"], f"invoice:{invoice_id}:{run_id}:{addr}", user.id, invoice_id, now])
        audit(db, workspace_id=ws.id, actor_id=user.id, action="invoice.email_queued", entity_type="invoice", entity_id=invoice_id,
              metadata={"recipients": to})
        return {"queued": len(to), "recipients": to}
    return with_tx(run)


def log_email(db, n: dict, invoice_id, status: str, attachment: Optional[dict], error: Optional[str] = None) -> None:
    db.query(
        """INSERT INTO invoice_email_logs(workspace_id, invoice_id, client_notification_log_id, kind, recipient_email, subject, status,
          attachment_name, attachment_sha256, error, triggered_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)""",
        [n["workspace_id"], invoice_id, n["id"], "invoice" if n["template"] == "invoice" else "reminder", n["recipient_email"], n["subject"], status,
         attachment["filename"] if attachment else None, hashlib.sha256(attachment["content"]).hexdigest() if attachment else None,
         (error or "")[:500] or None, n.get("triggered_by")])


# ================================================================== automation
def _invoice_for_term(db, term_id) -> Optional[dict]:
    rows = db.query(
        """SELECT i.* FROM invoices i JOIN invoice_items x ON x.invoice_id = i.id
        WHERE x.service_renewal_id = $1 AND NOT x.is_void AND i.status <> 'cancelled' LIMIT 1""", [term_id]).rows
    return rows[0] if rows else None


def ensure_for_term(term_id, *, mode: Optional[str] = None, actor_id=None, workspace_id=None) -> Optional[dict]:
    """The invoice for one billing cycle, creating it when there is none.

    mode: 'draft' / 'issue' force that outcome for a missing invoice; None follows the workspace's automatic setting
    ('off' creates nothing). Safe to call from retries and from several workers at once: a per-term advisory lock makes
    the callers queue, and the unique index catches anything that slips past it, so one cycle never gets two invoices.
    """
    def run(db):
        db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [f"invoice-term:{term_id}"])
        found = _invoice_for_term(db, term_id)
        if found:
            return found
        rows = db.query(
            """SELECT t.workspace_id, t.client_id, t.status AS term_status, s.status AS service_status, c.status AS client_status, w.type, w.status AS ws_status
             FROM service_renewals t JOIN client_services s ON s.id = t.service_id JOIN clients c ON c.id = t.client_id JOIN workspaces w ON w.id = t.workspace_id
            WHERE t.id = $1 AND ($2::uuid IS NULL OR t.workspace_id = $2)""", [term_id, workspace_id]).rows
        if not rows:
            raise not_found("Renewal not found")
        t = rows[0]
        if t["type"] != "company" or t["term_status"] != "current" or t["service_status"] == "cancelled" or t["client_status"] != "active":
            if mode:
                raise conflict("Only the open renewal of an active service and client can be invoiced")
            return None
        settings = get_settings(db, t["workspace_id"])
        m = mode or settings["auto_invoice"]
        if m == "off":
            return None
        line = _term_line(db, t["workspace_id"], term_id, settings)
        if calc.d(line["unitPrice"]) <= 0:
            if mode:
                raise conflict("This service has no renewal amount to invoice")
            return None
        inv_id = _create(db, t["workspace_id"], t["client_id"], [line], actor_id=actor_id, origin="manual" if actor_id else "auto")
        if m == "issue":
            return _issue(db, t["workspace_id"], inv_id, actor_id)
        return _load(db, t["workspace_id"], inv_id)
    try:
        return with_tx(run)
    except Exception as e:  # noqa: BLE001
        if sqlstate(e) == "23505":   # someone else created it between our check and insert: use theirs
            return _invoice_for_term(pool, term_id)
        raise


def _invoice_for_row(db, row_id) -> Optional[dict]:
    rows = db.query(
        """SELECT i.* FROM invoices i JOIN invoice_items x ON x.invoice_id = i.id
        WHERE x.billing_schedule_id = $1 AND NOT x.is_void AND i.status <> 'cancelled' LIMIT 1""", [row_id]).rows
    return rows[0] if rows else None


def ensure_for_billing_row(row_id, *, mode: Optional[str] = None, actor_id=None, workspace_id=None) -> Optional[dict]:
    """The invoice for one billing schedule row, created when there is none. `mode` as in ensure_for_term()."""
    def run(db):
        db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [f"invoice-row:{row_id}"])
        found = _invoice_for_row(db, row_id)
        if found:
            return found
        rows = db.query(
            f"""SELECT b.*, s.client_id, s.seq_no AS subscription_no, s.quantity, s.unit_price, s.discount_amount, s.tax_rate,
                      {SERVICE_LABEL} AS service_name, cat.name AS category_name, w.timezone, s.status AS subscription_status
                 FROM billing_schedules b JOIN client_subscriptions s ON s.id = b.subscription_id JOIN services v ON v.id = s.service_id
                 LEFT JOIN service_categories cat ON cat.id = v.category_id JOIN workspaces w ON w.id = b.workspace_id
                WHERE b.id = $1 AND ($2::uuid IS NULL OR b.workspace_id = $2)""", [row_id, workspace_id]).rows
        if not rows:
            raise not_found("Billing period not found")
        b = rows[0]
        if b["status"] != "scheduled":
            raise conflict("This billing period cannot be invoiced")
        if b["subscription_status"] == "suspended":
            if mode or actor_id:
                raise conflict("This subscription is suspended. Resume it before invoicing.")
            return None
        settings = get_settings(db, b["workspace_id"])
        m = mode or settings["auto_invoice"]
        if m == "off":
            return None
        if calc.d(b["amount"]) <= 0:
            if mode:
                raise conflict("There is nothing to charge for this period")
            return None
        if settings["tax_mode"] == "none" and calc.d(b["tax_amount"]) > 0:
            raise conflict("This subscription charges tax, but tax is switched off in Invoice settings")
        line = {
            "billingScheduleId": b["id"], "currency": b["currency"], "description": b["service_name"], "category": b["category_name"],
            "reference": f"SUB-{int(b['subscription_no']):04d}", "periodStart": b["period_start"], "periodEnd": b["period_end"],
            "quantity": b["quantity"], "unitPrice": b["unit_price"], "discount": b["discount_amount"], "taxRate": b["tax_rate"],
        }
        if _computed([line], settings["tax_mode"], "intra")[1]["grand"] != calc.d(b["amount"]):
            raise conflict("The invoice amount does not match the billing schedule. Edit and save the subscription, then try again.")
        # the schedule's due date is kept, so a period invoiced late shows as overdue
        invoice_date = min(today_in(b["timezone"]), str(b["due_date"]))
        inv_id = _create(db, b["workspace_id"], b["client_id"], [line], actor_id=actor_id, origin="manual" if actor_id else "auto",
                         d={"invoiceDate": invoice_date, "dueDate": str(b["due_date"])})
        if m == "issue":
            return _issue(db, b["workspace_id"], inv_id, actor_id)
        return _load(db, b["workspace_id"], inv_id)

    try:
        return with_tx(run)
    except Exception as e:  # noqa: BLE001
        if sqlstate(e) == "23505":
            return _invoice_for_row(pool, row_id)
        raise


def from_billing_row(ws, user, row_id, issue_now: bool) -> dict:
    existing = query("SELECT 1 FROM billing_schedules WHERE id = $1 AND workspace_id = $2", [row_id, ws.id]).rowcount
    if not existing:
        raise not_found("Billing period not found")
    found = _invoice_for_row(pool, row_id)
    inv = found or ensure_for_billing_row(row_id, mode="issue" if issue_now else "draft", actor_id=user.id, workspace_id=ws.id)
    return get_detail(ws, inv["id"])


def generate_billing_row_invoices(db=pool) -> int:
    """Rows whose invoice date has arrived (not older than 30 days), for companies with automatic invoices on."""
    rows = db.query(
        """SELECT b.id, b.workspace_id FROM billing_schedules b
             JOIN client_subscriptions s ON s.id = b.subscription_id JOIN clients c ON c.id = s.client_id
             JOIN workspaces w ON w.id = b.workspace_id JOIN invoice_settings st ON st.workspace_id = b.workspace_id
            WHERE st.auto_invoice <> 'off' AND w.status = 'active' AND c.status = 'active' AND s.status NOT IN ('draft','suspended')
              AND b.status = 'scheduled' AND b.amount > 0
              AND b.invoice_date <= (now() AT TIME ZONE w.timezone)::date
              AND b.invoice_date >= (now() AT TIME ZONE w.timezone)::date - 30
            ORDER BY b.invoice_date LIMIT 200""").rows
    made = 0
    for r in rows:
        try:
            if ensure_for_billing_row(r["id"], workspace_id=r["workspace_id"]):
                made += 1
        except Exception as e:  # noqa: BLE001
            logger.warning("automatic invoice for billing row %s failed: %s", r["id"], e)
    return made


def discard_drafts_from(db, workspace_id, user_id, subscription_id, day: str) -> None:
    """A cancelled subscription: unsent drafts for periods that will no longer be owed are withdrawn."""
    drafts = db.query(
        """SELECT DISTINCT i.id FROM invoices i JOIN invoice_items x ON x.invoice_id = i.id
             JOIN billing_schedules b ON b.id = x.billing_schedule_id
            WHERE i.status = 'draft' AND b.subscription_id = $1 AND b.period_start >= $2""", [subscription_id, day]).rows
    for d in drafts:
        db.query("UPDATE invoice_items SET is_void = true WHERE invoice_id = $1", [d["id"]])
        db.query("UPDATE invoices SET status = 'cancelled', cancelled_at = now(), cancelled_by = $2, cancel_reason = $3 WHERE id = $1",
                 [d["id"], user_id, "Subscription cancelled"])
        _refresh_billing_rows(db, d["id"])
        audit(db, workspace_id=workspace_id, actor_id=user_id, action="invoice.cancelled", entity_type="invoice", entity_id=d["id"],
              metadata={"reason": "Subscription cancelled", "wasStatus": "draft"})


def reminder_attachment(db, n: dict) -> Optional[dict]:
    """For a queued client email: the invoice PDF to attach and the invoice wording, or None to send it as queued.

    template 'invoice'          a staff-requested invoice email: always carries its invoice.
    template 'client_reminder'  a renewal reminder: carries the invoice of that billing cycle when the workspace attaches
                                invoices to reminders. A missing invoice is created per the automatic setting; a draft is never
                                sent (the reminder then goes out as a plain reminder that does not mention an invoice).
    Raises when the invoice or its PDF cannot be produced, so the caller can retry instead of sending a wrong email.
    """
    if n["template"] == "documents":
        from app.services import client_document_service
        return client_document_service.email_attachments(db, n)
    if n["audience"] != "client":
        return None
    if n["template"] == "portal_link":
        from app.services import client_portal_service
        return client_portal_service.email_attachment(db, n)
    if n["template"] == "quotation":
        from app.services import quotation_service
        return quotation_service.email_attachment(db, n)
    if n["template"] == "statement":
        from app.services import statement_service
        return statement_service.email_attachment(db, n)
    if n["template"] in ("subscription_reminder", "renewal_confirmation"):
        from app.services import subscription_reminder_service
        return subscription_reminder_service.email_attachment(db, n)
    if n["template"] == "receipt":
        from app.services import client_payment_service as payment_service
        return payment_service.email_attachment(db, n)
    if n["template"] == "invoice":
        inv = _load(db, n["workspace_id"], n["invoice_id"]) if n.get("invoice_id") else None
        if not inv:
            raise RuntimeError("the invoice for this email no longer exists")
        if inv["status"] not in FINAL_STATES:
            raise RuntimeError("the invoice is not issued")
        msg = {"subject": n["subject"], "text": n["body_text"]}
    elif n["template"] == "client_reminder" and n.get("service_renewal_id"):
        settings = get_settings(db, n["workspace_id"])
        if not settings["attach_to_reminders"]:
            return None
        inv = _invoice_for_term(db, n["service_renewal_id"])
        if not inv:
            inv = ensure_for_term(n["service_renewal_id"], workspace_id=n["workspace_id"])
        if not inv or inv["status"] not in FINAL_STATES:
            return None
        msg = compose_email(db, inv, n.get("days_before"))
    else:
        return None
    data = with_tx(lambda tx: pdf_for(tx, _load(tx, n["workspace_id"], inv["id"])))
    if not data or not data.startswith(b"%PDF"):
        raise RuntimeError("the invoice PDF could not be generated")
    return {"invoice": inv, "subject": msg["subject"], "text": msg["text"],
            "attachment": {"filename": pdf_filename(inv), "content": data, "mime": "application/pdf"}}


def generate_due_invoices(db=pool, now: Optional[datetime] = None) -> int:
    """Worker job: prepares the invoice for every open billing cycle that falls inside its workspace's automatic window."""
    rows = db.query(
        """SELECT t.id, t.workspace_id FROM service_renewals t
         JOIN client_services s ON s.id = t.service_id JOIN clients c ON c.id = t.client_id
         JOIN workspaces w ON w.id = t.workspace_id JOIN invoice_settings st ON st.workspace_id = t.workspace_id
        WHERE st.auto_invoice <> 'off' AND w.type = 'company' AND w.status = 'active' AND t.status = 'current'
          AND s.status <> 'cancelled' AND c.status = 'active' AND s.renewal_amount > 0
          AND t.period_end <= (now() AT TIME ZONE w.timezone)::date + st.auto_invoice_days
          AND t.period_end >= (now() AT TIME ZONE w.timezone)::date - 30
          AND NOT EXISTS (SELECT 1 FROM invoice_items x WHERE x.service_renewal_id = t.id AND NOT x.is_void)
        LIMIT 200""").rows
    made = 0
    for r in rows:
        try:
            if ensure_for_term(r["id"], workspace_id=r["workspace_id"]):
                made += 1
        except Exception as e:  # noqa: BLE001  one bad record must not stop the rest; the next run retries it
            logger.warning("automatic invoice for term %s failed: %s", r["id"], e)
    return made + generate_billing_row_invoices(db)


def from_term(ws, user, term_id, issue_now: bool) -> dict:
    """Staff generate the invoice for a service's billing cycle (or open the one that already exists)."""
    if not query("SELECT 1 FROM service_renewals WHERE id = $1 AND workspace_id = $2", [term_id, ws.id]).rowcount:
        raise not_found("Renewal not found")
    inv = ensure_for_term(term_id, mode="issue" if issue_now else "draft", actor_id=user.id, workspace_id=ws.id)
    return get_detail(ws, inv["id"])
