"""Renewal quotations (scope 4.6.13). Amounts are worked out the same way a renewal works them out, so the invoices of an
approved renewal match the quotation. A quotation creates no invoice and no money owed. The client answers by email or phone and
staff record the answer (a link in the email is Phase 2)."""
from __future__ import annotations

import uuid
from datetime import datetime, timezone
from decimal import Decimal

from app.core.errors import conflict, not_found
from app.database.session import pool, query, with_tx
from app.services import billing_schedule_service as schedule
from app.services import client_subscription_service as subs
from app.services import invoice_service, quotation_pdf
from app.services.client_dependent_service import SERVICE_LABEL
from app.services.client_schedule import client_email_allowed, client_settings
from app.services.clients_common import log_activity
from app.utils.dates import add_days, today_in

_CYCLES = {"monthly": "Monthly", "quarterly": "Quarterly", "half_yearly": "Half-yearly", "yearly": "Yearly", "one_time": "One-time"}


def _number(seq) -> str:
    return f"QT-{int(seq):04d}"


def _dto(r: dict, today: str) -> dict:
    doc = r["doc"]
    return {"id": r["id"], "number": _number(r["seq_no"]), "date": doc["date"], "startDate": doc["startDate"], "expiryDate": doc["expiryDate"],
            "unitPrice": r["unit_price"], "termMonths": r["term_months"], "totalPerBill": r["total_per_bill"], "termTotal": r["term_total"],
            "currency": r["currency"], "validUntil": r["valid_until"], "status": r["status"],
            "answeredByClient": r["status"] != "open" and r["decided_by"] is None,
            "lapsed": r["status"] == "open" and str(r["valid_until"]) < today}


def list_for(ws, subscription_id) -> list:
    subs.get_one(ws, subscription_id)
    rows = query("SELECT * FROM renewal_quotations WHERE subscription_id = $1 AND workspace_id = $2 ORDER BY seq_no DESC",
                 [subscription_id, ws.id]).rows
    return [_dto(r, today_in(ws.timezone)) for r in rows]


def create(ws, user, subscription_id, d: dict) -> list:
    today = today_in(ws.timezone)

    def run(db):
        old = subs._locked(db, ws, subscription_id)
        if old["status"] != "active" or not old["expiry_date"]:
            raise conflict("A quotation needs an active subscription with an expiry date")
        if subs._renewed(db, subscription_id):
            raise conflict("This subscription has already been renewed")
        term = d.get("termMonths") or old["term_months"]
        if not term:
            raise conflict("Enter the length of the new term in months")
        price = d["unitPrice"] if d.get("unitPrice") is not None else old["unit_price"]
        start = add_days(str(old["expiry_date"]), 1)
        values = subs._values({
            "details": old["details"]["values"], "quantity": old["quantity"], "unitPrice": price, "discountType": old["discount_type"],
            "discountValue": old["discount_value"], "taxRate": old["tax_rate"], "startDate": start, "expiryDate": None,
            "billingCycle": old["billing_cycle"], "cycleMonths": old["cycle_months"], "autoRenew": old["auto_renew"],
        }, {**old, "term_months": term, "tax_applicable": old["tax_applicable"] or Decimal(old["tax_rate"]) > 0}, old["details"]["fields"])
        bills = len(schedule.periods({**old, **values, "extended_days": 0, "pauses": {"items": []}}, today))
        total = Decimal(str(values["total_amount"]))
        info = db.query(f"""SELECT {SERVICE_LABEL} AS service FROM client_subscriptions s JOIN services v ON v.id = s.service_id
                             WHERE s.id = $1""", [subscription_id]).rows[0]
        settings = invoice_service.get_settings(db, ws.id)
        company = invoice_service._company(settings, invoice_service._workspace(db, ws.id)["name"])
        cycle = old["billing_cycle"]
        doc = {
            "date": today, "startDate": start, "expiryDate": values["expiry_date"], "service": info["service"],
            "subscriptionNumber": f"SUB-{int(old['seq_no']):04d}", "billing": _CYCLES.get(cycle) or f"Every {old['cycle_months']} months",
            "quantity": f"{Decimal(str(old['quantity'])).normalize():f}", "unitPrice": str(price), "discount": str(values["discount_amount"]),
            "tax": str(values["tax_amount"]), "taxRate": f"{Decimal(str(values['tax_rate'])).normalize():f}",
            "taxLabel": settings.get("tax_label") or "Tax", "totalPerBill": str(total), "bills": bills, "termTotal": str(total * bills),
            "currency": old["currency"], "validUntil": add_days(today, d["validDays"]), "note": d.get("note"),
            "company": company, "customer": invoice_service._customer_snapshot(db, ws.id, old["client_id"]), "footerNote": company.get("footerNote"),
        }
        row = db.query("""INSERT INTO renewal_quotations(workspace_id, subscription_id, client_id, unit_price, term_months, total_per_bill,
                             term_total, currency, valid_until, doc, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id, seq_no""",
                       [ws.id, subscription_id, old["client_id"], price, term, total, total * bills, old["currency"], doc["validUntil"],
                        doc, user.id]).rows[0]
        log_activity(db, workspace_id=ws.id, client_id=old["client_id"], actor_id=user.id, action="quotation.created",
                     details={"id": row["id"], "number": _number(row["seq_no"])})

    with_tx(run)
    return list_for(ws, subscription_id)


