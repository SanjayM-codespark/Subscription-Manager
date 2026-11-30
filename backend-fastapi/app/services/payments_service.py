"""Subscription payments: orders, verification, webhooks (modules/billing/payments.js)."""
from __future__ import annotations

import calendar
import json
import uuid
from datetime import datetime, timezone
from typing import Any, Optional

from app.core.errors import AppError, bad_request, forbidden, not_found
from app.core.logging import logger
from app.core.security import sha256
from app.database.session import pool, query, with_tx
from app.notifications import email_templates as tpl
from app.notifications.mailer import send_mail
from app.services.audit import audit
from app.services.auth_service import create_account, create_verification_token
from app.services.entitlements import billing_settings
from app.services.pricing import INTERVAL_MONTHS, plan_snapshot, public_quote, quote
from app.services.razorpay_service import (get_provider, safe_payment_method, verify_checkout_signature,
                                           verify_webhook_signature, webhook_configured)
from app.services.registration import expected_of, is_open, load_registration
from app.utils.money import format_minor

PAID_FINAL = {"paid", "refunded", "partially_refunded"}


def add_months_utc(d: datetime, n: int) -> datetime:
    day = d.day
    total = d.year * 12 + (d.month - 1) + n
    y, m = total // 12, total % 12 + 1
    return d.replace(year=y, month=m, day=min(day, calendar.monthrange(y, m)[1]))


def record_event(db, *, userId, type, subscriptionId=None, from_=None, to=None, planId=None, transactionId=None,
                 periodStart=None, periodEnd=None, metadata=None, dedupeKey=None):
    rows = db.query(
        """INSERT INTO subscription_events(subscription_id, user_id, type, from_status, to_status, plan_id, transaction_id, period_start, period_end, metadata, dedupe_key)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (dedupe_key) DO NOTHING RETURNING id""",
        [subscriptionId, userId, type, from_, to, planId, transactionId, periodStart, periodEnd, metadata or {}, dedupeKey],
    ).rows
    return rows[0] if rows else None


# ------------------------------------------------------------------ creating orders
def _open_order(db, *, registration=None, user=None, q, type, subscription_id=None) -> dict:
    """Reuses an unpaid order for the same price, otherwise creates one at the provider and records it."""
    provider = get_provider()
    col, oid = ("registration_id", registration["id"]) if registration else ("user_id", user["id"])
    rows = db.query(
        f"""SELECT * FROM subscription_transactions WHERE {col} = $1 AND status IN ('created','pending','failed') AND provider_order_id IS NOT NULL
        AND price_id = $2 AND total_minor = $3 AND type = $4 ORDER BY created_at DESC LIMIT 1""",
        [oid, q["price"]["id"], q["totalMinor"], type],
    ).rows
    tx = rows[0] if rows else None
    if not tx:
        id_ = str(uuid.uuid4())
        order = provider.create_order(amount=q["totalMinor"], currency=q["currency"], receipt=f"tx_{id_.replace('-', '')[:24]}",
                                      notes={"transactionId": id_, "purpose": type})  # no personal data is sent as notes
        if int(order["amount"]) != q["totalMinor"] or order["currency"] != q["currency"]:
            raise AppError(502, "PAYMENT_PROVIDER_ERROR", "The payment provider returned an unexpected order.")
        tx = db.query(
            """INSERT INTO subscription_transactions(id, type, registration_id, user_id, subscription_id, customer_email, customer_name, plan_id, plan_snapshot, price_id,
              country_code, currency_code, billing_interval, amount_minor, tax_minor, total_minor, tax_inclusive, provider_order_id, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,'created') RETURNING *""",
            [id_, type, registration["id"] if registration else None, user["id"] if user else None, subscription_id,
             registration["email"] if registration else user["email"], registration["full_name"] if registration else user["full_name"],
             q["plan"]["id"], plan_snapshot(q["plan"]), q["price"]["id"], q["market"]["country_code"], q["currency"], q["interval"],
             q["amountMinor"], q["taxMinor"], q["totalMinor"], q["taxInclusive"], order["id"]],
        ).rows[0]
    contact = (registration["phone"] if registration else None) or (user.get("phone") if user else None)
    prefill = {"name": registration["full_name"] if registration else user["full_name"],
               "email": registration["email"] if registration else user["email"]}
    if contact:
        prefill["contact"] = contact
    return {
        "transactionId": tx["id"], "orderId": tx["provider_order_id"], "keyId": provider.public_key_id(),
        "amount": int(tx["total_minor"]), "currency": tx["currency_code"],
        "description": f"{q['plan']['name']} plan, {'yearly' if q['interval'] == 'year' else 'monthly'}",
        "prefill": prefill, "quote": public_quote(q),
    }


