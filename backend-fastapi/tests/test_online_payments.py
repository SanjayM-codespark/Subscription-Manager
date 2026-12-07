"""Online payment: recorded only on Razorpay's proof, once, for the amount of the order (scope 4.9.5, 4.15.2)."""
import hashlib
import hmac
import json
import uuid

import pytest
from fastapi.testclient import TestClient

from app.database.session import query
from app.services import client_online_payment_service as online
from tests.test_client_portal import _send
from tests.test_subscription_invoices import make, prepare

SECRET, HOOK = "test_secret_value", "hook_secret_value"


class FakeGateway:
    orders: dict = {}

    def __init__(self, key_id, key_secret):
        assert key_secret == SECRET

    def create_order(self, amount_minor, currency, receipt):
        order_id = f"order_{uuid.uuid4().hex[:14]}"
        self.orders[order_id] = (amount_minor, currency)
        return {"id": order_id}

    def fetch_payment(self, payment_id):
        order_id = payment_id.removeprefix("pay_for_")
        amount, currency = self.orders[order_id]
        return {"id": payment_id, "order_id": order_id, "amount": amount, "currency": currency, "status": "captured", "method": "upi"}


@pytest.fixture(autouse=True)
def fake(monkeypatch):
    from app.services import razorpay_service as rz
    monkeypatch.setattr(rz.env, "SETTINGS_ENCRYPTION_KEY", "a-test-only-encryption-key")
    monkeypatch.setattr(rz, "_derived", None)
    online.set_gateway(FakeGateway)
    yield
    online.set_gateway()
    rz._derived = None


def _sign(secret, data: bytes) -> str:
    return hmac.new(secret.encode(), data, hashlib.sha256).hexdigest()


def test_keys_pay_verify_and_webhook(app):
    owner, base, sub_url, schedule = prepare(app)
    client_id = owner.get(sub_url).data["clientId"]
    invoice = make(owner, base, schedule()[0], issue=True)
    assert invoice.status in (200, 201), invoice.body
    invoice_id = invoice.data["id"]
    api = f"{base}/online-payments"
    assert owner.put(api, {"enabled": True}).status == 400
    saved = owner.put(api, {"enabled": True, "keyId": "rzp_test_abc123456", "keySecret": SECRET, "webhookSecret": HOOK})
    assert saved.status == 200, saved.body
    assert saved.data["mode"] == "test" and SECRET not in str(saved.body) and HOOK not in str(saved.body)
    assert query("SELECT key_secret_enc FROM client_gateway_settings WHERE key_id = 'rzp_test_abc123456' ORDER BY updated_at DESC").rows[0]["key_secret_enc"] != SECRET

    token = _send(owner, base, client_id)
    client = TestClient(app)
    head = {"X-Portal-Token": token}
    assert client.get("/api/v1/portal", headers=head).json()["data"]["onlinePayment"] is True
    order = client.post(f"/api/v1/portal/invoices/{invoice_id}/pay", headers=head)
    assert order.status_code == 200, order.text
    order_id = order.json()["data"]["orderId"]
    payment_id = f"pay_for_{order_id}"
    body = {"razorpay_order_id": order_id, "razorpay_payment_id": payment_id, "razorpay_signature": "0" * 64}
    assert client.post("/api/v1/portal/payments/verify", json=body, headers=head).status_code == 400, "forged"
    count = lambda: query("SELECT count(*) AS n FROM client_payments WHERE client_id = $1", [client_id]).rows[0]["n"]  # noqa: E731
    assert count() == 0

    body["razorpay_signature"] = _sign(SECRET, f"{order_id}|{payment_id}".encode())
    done = client.post("/api/v1/portal/payments/verify", json=body, headers=head)
    assert done.status_code == 200, done.text
    assert done.json()["data"]["invoices"][0]["status"] == "paid" and len(done.json()["data"]["receipts"]) == 1
    assert query("SELECT 1 FROM client_notification_logs WHERE client_id = $1 AND template = 'receipt'", [client_id]).rowcount

    event = json.dumps({"event": "payment.captured", "payload": {"payment": {"entity": FakeGateway("k", SECRET).fetch_payment(payment_id)}}}).encode()
    hook = f"/api/v1/portal/razorpay/webhook/{base.split('/')[-1]}"
    assert client.post(hook, content=event, headers={"x-razorpay-signature": "bad"}).status_code == 400
    assert client.post(hook, content=event, headers={"x-razorpay-signature": _sign(HOOK, event)}).status_code == 200
    assert count() == 1, "the same order is recorded once"
    assert client.post(f"/api/v1/portal/invoices/{invoice_id}/pay", headers=head).status_code == 404, "nothing left to pay"
