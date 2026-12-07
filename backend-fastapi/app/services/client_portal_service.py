"""Client portal (scope 4.15.1, and confirming a renewal from 4.15.2).

A client has no password: staff email them a link. The secret in the link is created at the moment the email is sent, only its
hash is kept, and it is never written to the message log. Every read is limited to the client the link belongs to.
"""
from __future__ import annotations

import hashlib
import secrets
import uuid
from datetime import datetime, timedelta, timezone
from decimal import Decimal

from app.core.errors import conflict, not_found
from app.database.session import pool, query, with_tx
from app.notifications.client_email_templates import app_link
from app.services import client_document_service as documents
from app.services import client_payment_service as payments
from app.services import invoice_service, quotation_service
from app.services.client_dependent_service import SERVICE_LABEL
from app.services.client_schedule import client_email_allowed, client_settings
from app.services.clients_common import log_activity
from app.utils.dates import today_in

LINK_DAYS = 7


def _hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


# ------------------------------------------------------------------ staff side
def status(ws, client_id) -> dict:
    client = query("SELECT primary_email FROM clients WHERE id = $1 AND workspace_id = $2", [client_id, ws.id]).rows
    if not client:
        raise not_found("Client not found")
    link = query("""SELECT * FROM client_portal_links WHERE client_id = $1 AND workspace_id = $2 AND revoked_at IS NULL
                     AND expires_at > now() ORDER BY created_at DESC LIMIT 1""", [client_id, ws.id]).rows
    docs = query("""SELECT id, title, portal_visible FROM client_documents WHERE client_id = $1 AND workspace_id = $2 AND deleted_at IS NULL
                     ORDER BY created_at DESC""", [client_id, ws.id]).rows
    return {"email": client[0]["primary_email"],
            "link": {"sentTo": link[0]["sent_to"], "expiresAt": link[0]["expires_at"], "lastUsedAt": link[0]["last_used_at"]} if link else None,
            "documents": [{"id": d["id"], "title": d["title"], "visible": d["portal_visible"]} for d in docs]}


def send_link(ws, user, client_id) -> dict:
    def run(db):
        rows = db.query("SELECT company_name, contact_person, primary_email, status FROM clients WHERE id = $1 AND workspace_id = $2 FOR UPDATE",
                        [client_id, ws.id]).rows
        if not rows:
            raise not_found("Client not found")
        client = rows[0]
        if client["status"] != "active":
            raise conflict("This client is inactive")
        if not client_email_allowed(db, client_id, client_settings(db, ws.id)):
            raise conflict("Email to this client is switched off")
        to = str(client["primary_email"] or "").strip().lower()
        if not to:
            raise conflict("This client has no email address to send to")
        now = datetime.now(timezone.utc)
        db.query("UPDATE client_portal_links SET revoked_at = now() WHERE client_id = $1 AND revoked_at IS NULL", [client_id])
        link = db.query("""INSERT INTO client_portal_links(workspace_id, client_id, sent_to, expires_at, created_by)
                           VALUES ($1,$2,$3,$4,$5) RETURNING id""", [ws.id, client_id, to, now + timedelta(days=LINK_DAYS), user.id]).rows[0]
        company = invoice_service._company(invoice_service.get_settings(db, ws.id), invoice_service._workspace(db, ws.id)["name"])["name"]
        db.query("""INSERT INTO client_notification_logs(workspace_id, client_id, audience, template, recipient_email, subject, body_text,
                       dedupe_key, origin, triggered_by, details, scheduled_for, next_attempt_at)
                    VALUES ($1,$2,'client','portal_link',$3,$4,$5,$6,'manual',$7,$8,$9,$9)""",
                 [ws.id, client_id, to, f"Your account with {company}",
                  f"Dear {client['contact_person'] or client['company_name']},\n\nYou can see your subscriptions, invoices, receipts and "
                  f"documents with {company} through your private link.\n\nRegards,\n{company}",
                  f"portal:{uuid.uuid4()}", user.id, {"linkId": link["id"]}, now])
        log_activity(db, workspace_id=ws.id, client_id=client_id, actor_id=user.id, action="portal.link_sent", details={"recipient": to})

    with_tx(run)
    return status(ws, client_id)