def create_registration_order(registrationId, resumeToken, expectedTotalMinor=None, expectedCurrency=None) -> dict:
    """Step 2 of sign-up: the order is created from the stored, re-validated quote."""
    def run(db):
        reg = load_registration(db, registrationId, resumeToken, lock=True)
        if not is_open(reg):
            raise AppError(409, "REGISTRATION_CLOSED", "This account is already active. Please sign in." if reg["status"] == "activated"
                           else "This registration can no longer be paid. Please start again.")
        if not reg["password_hash"]:
            raise AppError(409, "REGISTRATION_CLOSED", "This registration expired. Please start again.")
        plan = db.query("SELECT code FROM subscription_plans WHERE id = $1", [reg["plan_id"]]).rows[0]
        q = quote(db, planCode=plan["code"], interval=reg["billing_interval"], country=reg["country_code"],
                  expected=expected_of({"expectedTotalMinor": expectedTotalMinor, "expectedCurrency": expectedCurrency}))
        # the price may have changed since the quote was stored: never charge an amount the visitor has not seen
        if q["price"]["id"] != reg["price_id"] or q["totalMinor"] != int(reg["total_minor"]) or q["currency"] != reg["currency_code"]:
            raise AppError(409, "PRICE_CHANGED", "The price changed. Please review the new amount before paying.", {"quote": public_quote(q)})
        settings = billing_settings(db)
        db.query("UPDATE pending_registrations SET expires_at = GREATEST(expires_at, now() + make_interval(hours => $2)) WHERE id = $1",
                 [reg["id"], settings["pendingRegistrationHours"]])
        return _open_order(db, registration=reg, q=q, type="initial")
    return with_tx(run)


def create_user_order(user, planCode, interval, countryCode=None, expectedTotalMinor=None, expectedCurrency=None) -> dict:
    """Renew, change plan or restart as a signed-in customer."""
    def run(db):
        rows = db.query("SELECT s.*, p.code AS plan_code FROM subscriptions s JOIN subscription_plans p ON p.id = s.plan_id WHERE s.user_id = $1 FOR UPDATE", [user.id]).rows
        sub = rows[0] if rows else None
        q = quote(db, planCode=planCode, interval=interval, country=countryCode or (sub["country_code"] if sub else None),
                  expected=expected_of({"expectedTotalMinor": expectedTotalMinor, "expectedCurrency": expectedCurrency}))
        if sub and sub["billing_model"] == "trial" and sub["admin_hold"]:
            raise AppError(403, "SUBSCRIPTION_ON_HOLD", "This trial was suspended or cancelled by our team, so it cannot be upgraded here. Please contact support.")
        if sub and sub["billing_model"] == "trial":
            type_ = "trial_conversion"
        else:
            type_ = "renewal" if sub and sub["billing_model"] not in ("complimentary", "trial") and sub["plan_id"] == q["plan"]["id"] else "plan_change"
        full = db.query("SELECT phone FROM users WHERE id = $1", [user.id]).rows
        return _open_order(db, user={"id": user.id, "email": user.email, "full_name": user.fullName, "phone": full[0]["phone"] if full else None},
                           q=q, type=type_, subscription_id=sub["id"] if sub else None)
    return with_tx(run)


