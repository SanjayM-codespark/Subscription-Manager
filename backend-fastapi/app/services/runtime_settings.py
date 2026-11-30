"""Settings an operator can change at runtime from System configuration, stored in system_settings (key 'app_config').

Every value falls back to the environment variable of the same name, so an existing .env keeps working and a fresh
install needs no database row. Secrets (SMTP_PASS) are stored encrypted with SETTINGS_ENCRYPTION_KEY.
What can NOT live here: DATABASE_URL and SETTINGS_ENCRYPTION_KEY (needed before the database can be read or decrypted)
and process-level settings fixed at start-up (NODE_ENV, PORT, BASE_PATH, STATIC_DIR, UPLOAD_DIR).
"""
from __future__ import annotations

import re
import time
from typing import Any, Optional

from app.core.config import env
from app.core.errors import bad_request
from app.database.session import query
from app.services.razorpay_service import decrypt_secret, encrypt_secret

SETTINGS_KEY = "app_config"
CACHE_S = 10.0  # the API and the worker are separate processes; a change reaches both within this time

# name -> (label, kind, secret)
FIELDS: dict[str, dict] = {
    "APP_URL": {"label": "Public web address", "kind": "url", "hint": "Used in links inside emails, e.g. https://spidercrm.in"},
    "CORS_ORIGINS": {"label": "Allowed web origins", "kind": "origins", "hint": "Comma-separated sites allowed to call the API, e.g. https://spidercrm.in"},
    "SESSION_TTL_DAYS": {"label": "Customer session length (days)", "kind": "int", "min": 1, "max": 90},
    "COOKIE_SECURE": {"label": "Secure cookies", "kind": "bool", "hint": "Leave on (true) when the site is served over HTTPS"},
    "MAX_UPLOAD_MB": {"label": "Largest upload (MB)", "kind": "int", "min": 1, "max": 50},
    "LOGIN_OTP_ENABLED": {"label": "Two-step sign-in (email code)", "kind": "bool", "hint": "When on, customers must enter a 6-digit code emailed to them after their password. Needs working email (SMTP)"},
    "LOGIN_OTP_TTL_MINUTES": {"label": "Code is valid for (minutes)", "kind": "int", "min": 3, "max": 30},
    "SMTP_HOST": {"label": "SMTP host", "kind": "host"},
    "SMTP_PORT": {"label": "SMTP port", "kind": "int", "min": 1, "max": 65535},
    "SMTP_USER": {"label": "SMTP user", "kind": "text"},
    "SMTP_PASS": {"label": "SMTP password", "kind": "text", "secret": True},
    "MAIL_FROM": {"label": "From address", "kind": "text", "hint": 'e.g. Spider CRM <no-reply@spidercrm.in>'},
    "EMAIL_COMPANY_NAME": {"label": "Company name", "kind": "text", "hint": "Shown in the email header and footer"},
    "EMAIL_ADDRESS": {"label": "Address or contact line", "kind": "text", "hint": "Shown in the email footer; press Enter for a new line"},
}

_cache: Optional[dict] = None
_cache_at = 0.0


def invalidate() -> None:
    global _cache
    _cache = None


def stored() -> dict:
    """The raw stored document ({} when nothing is saved or the table cannot be read)."""
    global _cache, _cache_at
    if _cache is not None and time.monotonic() - _cache_at < CACHE_S:
        return _cache
    try:
        rows = query("SELECT value FROM system_settings WHERE key = $1", [SETTINGS_KEY]).rows
        _cache = dict(rows[0]["value"]) if rows else {}
    except Exception:
        _cache = {}
    _cache_at = time.monotonic()
    return _cache


def _from_admin(name: str) -> Optional[str]:
    doc = stored()
    if FIELDS[name].get("secret"):
        return decrypt_secret(doc.get(name + "_enc"))
    v = doc.get(name)
    return None if v in (None, "") else str(v)