def email_attachment(db, n: dict) -> dict:
    """Called just before sending: makes the secret, keeps its hash and puts the link in this one email only."""
    token = secrets.token_urlsafe(32)
    done = db.query("""UPDATE client_portal_links SET token_hash = $2 WHERE id = $1 AND revoked_at IS NULL AND expires_at > now()""",
                    [n["details"]["linkId"], _hash(token)])
    if not done.rowcount:
        raise conflict("This portal link was switched off before it was sent")
    url = app_link(f"/portal#{token}")
    text = (f"{n['body_text']}\n\nOpen your account: {url}\n\nThe link works for {LINK_DAYS} days. "
            "Please do not forward it: anyone who has it can see your account.")
    return {"invoice": None, "subject": n["subject"], "text": text, "attachments": [], "cta": {"label": "Open your account", "url": url}}


def revoke(ws, user, client_id) -> dict:
    def run(db):
        done = db.query("UPDATE client_portal_links SET revoked_at = now() WHERE client_id = $1 AND workspace_id = $2 AND revoked_at IS NULL",
                        [client_id, ws.id])
        if done.rowcount:
            log_activity(db, workspace_id=ws.id, client_id=client_id, actor_id=user.id, action="portal.link_revoked")

    with_tx(run)
    return status(ws, client_id)


def share_document(ws, user, client_id, document_id, visible: bool) -> dict:
    done = query("""UPDATE client_documents SET portal_visible = $4 WHERE id = $1 AND client_id = $2 AND workspace_id = $3
                     AND deleted_at IS NULL""", [document_id, client_id, ws.id, visible])
    if not done.rowcount:
        raise not_found("Document not found")
    log_activity(pool, workspace_id=ws.id, client_id=client_id, actor_id=user.id, action="portal.document_shared" if visible else "portal.document_hidden",
                 details={"documentId": document_id})
    return status(ws, client_id)


# ------------------------------------------------------------------ client side
def session(token: str) -> dict:
    """The client a link belongs to. One answer for every kind of bad link, so nothing can be learnt from it."""
    rows = query("""UPDATE client_portal_links l SET last_used_at = now() FROM clients c, workspaces w
                     WHERE l.token_hash = $1 AND l.revoked_at IS NULL AND l.expires_at > now() AND c.id = l.client_id AND w.id = l.workspace_id
                       AND c.status = 'active' AND lower(trim(c.primary_email)) = l.sent_to AND w.status = 'active'
                 RETURNING l.workspace_id, l.client_id, c.company_name, w.name AS workspace_name, w.timezone""",
                 [_hash(token or "")]).rows
    if not rows:
        raise not_found("This link is not valid any more. Ask for a new one.")
    return rows[0]


def overview(s: dict) -> dict:
    ids = [s["client_id"], s["workspace_id"]]
    today = today_in(s["timezone"])
    company = invoice_service._company(invoice_service.get_settings(pool, s["workspace_id"]), s["workspace_name"])
    subs = query(f"""SELECT s.id, s.seq_no, s.status, s.start_date, s.expiry_date, s.total_amount, s.currency, {SERVICE_LABEL} AS service
                       FROM client_subscriptions s JOIN services v ON v.id = s.service_id
                      WHERE s.client_id = $1 AND s.workspace_id = $2 AND s.status <> 'draft' ORDER BY s.expiry_date NULLS LAST""", ids).rows
    invoices = query("""SELECT id, invoice_number, invoice_date, due_date, grand_total, amount_paid, currency, status FROM invoices
                         WHERE client_id = $1 AND workspace_id = $2 AND status NOT IN ('draft','cancelled') ORDER BY invoice_date DESC""", ids).rows
    receipts = query("""SELECT id, receipt_number, payment_date, amount, currency FROM client_payments
                         WHERE client_id = $1 AND workspace_id = $2 ORDER BY payment_date DESC""", ids).rows
    docs = query("""SELECT id, title, expiry_date FROM client_documents
                     WHERE client_id = $1 AND workspace_id = $2 AND portal_visible AND deleted_at IS NULL ORDER BY created_at DESC""", ids).rows
    quotes = query("SELECT * FROM renewal_quotations WHERE client_id = $1 AND workspace_id = $2 ORDER BY seq_no DESC", ids).rows
    return {
        "company": {"name": company["name"], "email": company.get("email"), "phone": company.get("phone")},
        "clientName": s["company_name"],
        "onlinePayment": _online(s["workspace_id"]),
        "subscriptions": [{"id": r["id"], "number": f"SUB-{int(r['seq_no']):04d}", "service": r["service"], "status": r["status"],
                           "startDate": r["start_date"], "expiryDate": r["expiry_date"], "amount": r["total_amount"], "currency": r["currency"]}
                          for r in subs],
        "invoices": [{"id": r["id"], "number": r["invoice_number"], "date": r["invoice_date"], "dueDate": r["due_date"],
                      "total": r["grand_total"], "balance": str(_balance(r["grand_total"], r["amount_paid"])), "currency": r["currency"],
                      "status": r["status"]} for r in invoices],
        "receipts": [{"id": r["id"], "number": r["receipt_number"], "date": r["payment_date"], "amount": r["amount"], "currency": r["currency"]}
                     for r in receipts],
        "documents": [{"id": r["id"], "title": r["title"], "expiryDate": r["expiry_date"]} for r in docs],
        "quotations": [quotation_service._dto(r, today) | {"service": r["doc"]["service"]}
                       for r in quotes],
    }