# ------------------------------------------------------------------ settling a payment
def _apply_subscription(db, tx, user_id) -> dict:
    now = datetime.now(timezone.utc)
    rows = db.query("SELECT * FROM subscriptions WHERE user_id = $1 FOR UPDATE", [user_id]).rows
    sub = rows[0] if rows else None
    months = INTERVAL_MONTHS[tx["billing_interval"]]
    # renewing the same paid plan before it ends extends the term; anything else starts a fresh term today
    extend = bool(sub and sub["billing_model"] == "fixed_term" and sub["plan_id"] == tx["plan_id"] and sub["current_period_end"]
                  and sub["current_period_end"] > now and sub["status"] != "expired")
    start = sub["current_period_end"] if extend else now
    end = add_months_utc(start, months)
    converting = bool(sub and sub["billing_model"] == "trial")
    if not sub:
        type_ = "activated"
    elif converting:
        type_ = "trial_converted"
    elif sub["plan_id"] != tx["plan_id"]:
        type_ = "plan_changed"
    elif sub["billing_model"] == "complimentary":
        type_ = "plan_changed"
    else:
        type_ = "renewed"
    if sub:
        row = db.query(
            """UPDATE subscriptions SET plan_id = $2, status = 'active', billing_model = 'fixed_term', billing_interval = $3, country_code = $4, currency_code = $5,
              amount_minor = $6, tax_minor = $7, total_minor = $8, current_period_start = $9, current_period_end = $10,
              cancel_at_period_end = false, cancelled_at = NULL, provider = 'razorpay',
              paid_started_at = COALESCE(paid_started_at, $9), paid_ends_at = $10,
              trial_converted_at = CASE WHEN $11 THEN now() ELSE trial_converted_at END, price_id = $12
        WHERE id = $1 RETURNING *""",
            [sub["id"], tx["plan_id"], tx["billing_interval"], tx["country_code"], tx["currency_code"], tx["amount_minor"], tx["tax_minor"], tx["total_minor"], start, end,
             converting, tx["price_id"]],
        ).rows[0]
        if converting:
            from app.services.trial_service import on_converted  # imported here: trial_service imports this module
            on_converted(db, sub, row, now)
    else:
        row = db.query(
            """INSERT INTO subscriptions(user_id, plan_id, status, billing_model, billing_interval, country_code, currency_code, amount_minor, tax_minor, total_minor,
              current_period_start, current_period_end, provider, paid_started_at, paid_ends_at, price_id)
       VALUES ($1,$2,'active','fixed_term',$3,$4,$5,$6,$7,$8,$9,$10,'razorpay',$9,$10,$11) RETURNING *""",
            [user_id, tx["plan_id"], tx["billing_interval"], tx["country_code"], tx["currency_code"], tx["amount_minor"], tx["tax_minor"], tx["total_minor"], start, end, tx["price_id"]],
        ).rows[0]
    record_event(db, subscriptionId=row["id"], userId=user_id, type=type_, from_=sub["status"] if sub else None, to="active", planId=tx["plan_id"],
                 transactionId=tx["id"], periodStart=start, periodEnd=end,
                 metadata={"interval": tx["billing_interval"], "previousPlanId": sub["plan_id"] if sub else None}, dedupeKey=f"paid:{tx['id']}")
    return {"subscription": row, "start": start, "end": end, "type": type_}


def _activate_registration(db, reg, tx) -> dict:
    """Creates the account for a first payment; {userId: None, problem} when the email was taken meanwhile."""
    if reg["status"] == "activated":
        return {"userId": reg["user_id"], "created": False}
    if not reg["password_hash"]:
        return {"userId": None, "created": False, "problem": "registration_expired"}
    try:
        user = create_account(db, email=reg["email"], password_hash=reg["password_hash"], full_name=reg["full_name"], phone=reg["phone"],
                              timezone=reg["timezone"], currency=tx["currency_code"], email_verified=False)
    except AppError as e:
        if e.status == 409:
            return {"userId": None, "created": False, "problem": "email_taken"}
        raise
    db.query("UPDATE pending_registrations SET status = 'activated', user_id = $2, activated_at = now(), password_hash = NULL WHERE id = $1", [reg["id"], user["id"]])
    return {"userId": user["id"], "created": True}


