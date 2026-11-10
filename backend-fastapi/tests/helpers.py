"""Test helpers: cookie-jar client, user/operator factories, Razorpay fake (port of backend/tests/helpers.js)."""
from __future__ import annotations

import hashlib
import hmac
import json
import random
import string
from datetime import date, timedelta
from typing import Any, Optional

from fastapi.testclient import TestClient

from app.core.security import hash_password
from app.database.session import query, with_tx
from app.notifications.mailer import outbox
from app.services.auth_service import create_account

PASSWORD = "correct-horse-battery"
OPERATOR_TEMP_PASSWORD = "temporary-pass-1234"
OPERATOR_PASSWORD = "operator-strong-pass-5678"
KEY_ID, KEY_SECRET, WEBHOOK_SECRET = "rzp_test_unitsuite", "unit-suite-key-secret", "unit-suite-webhook-secret"


def uniq() -> str:
    return "".join(random.choices(string.ascii_lowercase + string.digits, k=8))


def today(n: int = 0) -> str:
    return (date.today() + timedelta(days=n)).isoformat()


class Resp:
    def __init__(self, r):
        self.status = r.status_code
        self.raw = r
        try:
            self.body = r.json()
        except Exception:
            self.body = None
        self.data = self.body.get("data") if isinstance(self.body, dict) else None
        self.meta = self.body.get("meta") if isinstance(self.body, dict) else None
        self.error = self.body.get("error") if isinstance(self.body, dict) else None

    @property
    def code(self):
        return (self.error or {}).get("code")


class Client:
    def __init__(self, app):
        self.http = TestClient(app, base_url="http://testserver")
        self.csrf = ""
        self.email = ""
        self.id = ""
        self.personal_id = ""

    def req(self, method: str, path: str, body: Any = None, **kw) -> Resp:
        headers = kw.pop("headers", {})
        if self.csrf:
            headers["x-csrf-token"] = self.csrf
        if body is not None:
            kw["json"] = body
        return Resp(self.http.request(method, "/api/v1" + path, headers=headers, **kw))

    def get(self, p, **k): return self.req("GET", p, **k)
    def post(self, p, b=None, **k): return self.req("POST", p, {} if b is None else b, **k)
    def patch(self, p, b=None, **k): return self.req("PATCH", p, {} if b is None else b, **k)
    def put(self, p, b=None, **k): return self.req("PUT", p, {} if b is None else b, **k)
    def delete(self, p, **k): return self.req("DELETE", p, **k)

    def raw(self, method: str, path: str, content: bytes, ctype: Optional[str] = None):
        headers = {"x-csrf-token": self.csrf}
        if ctype:
            headers["content-type"] = ctype
        r = self.http.request(method, "/api/v1" + path, content=content, headers=headers)
        return r


def grant_subscription(user_id: str, plan: str = "business") -> None:
    query(
        """INSERT INTO subscriptions(user_id, plan_id, status, billing_model) SELECT $1, id, 'active', 'complimentary' FROM subscription_plans WHERE code = $2
       ON CONFLICT (user_id) DO UPDATE SET plan_id = EXCLUDED.plan_id, status = 'active', billing_model = 'complimentary', current_period_end = NULL""",
        [user_id, plan])


def new_user(app, label: str = "u", plan: Optional[str] = "business") -> Client:
    """A verified customer on a Business subscription (granted directly) and a signed-in client."""
    c = Client(app)
    c.email = f"{label}-{uniq()}@test.local".lower()
    h = hash_password(PASSWORD)
    user = with_tx(lambda db: create_account(db, email=c.email, password_hash=h, full_name=f"Test {label}", phone="+91 98765 43210", email_verified=True))
    c.id = user["id"]
    if plan:
        grant_subscription(user["id"], plan)
    r = c.post("/auth/login", {"email": c.email, "password": PASSWORD})
    assert r.status == 200, r.body
    c.csrf = r.data["csrfToken"]
    c.personal_id = next(w["id"] for w in c.get("/workspaces").data if w["type"] == "personal")
    return c


def new_company(owner: Client, name: str = "Acme") -> str:
    r = owner.post("/workspaces", {"name": f"{name} {uniq()}", "timezone": "UTC", "currency": "USD"})
    assert r.status == 201, r.body
    return r.data["id"]


def last_mail(to: str, subject_prefix: str = ""):
    return next((m for m in reversed(outbox) if m["to"] == to and m["subject"].startswith(subject_prefix)), None)


def token_in(mail) -> str:
    import re
    return re.search(r"token=([\w-]+)", mail["text"]).group(1)


def add_member(owner: Client, workspace_id: str, user: Client, role: str = "member") -> None:
    inv = owner.post(f"/workspaces/{workspace_id}/invitations", {"email": user.email, "role": role})
    assert inv.status == 201, inv.body
    mail = last_mail(user.email, "You are invited")
    acc = user.post("/workspaces/invitations/accept", {"token": token_in(mail)})
    assert acc.status == 200, acc.body


class OperatorClient(Client):
    pass