def _load(db, ws, subscription_id, quotation_id, lock: bool = False) -> dict:
    rows = db.query(f"SELECT * FROM renewal_quotations WHERE id = $1 AND subscription_id = $2 AND workspace_id = $3{' FOR UPDATE' if lock else ''}",
                    [quotation_id, subscription_id, ws.id]).rows
    if not rows:
        raise not_found("Quotation not found")
    return rows[0]


def _render(db, row: dict) -> tuple[bytes, str]:
    settings = invoice_service.get_settings(db, row["workspace_id"], with_images=True)
    doc = {**row["doc"], "number": _number(row["seq_no"])}
    doc["company"] = {**doc["company"], "logoData": bytes(settings["logo_data"]) if settings.get("logo_data") else None}
    return quotation_pdf.render(doc), f"{doc['number']}.pdf"


def pdf(ws, subscription_id, quotation_id) -> tuple[bytes, str]:
    return _render(pool, _load(pool, ws, subscription_id, quotation_id))


def send(ws, user, subscription_id, quotation_id) -> dict:
    def run(db):
        row = _load(db, ws, subscription_id, quotation_id)
        if row["status"] != "open" or str(row["valid_until"]) < today_in(ws.timezone):
            raise conflict("This quotation is no longer open")
        client = db.query("SELECT company_name, contact_person, primary_email, status FROM clients WHERE id = $1", [row["client_id"]]).rows[0]
        if client["status"] != "active":
            raise conflict("This client is inactive")
        if not client_email_allowed(db, row["client_id"], client_settings(db, ws.id)):
            raise conflict("Email to this client is switched off")
        to = str(client["primary_email"] or "").strip().lower()
        if not to:
            raise conflict("This client has no email address to send to")
        doc, number = row["doc"], _number(row["seq_no"])
        company = doc["company"].get("name")
        now = datetime.now(timezone.utc)
        db.query("""INSERT INTO client_notification_logs(workspace_id, client_id, subscription_id, audience, template, recipient_email, subject,
                       body_text, dedupe_key, origin, triggered_by, details, scheduled_for, next_attempt_at)
                    VALUES ($1,$2,$3,'client','quotation',$4,$5,$6,$7,'manual',$8,$9,$10,$10)""",
                 [ws.id, row["client_id"], subscription_id, to, f"Renewal quotation {number} for {doc['service']}",
                  f"Dear {client['contact_person'] or client['company_name']},\n\nPlease find attached our quotation {number} to renew your "
                  f"{doc['service']}. It is valid until {quotation_pdf.base.long_date(doc['validUntil'])}.\n\nPlease reply to confirm.\n\n"
                  f"Regards,\n{company}", f"quotation:{uuid.uuid4()}", user.id, {"quotationId": row["id"]}, now])
        log_activity(db, workspace_id=ws.id, client_id=row["client_id"], actor_id=user.id, action="quotation.emailed",
                     details={"number": number, "recipient": to})
        return {"queued": 1, "recipients": [to]}
    return with_tx(run)


def decide(ws, user, subscription_id, quotation_id, status: str) -> list:
    def run(db):
        row = _load(db, ws, subscription_id, quotation_id, lock=True)
        if row["status"] != "open":
            raise conflict("The answer to this quotation is already recorded")
        db.query("UPDATE renewal_quotations SET status = $2, decided_by = $3, decided_at = now() WHERE id = $1", [quotation_id, status, user.id])
        log_activity(db, workspace_id=ws.id, client_id=row["client_id"], actor_id=user.id, action=f"quotation.{status}",
                     details={"number": _number(row["seq_no"])})
    with_tx(run)
    return list_for(ws, subscription_id)


def email_attachment(db, n: dict) -> dict:
    row = db.query("SELECT * FROM renewal_quotations WHERE id = $1 AND workspace_id = $2",
                   [n["details"]["quotationId"], n["workspace_id"]]).rows[0]
    data, name = _render(db, row)
    return {"invoice": None, "subject": n["subject"], "text": n["body_text"],
            "attachment": {"filename": name, "content": data, "mime": "application/pdf"}}