def apply_provider_payment(transaction_id, payment: dict, source: str) -> dict:
    """The single place a provider payment is checked and applied (checkout verification and webhooks)."""
    def run(db):
        rows = db.query("SELECT * FROM subscription_transactions WHERE id = $1 FOR UPDATE", [transaction_id]).rows
        if not rows:
            raise not_found("Payment not found")
        tx = rows[0]
        if payment.get("order_id") != tx["provider_order_id"]:
            raise AppError(400, "PAYMENT_MISMATCH", "This payment does not belong to the order.")
        if int(payment.get("amount")) != int(tx["total_minor"]) or str(payment.get("currency")).upper() != tx["currency_code"]:
            audit(db, action="payment.amount_mismatch", entity_type="subscription_transaction", entity_id=tx["id"],
                  metadata={"source": source, "expected": int(tx["total_minor"]), "got": int(payment.get("amount"))})
            raise AppError(400, "PAYMENT_MISMATCH", "The paid amount does not match the order.")
        if tx["status"] in PAID_FINAL:
            return {"tx": tx, "status": tx["status"], "already": True}

        if payment.get("status") == "captured":
            problem = None
            user_id = tx["user_id"]
            created = False
            if tx["registration_id"]:
                reg = db.query("SELECT * FROM pending_registrations WHERE id = $1 FOR UPDATE", [tx["registration_id"]]).rows[0]
                r = _activate_registration(db, reg, tx)
                user_id, created, problem = r["userId"], r["created"], r.get("problem")
            held = bool(user_id and db.query("SELECT 1 FROM subscriptions WHERE user_id = $1 AND billing_model = 'trial' AND admin_hold", [user_id]).rowcount)
            if held:
                problem = "on_hold"  # an operator hold is never lifted by a payment: the money is recorded and the team decides
            period = _apply_subscription(db, tx, user_id) if user_id and not held else None
            reason = ("Paid while the trial was on hold. Contact the customer and refund, or lift the hold and convert it." if problem == "on_hold"
                      else "Paid, but the email address was registered by someone else meanwhile. Contact the customer and refund or merge." if problem == "email_taken"
                      else "Paid after the registration expired. Contact the customer and refund or recreate the account." if problem == "registration_expired" else None)
            upd = db.query(
                """UPDATE subscription_transactions SET status = 'paid', provider_payment_id = $2, payment_method = $3, paid_at = now(), failure_code = $4, failure_reason = $5,
                user_id = $6, subscription_id = $7, period_start = $8, period_end = $9
          WHERE id = $1 RETURNING *""",
                [tx["id"], payment.get("id"), safe_payment_method(payment), problem, reason, user_id,
                 period["subscription"]["id"] if period else None, period["start"] if period else None, period["end"] if period else None],
            ).rows[0]
            audit(db, actor_id=user_id, action="payment.paid", entity_type="subscription_transaction", entity_id=tx["id"],
                  metadata={"source": source, "created": created, "problem": problem})
            return {"tx": upd, "status": "paid", "created": created, "problem": problem, "userId": user_id}

        if payment.get("status") == "failed":
            upd = db.query(
                "UPDATE subscription_transactions SET status = 'failed', failure_code = $2, failure_reason = $3, payment_method = COALESCE($4, payment_method) WHERE id = $1 RETURNING *",
                [tx["id"], payment.get("error_code") or "payment_failed",
                 payment.get("error_description") or payment.get("error_reason") or "The payment was declined", safe_payment_method(payment)],
            ).rows[0]
            if tx["registration_id"]:
                db.query("UPDATE pending_registrations SET status = 'payment_failed' WHERE id = $1 AND status = 'pending_payment'", [tx["registration_id"]])
            return {"tx": upd, "status": "failed"}

        status = "authorized" if payment.get("status") == "authorized" else "pending"
        upd = db.query("UPDATE subscription_transactions SET status = $2 WHERE id = $1 AND status IN ('created','pending','authorized','failed') RETURNING *", [tx["id"], status]).rows
        return {"tx": upd[0] if upd else tx, "status": status}

    done = with_tx(run)
    try:
        _after_settle(done)
    except Exception as e:  # noqa: BLE001
        logger.warning("post-payment email failed: %s", e)
    return done


