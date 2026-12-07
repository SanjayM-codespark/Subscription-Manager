"""Clients pay an invoice online through the company's own Razorpay account.

Money is recorded only on proof from Razorpay: either the signature the checkout returns (and then the payment as Razorpay
reports it), or a signed webhook. The amount comes from the order made here, never from the browser. Each order is
recorded once, whichever proof arrives first.
"""
from __future__ import annotations

import hashlib
import hmac
import json
from decimal import Decimal

from app.core.config import env
from app.core.errors import AppError, bad_request, conflict, not_found
from app.core.logging import logger
from app.database.session import pool, query, with_tx
from app.services import client_payment_service as payments
from app.services import invoice_service
from app.services.audit import audit
from app.services.razorpay_service import decrypt_secret, encrypt_secret, encryption_available, mode_of
from app.utils.dates import today_in
from app.utils.money import exponent_of

_METHODS = {"card": "card", "upi": "upi", "fpx": "fpx", "netbanking": "bank_transfer", "duitnow": "duitnow"}


class RazorpayGateway:
    """Every call to Razorpay for client payments goes through here, so tests use a stand-in."""

    def __init__(self, key_id: str, key_secret: str):
        self.auth = (key_id, key_secret)

    def _call(self, fn):
        import razorpay
        try:
            return fn(razorpay.Client(auth=self.auth))
        except Exception as e:  # noqa: BLE001
            logger.warning("razorpay call failed: %s", e)
            raise AppError(502, "PAYMENT_PROVIDER_ERROR", "Razorpay could not do this. Please try again later.")

    def create_order(self, amount_minor: int, currency: str, receipt: str):
        return self._call(lambda c: c.order.create({"amount": amount_minor, "currency": currency, "receipt": receipt, "payment_capture": 1}))

    def fetch_payment(self, payment_id: str):
        return self._call(lambda c: c.payment.fetch(payment_id))

    def capture_payment(self, payment_id: str, amount_minor: int, currency: str):
        return self._call(lambda c: c.payment.capture(payment_id, amount_minor, {"currency": currency}))

    def check(self):
        return self._call(lambda c: c.order.all({"count": 1}))   # read only: no order is made


_gateway = RazorpayGateway


def set_gateway(factory=None) -> None:
    """Test hook."""
    global _gateway
    _gateway = factory or RazorpayGateway


# ------------------------------------------------------------------ the company's keys
def _row(workspace_id) -> dict:
    rows = query("SELECT * FROM client_gateway_settings WHERE workspace_id = $1", [workspace_id]).rows
    return rows[0] if rows else {}


def settings(ws) -> dict:
    """What the settings screen shows. Secrets are never sent back."""
    r = _row(ws.id)
    return {"enabled": bool(r.get("enabled")), "keyId": r.get("key_id") or "", "hasSecret": bool(r.get("key_secret_enc")),
            "hasWebhookSecret": bool(r.get("webhook_secret_enc")), "mode": mode_of(r.get("key_id")),
            "webhookUrl": f"{env.APP_URL.rstrip('/')}/api/v1/portal/razorpay/webhook/{ws.id}", "encryptionReady": encryption_available()}


def save(ws, user, d: dict) -> dict:
    old = _row(ws.id)
    key_id = d.get("keyId") or None
    changed = key_id != old.get("key_id")
    secret = encrypt_secret(d["keySecret"]) if d.get("keySecret") else (None if changed else old.get("key_secret_enc"))
    hook = encrypt_secret(d["webhookSecret"]) if d.get("webhookSecret") else old.get("webhook_secret_enc")
    if key_id and not secret:
        raise bad_request("Validation failed", {"keySecret": "Enter the Key Secret that belongs to this Key ID"})
    if d["enabled"] and not (key_id and secret):
        raise bad_request("Validation failed", {"keyId": "Enter the Key ID and Key Secret before switching online payment on"})
    query("""INSERT INTO client_gateway_settings(workspace_id, enabled, key_id, key_secret_enc, webhook_secret_enc, updated_by)
             VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (workspace_id) DO UPDATE SET enabled = EXCLUDED.enabled, key_id = EXCLUDED.key_id,
             key_secret_enc = EXCLUDED.key_secret_enc, webhook_secret_enc = EXCLUDED.webhook_secret_enc, updated_by = EXCLUDED.updated_by,
             updated_at = now()""", [ws.id, d["enabled"], key_id, secret, hook, user.id])
    audit(None, workspace_id=ws.id, actor_id=user.id, action="online_payment.settings_saved", entity_type="workspace", entity_id=ws.id,
          metadata={"enabled": d["enabled"], "mode": mode_of(key_id), "keyChanged": changed, "secretChanged": bool(d.get("keySecret"))})
    return settings(ws)


def _keys(workspace_id) -> tuple[str, str] | None:
    r = _row(workspace_id)
    secret = decrypt_secret(r.get("key_secret_enc"))
    return (r["key_id"], secret) if r.get("key_id") and secret else None


def check(ws) -> dict:
    keys = _keys(ws.id)
    if not keys:
        raise conflict("Save the Key ID and Key Secret first")
    _gateway(*keys).check()
    return {"ok": True, "mode": mode_of(keys[0])}


def available(workspace_id) -> bool:
    return bool(_row(workspace_id).get("enabled")) and _keys(workspace_id) is not None