def _online(workspace_id) -> bool:
    from app.services import client_online_payment_service
    return client_online_payment_service.available(workspace_id)


def _balance(total, paid):
    return Decimal(str(total)) - Decimal(str(paid))


def _own(s: dict, table: str, row_id, extra: str = "") -> None:
    """`table` and `extra` are fixed strings from this module, never input."""
    if not query(f"SELECT 1 FROM {table} WHERE id = $1 AND client_id = $2 AND workspace_id = $3{extra}",
                 [row_id, s["client_id"], s["workspace_id"]]).rowcount:
        raise not_found("Not found")


def invoice_pdf(s: dict, invoice_id) -> tuple[bytes, str]:
    _own(s, "invoices", invoice_id, " AND status NOT IN ('draft','cancelled')")

    def run(db):
        inv = invoice_service._load(db, s["workspace_id"], invoice_id)
        return invoice_service.pdf_for(db, inv), invoice_service.pdf_filename(inv)

    return with_tx(run)


def receipt_pdf(s: dict, payment_id) -> tuple[bytes, str]:
    _own(s, "client_payments", payment_id)
    return payments._pdf(pool, payments._load(pool, s["workspace_id"], payment_id))


def document_file(s: dict, document_id) -> tuple[bytes, str, str]:
    _own(s, "client_documents", document_id, " AND portal_visible AND deleted_at IS NULL")
    return documents.read_file(pool, s["workspace_id"], document_id)


def quotation_pdf(s: dict, quotation_id) -> tuple[bytes, str]:
    _own(s, "renewal_quotations", quotation_id)
    return quotation_service._render(pool, query("SELECT * FROM renewal_quotations WHERE id = $1", [quotation_id]).rows[0])


def answer_quotation(s: dict, quotation_id, answer: str) -> dict:
    _own(s, "renewal_quotations", quotation_id)

    def run(db):
        row = db.query("SELECT * FROM renewal_quotations WHERE id = $1 FOR UPDATE", [quotation_id]).rows[0]
        if row["status"] != "open" or str(row["valid_until"]) < today_in(s["timezone"]):
            raise conflict("This quotation can no longer be answered")
        db.query("UPDATE renewal_quotations SET status = $2, decided_at = now() WHERE id = $1", [quotation_id, answer])
        number = quotation_service._number(row["seq_no"])
        log_activity(db, workspace_id=s["workspace_id"], client_id=s["client_id"], action=f"quotation.{answer}",
                     details={"number": number, "by": "client"})
        # whoever made the quotation is told, so the renewal is not forgotten
        staff = db.query("SELECT email FROM users WHERE id = $1 AND status = 'active'", [row["created_by"]]).rows
        if staff:
            now = datetime.now(timezone.utc)
            db.query("""INSERT INTO client_notification_logs(workspace_id, client_id, subscription_id, audience, template, recipient_email,
                           subject, body_text, dedupe_key, origin, scheduled_for, next_attempt_at)
                        VALUES ($1,$2,$3,'internal','quotation_answer',$4,$5,$6,$7,'manual',$8,$8)""",
                     [s["workspace_id"], s["client_id"], row["subscription_id"], str(staff[0]["email"]).lower(),
                      f"{s['company_name']} {answer} quotation {number}",
                      f"{s['company_name']} has {answer} the renewal quotation {number} in the client portal.\n\n"
                      "Nothing has been renewed or billed. Open the subscription to take the next step.",
                      f"quotation-answer:{quotation_id}", now])

    with_tx(run)
    return overview(s)