def _after_settle(done: dict) -> None:
    """Emails after the commit, at most once per transaction even if a webhook is retried."""
    tx = done["tx"]
    if done["status"] == "paid" and not done.get("already"):
        rows = query("UPDATE subscription_transactions SET receipt_sent_at = now() WHERE id = $1 AND receipt_sent_at IS NULL RETURNING *", [tx["id"]]).rows
        if not rows or not rows[0]["user_id"]:
            return
        base = {"plan": tx["plan_snapshot"]["name"], "amount": format_minor(tx["total_minor"], tx["currency_code"]),
                "interval": tx["billing_interval"], "periodEnd": tx["period_end"]}
        try:
            if done.get("created"):
                send_mail(to=tx["customer_email"], **tpl.paid_and_activated(tx["customer_name"], **base, verifyToken=create_verification_token(tx["user_id"])))
            else:
                send_mail(to=tx["customer_email"], **tpl.payment_receipt(tx["customer_name"], **base, renewal=tx["type"] in ("renewal", "plan_change")))
        except Exception:
            query("UPDATE subscription_transactions SET receipt_sent_at = NULL WHERE id = $1", [tx["id"]])
            raise
    if done["status"] == "failed":
        rows = query("UPDATE subscription_transactions SET failure_notice_sent_at = now() WHERE id = $1 AND failure_notice_sent_at IS NULL RETURNING *", [tx["id"]]).rows
        if not rows:
            return
        try:
            send_mail(to=tx["customer_email"], **tpl.payment_failed(tx["customer_name"], plan=tx["plan_snapshot"]["name"],
                                                                     amount=format_minor(tx["total_minor"], tx["currency_code"]), reason=tx["failure_reason"]))
        except Exception:
            query("UPDATE subscription_transactions SET failure_notice_sent_at = NULL WHERE id = $1", [tx["id"]])
            raise


def _settle_from_provider(tx, payment: dict, source: str) -> dict:
    """Authorized payments are captured with the exact stored amount; the result is what gets applied."""
    p = payment
    if p.get("status") == "authorized":
        p = get_provider().capture_payment(p["id"], int(tx["total_minor"]), tx["currency_code"])
    return apply_provider_payment(tx["id"], p, source)


# ------------------------------------------------------------------ the browser reports back
def verify_checkout(*, order_id, payment_id, signature, authorise) -> dict:
    """The signature is checked, then the payment is read back from Razorpay and compared with what we quoted."""
    rows = query("SELECT * FROM subscription_transactions WHERE provider_order_id = $1", [str(order_id or "")]).rows
    if not rows:
        raise not_found("Payment not found")
    tx = rows[0]
    authorise(tx)
    if not verify_checkout_signature(order_id=order_id, payment_id=payment_id, signature=signature):
        audit(None, action="payment.signature_rejected", entity_type="subscription_transaction", entity_id=tx["id"])
        raise AppError(400, "PAYMENT_VERIFICATION_FAILED", "We could not verify this payment. Your account was not activated.")
    payment = get_provider().fetch_payment(payment_id)
    if not payment or payment.get("order_id") != tx["provider_order_id"]:
        raise AppError(400, "PAYMENT_MISMATCH", "This payment does not belong to the order.")
    done = _settle_from_provider(tx, payment, "checkout")
    if done["status"] == "failed":
        raise AppError(402, "PAYMENT_FAILED", done["tx"]["failure_reason"] or "The payment was not completed.", {"retry": True})
    return {"status": "paid" if (done["status"] == "paid" or done["status"] in PAID_FINAL) else "processing",
            "activated": bool(done["tx"]["user_id"]), "transactionId": tx["id"]}


def registration_status(registrationId, resumeToken) -> dict:
    """For the processing screen: where is this registration right now?"""
    reg = load_registration(pool, registrationId, resumeToken)
    rows = query("SELECT status, failure_reason FROM subscription_transactions WHERE registration_id = $1 ORDER BY created_at DESC LIMIT 1", [reg["id"]]).rows
    tx = rows[0] if rows else None
    return {"registration": reg["status"], "activated": reg["status"] == "activated",
            "payment": tx["status"] if tx else None, "failureReason": tx["failure_reason"] if tx else None}


# ------------------------------------------------------------------ webhooks
def _entity_of(event: dict, key: str):
    return ((event.get("payload") or {}).get(key) or {}).get("entity")


def _tx_by_order(order_id):
    if not order_id:
        return None
    rows = query("SELECT * FROM subscription_transactions WHERE provider_order_id = $1", [order_id]).rows
    return rows[0] if rows else None