# ------------------------------------------------------------------ paying (s = the portal session)
def start(s: dict, invoice_id) -> dict:
    if not available(s["workspace_id"]):
        raise conflict("Online payment is not available")
    rows = query("""SELECT * FROM invoices WHERE id = $1 AND client_id = $2 AND workspace_id = $3 AND status IN ('issued','partially_paid')""",
                 [invoice_id, s["client_id"], s["workspace_id"]]).rows
    if not rows:
        raise not_found("There is nothing to pay on this invoice")
    inv = rows[0]
    amount = Decimal(inv["grand_total"]) - Decimal(inv["amount_paid"])
    places = exponent_of(inv["currency"])
    minor = int(amount * (10 ** (2 if places is None else places)))
    if minor <= 0:
        raise conflict("There is nothing to pay on this invoice")
    key_id, secret = _keys(s["workspace_id"])
    order = _gateway(key_id, secret).create_order(minor, inv["currency"], str(inv["invoice_number"])[:40])
    query("""INSERT INTO client_online_orders(order_id, workspace_id, client_id, invoice_id, amount, amount_minor, currency)
             VALUES ($1,$2,$3,$4,$5,$6,$7)""", [order["id"], s["workspace_id"], s["client_id"], invoice_id, amount, minor, inv["currency"]])
    client = query("SELECT company_name, primary_email, phone FROM clients WHERE id = $1", [s["client_id"]]).rows[0]
    company = invoice_service._company(invoice_service.get_settings(pool, s["workspace_id"]), s["workspace_name"])["name"]
    return {"keyId": key_id, "orderId": order["id"], "amount": minor, "currency": inv["currency"], "name": company,
            "description": f"Invoice {inv['invoice_number']}",
            "prefill": {"name": client["company_name"], "email": client["primary_email"], "contact": client["phone"]}}


def confirm(s: dict, order_id: str, payment_id: str, signature: str) -> None:
    rows = query("SELECT * FROM client_online_orders WHERE order_id = $1 AND client_id = $2 AND workspace_id = $3",
                 [order_id, s["client_id"], s["workspace_id"]]).rows
    keys = _keys(s["workspace_id"])
    if not rows or not keys:
        raise not_found("Payment not found")
    order = rows[0]
    expected = hmac.new(keys[1].encode(), f"{order_id}|{payment_id}".encode(), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(expected.encode(), str(signature).encode()):
        raise bad_request("The payment could not be verified")
    gateway = _gateway(*keys)
    payment = gateway.fetch_payment(payment_id)
    if payment.get("status") == "authorized":
        payment = gateway.capture_payment(payment_id, order["amount_minor"], order["currency"])
    if not _record(s["workspace_id"], order_id, payment):
        raise conflict("The payment is not complete yet. It will show here once Razorpay confirms it.")


def _record(workspace_id, order_id: str, payment: dict) -> bool:
    """True when the order is recorded as paid (now or before)."""
    def run(db):
        rows = db.query("SELECT * FROM client_online_orders WHERE order_id = $1 AND workspace_id = $2 FOR UPDATE", [order_id, workspace_id]).rows
        if not rows:
            return False
        order = rows[0]
        if order["status"] == "paid":
            if order["provider_payment_id"] != payment.get("id"):
                logger.warning("a second payment %s arrived for order %s: refund it in Razorpay", payment.get("id"), order_id)
            return True
        if (payment.get("status") != "captured" or payment.get("order_id") != order_id
                or int(payment.get("amount") or 0) != int(order["amount_minor"]) or payment.get("currency") != order["currency"]):
            return False
        inv = invoice_service._load(db, workspace_id, order["invoice_id"], lock=True)
        amount = Decimal(order["amount"])
        applications = []
        if inv["status"] in invoice_service.OPEN_STATES:
            take = min(amount, Decimal(inv["grand_total"]) - Decimal(inv["amount_paid"]))
            if take > 0:
                applications.append((inv, take))
        # anything the invoice no longer needs (paid or cancelled meanwhile) stays as the client's credit
        timezone = invoice_service._workspace(db, workspace_id)["timezone"]
        made, _ = payments.create_in_tx(db, workspace_id, None, order["client_id"], {
            "amount": amount, "paymentDate": today_in(timezone), "method": _METHODS.get(payment.get("method"), "other"),
            "transactionRef": payment["id"], "notes": "Paid online by the client through Razorpay", "sendReceipt": True,
        }, order["currency"], applications)
        db.query("""UPDATE client_online_orders SET status = 'paid', provider_payment_id = $2, client_payment_id = $3, paid_at = now()
                     WHERE order_id = $1""", [order_id, payment["id"], made["id"]])
        return True

    return with_tx(run)


def webhook(workspace_id, body: bytes, signature) -> None:
    secret = decrypt_secret(_row(workspace_id).get("webhook_secret_enc"))
    if not secret or not hmac.compare_digest(hmac.new(secret.encode(), body, hashlib.sha256).hexdigest().encode(), str(signature or "").encode()):
        raise bad_request("Invalid signature")
    try:
        event = json.loads(body)
        payment = event["payload"]["payment"]["entity"]
    except Exception:  # noqa: BLE001  an event that is not about a payment
        return
    if event.get("event") in ("payment.captured", "order.paid") and payment.get("order_id"):
        _record(workspace_id, payment["order_id"], payment)
