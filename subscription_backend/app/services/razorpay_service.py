"""Razorpay access (services/razorpay.js).

Keys are entered by a platform admin and stored encrypted (AES-256-GCM, key derived with scrypt from
SETTINGS_ENCRYPTION_KEY) in the same format the Node backend used, so already-saved secrets keep working.
Everything the app needs from Razorpay goes through get_provider(), so tests swap in a fake with set_provider().
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import os
import time
from typing import Any, Optional

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from app.core.config import env
from app.core.errors import AppError
from app.database.session import query

SETTINGS_KEY = "razorpay"
_derived: Optional[bytes] = None


def _key() -> Optional[bytes]:
    global _derived
    if not env.SETTINGS_ENCRYPTION_KEY:
        return None
    if _derived is None:
        _derived = hashlib.scrypt(env.SETTINGS_ENCRYPTION_KEY.encode(), salt=b"rm-razorpay-settings", n=16384, r=8, p=1, dklen=32, maxmem=64 * 1024 * 1024)
    return _derived


def encryption_available() -> bool:
    return bool(env.SETTINGS_ENCRYPTION_KEY)


def encrypt_secret(plain: str) -> str:
    k = _key()
    if not k:
        raise AppError(503, "ENCRYPTION_NOT_CONFIGURED", "Set SETTINGS_ENCRYPTION_KEY in the backend environment before saving payment secrets.")
    iv = os.urandom(12)
    ct = AESGCM(k).encrypt(iv, str(plain).encode(), None)
    data, tag = ct[:-16], ct[-16:]
    return ".".join(base64.b64encode(b).decode() for b in (iv, tag, data))


def decrypt_secret(blob) -> Optional[str]:
    """Returns None when the value cannot be read (wrong or missing encryption key, damaged data)."""
    try:
        k = _key()
        if not k or not blob:
            return None
        iv, tag, data = (base64.b64decode(p) for p in str(blob).split("."))
        return AESGCM(k).decrypt(iv, data + tag, None).decode()
    except Exception:
        return None


# ---------------------------------------------------------------- which keys are in force
_cache: Optional[dict] = None
_cache_at = 0.0
CACHE_S = 10.0


def invalidate_credentials() -> None:
    global _cache
    _cache = None


def stored_settings():
    try:
        rows = query("SELECT value, updated_at FROM system_settings WHERE key = $1", [SETTINGS_KEY]).rows
        return rows[0] if rows else None
    except Exception:
        return None


def credentials() -> dict:
    """{keyId, keySecret, webhookSecret, source, webhookSource}; source is 'admin', 'environment' or 'none'."""
    global _cache, _cache_at
    if _cache and time.monotonic() - _cache_at < CACHE_S:
        return _cache
    row = stored_settings()
    v = (row["value"] if row else None) or {}
    secret = decrypt_secret(v.get("keySecretEnc"))
    hook_admin = decrypt_secret(v.get("webhookSecretEnc"))
    hook = hook_admin or env.RAZORPAY_WEBHOOK_SECRET
    if v.get("keyId") and secret:
        _cache = {"keyId": v["keyId"], "keySecret": secret, "webhookSecret": hook, "source": "admin",
                  "webhookSource": "admin" if hook_admin else ("environment" if env.RAZORPAY_WEBHOOK_SECRET else "none")}
    elif env.RAZORPAY_KEY_ID and env.RAZORPAY_KEY_SECRET:
        _cache = {"keyId": env.RAZORPAY_KEY_ID, "keySecret": env.RAZORPAY_KEY_SECRET, "webhookSecret": env.RAZORPAY_WEBHOOK_SECRET,
                  "source": "environment", "webhookSource": "environment" if env.RAZORPAY_WEBHOOK_SECRET else "none"}
    else:
        _cache = {"keyId": None, "keySecret": None, "webhookSecret": hook, "source": "none",
                  "webhookSource": ("admin" if hook_admin else "environment") if hook else "none"}
    _cache_at = time.monotonic()
    return _cache


def webhook_configured() -> bool:
    return bool(credentials()["webhookSecret"])


def mode_of(key_id: Optional[str]) -> Optional[str]:
    if not key_id:
        return None
    if key_id.startswith("rzp_test_"):
        return "test"
    if key_id.startswith("rzp_live_"):
        return "live"
    return "unknown"


def _client():
    import razorpay
    c = credentials()
    if not c["keyId"] or not c["keySecret"]:
        raise AppError(503, "PAYMENTS_NOT_CONFIGURED", "Online payments are not available right now. Please try again later.")
    return razorpay.Client(auth=(c["keyId"], c["keySecret"]))


def _provider_error(e: Exception) -> AppError:
    return AppError(502, "PAYMENT_PROVIDER_ERROR", str(e) or "The payment provider could not be reached")


def _wrap(fn):
    try:
        return fn(_client())
    except AppError:
        raise
    except Exception as e:
        raise _provider_error(e)


class RealProvider:
    def public_key_id(self):
        return credentials()["keyId"]

    def create_order(self, *, amount, currency, receipt, notes):
        return _wrap(lambda c: c.order.create({"amount": amount, "currency": currency, "receipt": receipt, "notes": notes}))

    def fetch_payment(self, payment_id):
        return _wrap(lambda c: c.payment.fetch(payment_id))

    def capture_payment(self, payment_id, amount, currency):
        return _wrap(lambda c: c.payment.capture(payment_id, amount, {"currency": currency}))

    def check_credentials(self):
        """A harmless read-only call (no money moves) that fails when Razorpay does not accept the keys."""
        try:
            _client().order.all({"count": 1})
            return {"ok": True}
        except AppError:
            raise
        except Exception as e:
            if "authentication" in str(e).lower() or "401" in str(e):
                raise AppError(400, "RAZORPAY_REJECTED_KEYS", "Razorpay did not accept these keys. Check the Key ID and Key Secret and that they are from the same mode (test or live).")
            raise _provider_error(e)


_real = RealProvider()
_provider: Any = _real


def set_provider(p: Any = None) -> None:
    """Test hook. Pass nothing to restore the real provider."""
    global _provider
    _provider = p or _real


def get_provider() -> Any:
    return _provider


# ---------------------------------------------------------------- signatures
def _hmac(secret: str, data: bytes) -> str:
    return hmac.new(secret.encode(), data, hashlib.sha256).hexdigest()


def _safe_equal(a, b) -> bool:
    x, y = str(a or "").encode(), str(b or "").encode()
    return len(x) == len(y) and hmac.compare_digest(x, y)


def verify_checkout_signature(*, order_id, payment_id, signature) -> bool:
    """HMAC-SHA256 of '<order_id>|<payment_id>' with the key secret (Razorpay's documented procedure)."""
    secret = credentials()["keySecret"]
    if not secret or not order_id or not payment_id or not signature:
        return False
    return _safe_equal(_hmac(secret, f"{order_id}|{payment_id}".encode()), signature)


def verify_webhook_signature(raw_body: bytes, signature) -> bool:
    """HMAC-SHA256 of the exact raw request body with the webhook secret."""
    secret = credentials()["webhookSecret"]
    if not secret or not signature or not isinstance(raw_body, (bytes, bytearray)):
        return False
    return _safe_equal(_hmac(secret, bytes(raw_body)), signature)


def safe_payment_method(p: Optional[dict]) -> Optional[dict]:
    """Only these fields of a Razorpay payment are kept; never a card number, CVV or token."""
    if not p:
        return None
    import re
    out: dict = {"method": p.get("method")}
    if p.get("card"):
        out.update({"network": p["card"].get("network"), "cardType": p["card"].get("type"), "last4": p["card"].get("last4")})
    if p.get("bank"):
        out["bank"] = p["bank"]
    if p.get("wallet"):
        out["wallet"] = p["wallet"]
    if p.get("vpa"):
        out["upi"] = re.sub(r"^(.{2}).*(@.*)$", r"\1***\2", str(p["vpa"]))
    return out
