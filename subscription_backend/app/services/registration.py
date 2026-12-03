"""Pending (pay-first) registrations (modules/billing/registration.js)."""
from __future__ import annotations

import hmac
import re
from typing import Optional

from sqlalchemy.exc import DBAPIError

from app.core.errors import AppError, not_found
from app.core.security import hash_password, random_token, sha256
from app.database.session import pool, with_tx
from app.services.audit import audit
from app.services.entitlements import billing_settings
from app.services.pricing import public_quote, quote


def expected_of(b: dict) -> Optional[dict]:
    if b.get("expectedTotalMinor") is not None or b.get("expectedCurrency"):
        return {"totalMinor": b.get("expectedTotalMinor"), "currency": b.get("expectedCurrency")}
    return None


def load_registration(db, id_, token, lock: bool = False):
    """The registration for this id when the resume token matches; a wrong id or token looks like 'not found'."""
    if not re.match(r"^[0-9a-f-]{36}$", str(id_ or ""), re.I) or not token:
        raise not_found("Registration not found")
    rows = db.query(f"SELECT * FROM pending_registrations WHERE id = $1 {'FOR UPDATE' if lock else ''}", [id_]).rows
    reg = rows[0] if rows else None
    if not reg or not hmac.compare_digest(reg["resume_token_hash"].encode(), sha256(token).encode()):
        raise not_found("Registration not found")
    return reg


def is_open(reg) -> bool:
    return reg["status"] in ("pending_payment", "payment_failed")


def _cancel_unpaid_orders(db, registration_id) -> None:
    db.query("UPDATE subscription_transactions SET status = 'cancelled' WHERE registration_id = $1 AND status IN ('created','pending','failed')", [registration_id])


def _sqlstate(e: Exception) -> Optional[str]:
    return getattr(getattr(e, "orig", None), "sqlstate", None)


def register_pending(b: dict, ip) -> dict:
    """Step 1 of sign-up: holds the details and the server-side quote. No user exists yet, so nothing can sign in."""
    password_hash = hash_password(b["password"])
    settings = billing_settings(pool)
    resume_token = random_token()
    attempt = 0
    while True:
        try:
            return with_tx(lambda db: _register_pending_tx(db, b, ip, password_hash, settings, resume_token))
        except DBAPIError as e:
            if _sqlstate(e) == "23505" and attempt == 0:
                attempt += 1  # two parallel attempts for the same email: the second refreshes the first
                continue
            raise


def _register_pending_tx(db, b, ip, password_hash, settings, resume_token):
    if db.query("SELECT 1 FROM users WHERE email = $1", [b["email"]]).rowcount:
        raise AppError(409, "EMAIL_EXISTS", "An account with this email already exists. Sign in instead, or use Subscription in your account to renew.")
    q = quote(db, planCode=b["planCode"], interval=b["interval"], country=b["countryCode"], expected=expected_of(b))
    ex_rows = db.query("SELECT * FROM pending_registrations WHERE email = $1 AND status IN ('pending_payment','payment_failed') FOR UPDATE", [b["email"]]).rows
    existing = ex_rows[0] if ex_rows else None
    if existing:
        if db.query("SELECT 1 FROM subscription_transactions WHERE registration_id = $1 AND status IN ('authorized','paid')", [existing["id"]]).rowcount:
            raise AppError(409, "PAYMENT_IN_PROGRESS", "A payment for this email is being confirmed. Please wait a minute, then sign in.")
        _cancel_unpaid_orders(db, existing["id"])
    cols = [q["plan"]["id"], q["price"]["id"], b["countryCode"], q["market"]["country_code"], q["currency"], q["interval"], q["amountMinor"],
            q["taxMinor"], q["totalMinor"], q["taxInclusive"], b["fullName"], b["phone"], password_hash, sha256(resume_token), b["timezone"],
            settings["pendingRegistrationHours"]]
    if existing:
        row = db.query(
            """UPDATE pending_registrations SET status = 'pending_payment', plan_id = $2, price_id = $3, requested_country = $4, country_code = $5, currency_code = $6,
                    billing_interval = $7, amount_minor = $8, tax_minor = $9, total_minor = $10, tax_inclusive = $11, full_name = $12, phone = $13,
                    password_hash = $14, resume_token_hash = $15, timezone = $16, consent_at = now(), expires_at = now() + make_interval(hours => $17)
              WHERE id = $1 RETURNING *""",
            [existing["id"], *cols],
        ).rows[0]
    else:
        row = db.query(
            """INSERT INTO pending_registrations(email, plan_id, price_id, requested_country, country_code, currency_code, billing_interval, amount_minor, tax_minor,
                    total_minor, tax_inclusive, full_name, phone, password_hash, resume_token_hash, timezone, consent_at, expires_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16, now(), now() + make_interval(hours => $17)) RETURNING *""",
            [b["email"], *cols],
        ).rows[0]
    audit(db, actor_id=None, action="registration.started", entity_type="pending_registration", entity_id=row["id"],
          metadata={"plan": q["plan"]["code"], "country": q["market"]["country_code"]}, ip=ip)
    return {"registrationId": row["id"], "resumeToken": resume_token, "quote": public_quote(q), "expiresAt": row["expires_at"]}


def requote(b: dict) -> dict:
    """A new validated quote for an open registration: another country, plan or billing period."""
    def run(db):
        reg = load_registration(db, b["registrationId"], b["resumeToken"], lock=True)
        if not is_open(reg):
            raise AppError(409, "REGISTRATION_CLOSED", "This registration can no longer be paid. Please start again.")
        if db.query("SELECT 1 FROM subscription_transactions WHERE registration_id = $1 AND status IN ('authorized','paid')", [reg["id"]]).rowcount:
            raise AppError(409, "PAYMENT_IN_PROGRESS", "A payment is being confirmed. Please wait a minute.")
        plan = db.query("SELECT code FROM subscription_plans WHERE id = $1", [reg["plan_id"]]).rows[0]
        q = quote(db, planCode=b.get("planCode") or plan["code"], interval=b.get("interval") or reg["billing_interval"],
                  country=b.get("countryCode") or reg["country_code"], expected=expected_of(b))
        _cancel_unpaid_orders(db, reg["id"])
        db.query(
            """UPDATE pending_registrations SET status = 'pending_payment', plan_id = $2, price_id = $3, requested_country = $4, country_code = $5, currency_code = $6,
              billing_interval = $7, amount_minor = $8, tax_minor = $9, total_minor = $10, tax_inclusive = $11 WHERE id = $1""",
            [reg["id"], q["plan"]["id"], q["price"]["id"], b.get("countryCode") or reg["requested_country"], q["market"]["country_code"], q["currency"],
             q["interval"], q["amountMinor"], q["taxMinor"], q["totalMinor"], q["taxInclusive"]],
        )
        return {"quote": public_quote(q)}
    return with_tx(run)