def _record_refund(refund: Optional[dict]) -> str:
    rows = query("SELECT * FROM subscription_transactions WHERE provider_payment_id = $1", [refund["payment_id"]]).rows if refund and refund.get("payment_id") else []
    if not rows:
        return "ignored"
    tx = rows[0]

    def run(db):
        locked = db.query("SELECT * FROM subscription_transactions WHERE id = $1 FOR UPDATE", [tx["id"]]).rows[0]
        db.query(
            """INSERT INTO subscription_refunds(transaction_id, provider_refund_id, amount_minor, currency_code, status, reason) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (provider_refund_id) DO UPDATE SET status = EXCLUDED.status, amount_minor = EXCLUDED.amount_minor""",
            [tx["id"], refund["id"], int(refund["amount"]), locked["currency_code"], refund.get("status") or "created", (refund.get("notes") or {}).get("reason")],
        )
        s = int(db.query("SELECT COALESCE(SUM(amount_minor),0) AS s FROM subscription_refunds WHERE transaction_id = $1 AND status = 'processed'", [tx["id"]]).rows[0]["s"])
        refunded = min(s, int(locked["total_minor"]))
        status = "refunded" if refunded >= int(locked["total_minor"]) else "partially_refunded" if refunded > 0 else "paid"
        if locked["status"] in ("paid", "partially_refunded", "refunded"):
            db.query("UPDATE subscription_transactions SET refunded_minor = $2, status = $3 WHERE id = $1", [tx["id"], refunded, status])
            if locked["user_id"]:
                record_event(db, userId=locked["user_id"], subscriptionId=locked["subscription_id"], type="refund", transactionId=tx["id"],
                             metadata={"refundId": refund["id"], "status": refund.get("status"), "amount": int(refund["amount"])},
                             dedupeKey=f"refund:{refund['id']}:{refund.get('status')}")
    with_tx(run)
    return "processed"


def _dispatch_event(event: dict) -> str:
    name = event.get("event")
    if name in ("payment.captured", "payment.authorized", "payment.failed", "order.paid"):
        payment = _entity_of(event, "payment")
        tx = _tx_by_order((payment or {}).get("order_id"))
        if not tx:
            return "ignored"
        _settle_from_provider(tx, payment, "webhook")
        return "processed"
    if name in ("refund.created", "refund.processed", "refund.failed"):
        return _record_refund(_entity_of(event, "refund"))
    return "ignored"


def handle_webhook(raw_body: bytes, signature: Optional[str], event_id_header: Optional[str]) -> dict:
    """Raw body in, outcome out. Raises for an invalid signature (400) and for processing errors (500, so Razorpay retries)."""
    if not webhook_configured():
        raise AppError(503, "WEBHOOK_NOT_CONFIGURED", "Webhook secret is not configured")
    if not verify_webhook_signature(raw_body, signature):
        raise AppError(400, "INVALID_SIGNATURE", "Invalid webhook signature")
    try:
        event = json.loads(raw_body.decode("utf-8"))
    except Exception:
        raise bad_request("Invalid JSON")
    event_id = event_id_header or f"body:{sha256(raw_body.decode('utf-8', 'replace'))}"
    rows = pool.query(
        """INSERT INTO payment_webhook_events(event_id, event_type, payload) VALUES ($1,$2,$3)
     ON CONFLICT (provider, event_id) DO UPDATE SET attempts = payment_webhook_events.attempts + 1
     RETURNING id, status""",
        [event_id, str(event.get("event") or "unknown")[:100], event],
    ).rows
    row = rows[0]
    if row["status"] in ("processed", "ignored"):
        return {"duplicate": True}
    try:
        outcome = _dispatch_event(event)
        pool.query("UPDATE payment_webhook_events SET status = $2, processed_at = now(), error = NULL WHERE id = $1", [row["id"], outcome])
        return {"duplicate": False, "outcome": outcome}
    except Exception as e:  # noqa: BLE001
        pool.query("UPDATE payment_webhook_events SET status = 'failed', error = $2 WHERE id = $1", [row["id"], str(e)[:500]])
        # a rejected (mismatched) payment will never succeed on retry: acknowledge it so Razorpay stops resending
        if isinstance(e, AppError) and e.status < 500 and e.code != "NOT_FOUND":
            return {"duplicate": False, "outcome": "rejected"}
        raise