def source_of(name: str) -> str:
    if _from_admin(name) is not None:
        return "admin"
    return "environment" if getattr(env, name, None) not in (None, "") else "none"


def get(name: str) -> Any:
    """The value in force: what an operator saved, else the environment variable, else the built-in default."""
    v = _from_admin(name)
    if v is None:
        return getattr(env, name, None)
    return int(v) if FIELDS[name]["kind"] == "int" else v


def cors_origins() -> list[str]:
    return [s.strip() for s in str(get("CORS_ORIGINS") or "").split(",") if s.strip()]


def login_otp_enabled() -> bool:
    return str(get("LOGIN_OTP_ENABLED") or "").lower() == "true"


def login_otp_ttl_minutes() -> int:
    return int(get("LOGIN_OTP_TTL_MINUTES") or 10)


def cookie_secure() -> bool:
    v = get("COOKIE_SECURE")
    return (v == "true") if v else env.is_prod


# ---------------------------------------------------------------- validation and saving
def normalise(name: str, raw: str) -> str:
    f = FIELDS[name]
    v = str(raw).strip()
    kind = f["kind"]

    def no(msg: str):
        raise bad_request(msg, {name: msg})

    if len(v) > 500:
        no("That is too long")
    if kind == "int":
        if not re.fullmatch(r"\d{1,6}", v) or not f["min"] <= int(v) <= f["max"]:
            no(f"Enter a whole number from {f['min']} to {f['max']}")
        return str(int(v))
    if kind == "bool":
        if v.lower() not in ("true", "false"):
            no("Choose true or false")
        return v.lower()
    if kind == "url":
        if not re.fullmatch(r"https?://[^\s/]+(/\S*)?", v):
            no("Enter a full address starting with http:// or https://")
        return v.rstrip("/")
    if kind == "imgurl":
        # mail clients block http images and anything that is not an address on the public internet
        if not re.fullmatch(r"https://[^\s/]+(/[^\s]*)?", v):
            no("Enter a public address starting with https://")
        return v
    if kind == "origins":
        parts = [p.strip().rstrip("/") for p in v.split(",") if p.strip()]
        if not parts or any(not re.fullmatch(r"https?://[^\s/,]+", p) for p in parts):
            no("Enter one or more origins like https://example.com, separated by commas")
        return ",".join(parts)
    if kind == "host" and not re.fullmatch(r"[A-Za-z0-9.-]+", v):
        no("Enter a host name such as smtp.example.com")
    return v


def apply_changes(db, changes: dict[str, Optional[str]]) -> list[str]:
    """changes: name -> new value, or None / "" to forget the saved value (the environment applies again).
    Returns the names changed. A secret that is simply absent from `changes` is kept as it is."""
    rows = db.query("SELECT value FROM system_settings WHERE key = $1 FOR UPDATE", [SETTINGS_KEY]).rows
    doc = dict(rows[0]["value"]) if rows else {}
    for name, raw in changes.items():
        if name not in FIELDS:
            raise bad_request(f"Unknown setting {name}")
        secret = FIELDS[name].get("secret")
        col = name + "_enc" if secret else name
        if raw is None or str(raw).strip() == "":
            doc.pop(col, None)
        else:
            doc[col] = encrypt_secret(str(raw).strip()) if secret else normalise(name, raw)
    db.query("INSERT INTO system_settings(key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()",
             [SETTINGS_KEY, doc])
    invalidate()
    return list(changes)


def describe() -> list[dict]:
    """What the admin screen shows. A secret's value is never sent, only whether one is set."""
    out = []
    for name, f in FIELDS.items():
        secret = bool(f.get("secret"))
        out.append({"name": name, "label": f["label"], "kind": f["kind"], "secret": secret, "hint": f.get("hint"),
                    "source": source_of(name), "isSet": source_of(name) != "none",
                    "value": None if secret else (None if get(name) is None else str(get(name)))})
    return out