def new_operator(app, change_password: bool = True) -> OperatorClient:
    c = OperatorClient(app)
    c.email = f"op-{uniq()}@test.local"
    rows = query("INSERT INTO operators(email, full_name, password_hash) VALUES ($1,$2,$3) RETURNING id", [c.email, "Test Operator", hash_password(OPERATOR_TEMP_PASSWORD)]).rows
    c.id = rows[0]["id"]
    r = c.post("/platform-admin/auth/login", {"email": c.email, "password": OPERATOR_TEMP_PASSWORD})
    assert r.status == 200, r.body
    c.csrf = r.data["csrfToken"]
    if change_password:
        r = c.post("/platform-admin/auth/change-password", {"currentPassword": OPERATOR_TEMP_PASSWORD, "newPassword": OPERATOR_PASSWORD})
        assert r.status == 200, r.body
    return c


# ------------------------------------------------------------------ Razorpay fake
class FakeProvider:
    """In-memory stand-in for the Razorpay API. Tests drive payments with pay()."""

    def __init__(self):
        self.orders: dict = {}
        self.payments: dict = {}
        self.n = 0
        self.order_calls = 0
        self.capture_calls = 0
        self.fail_next_order = False

    def public_key_id(self):
        return KEY_ID

    def check_credentials(self):
        return {"ok": True}

    def create_order(self, *, amount, currency, receipt, notes):
        self.order_calls += 1
        if self.fail_next_order:
            self.fail_next_order = False
            from app.core.errors import AppError
            raise AppError(502, "PAYMENT_PROVIDER_ERROR", "provider down")
        self.n += 1
        oid = f"order_T{self.n}{uniq()}"
        o = {"id": oid, "amount": amount, "currency": currency, "receipt": receipt, "notes": notes, "status": "created"}
        self.orders[oid] = o
        return o

    def fetch_payment(self, pid):
        return dict(self.payments[pid])

    def capture_payment(self, pid, amount, currency):
        self.capture_calls += 1
        p = self.payments[pid]
        if int(amount) != int(p["amount"]) or currency != p["currency"]:
            raise Exception("capture amount mismatch")
        p["status"] = "captured"
        return dict(p)

    def pay(self, order_id, status="captured", amount=None, currency=None, method="card"):
        o = self.orders[order_id]
        self.n += 1
        pid = f"pay_T{self.n}{uniq()}"
        p = {"id": pid, "order_id": order_id, "amount": amount if amount is not None else o["amount"],
             "currency": currency or o["currency"], "status": status, "method": method}
        if method == "card":
            p["card"] = {"network": "Visa", "type": "credit", "last4": "1111", "number": "4111111111111111"}
        if status == "failed":
            p.update(error_code="BAD_REQUEST_ERROR", error_description="Payment declined by the bank")
        self.payments[pid] = p
        return p


fake = FakeProvider()


def checkout_signature(order_id, payment_id, secret=KEY_SECRET) -> str:
    return hmac.new(secret.encode(), f"{order_id}|{payment_id}".encode(), hashlib.sha256).hexdigest()


def proof_for(payment, secret=KEY_SECRET) -> dict:
    return {"razorpay_order_id": payment["order_id"], "razorpay_payment_id": payment["id"],
            "razorpay_signature": checkout_signature(payment["order_id"], payment["id"], secret)}


def sign_webhook(raw: bytes, secret=WEBHOOK_SECRET) -> str:
    return hmac.new(secret.encode(), raw, hashlib.sha256).hexdigest()


def send_webhook(client: Client, event: dict, event_id: Optional[str] = None, secret=WEBHOOK_SECRET, signature=None):
    raw = json.dumps(event).encode()
    r = client.http.post("/api/v1/payments/webhook", content=raw, headers={
        "content-type": "application/json", "x-razorpay-signature": signature or sign_webhook(raw, secret),
        "x-razorpay-event-id": event_id or f"evt_{uniq()}{uniq()}"})
    return Resp(r) if r.headers.get("content-type", "").startswith("application/json") else r


def payment_event(kind: str, payment: dict) -> dict:
    return {"entity": "event", "event": kind, "payload": {"payment": {"entity": payment}}}


def start_registration(client: Client, **over) -> Resp:
    password = over.pop("password", PASSWORD)
    body = {"planCode": "starter", "interval": "month", "countryCode": "IN", "email": f"reg-{uniq()}@test.local", "password": password,
            "confirmPassword": password, "fullName": "Case", "phone": "+91 98765 43210", "acceptTerms": True, **over}
    return client.post("/auth/register-pending", body)


def complete_payment(client: Client, reg: dict, status: str = "captured"):
    order = client.post("/payments/create-order", {"registrationId": reg["registrationId"], "resumeToken": reg["resumeToken"]})
    if order.status != 201:
        return order, None, None
    payment = fake.pay(order.data["orderId"], status=status)
    verify = client.post("/payments/verify", {"registrationId": reg["registrationId"], "resumeToken": reg["resumeToken"], **proof_for(payment)})
    return order, payment, verify
