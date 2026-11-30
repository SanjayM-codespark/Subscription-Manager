"""The logo shown in the header of every email, uploaded in System configuration > Server & email > Email branding.

It is kept in system_settings (key 'email_logo') and served without a login from GET /api/v1/public/email-logo, because a mail
client has to fetch it from a public https address. Only PNG and JPEG are accepted (checked by their file signature, not the name):
SVG can carry script and many mail clients do not draw it.
"""
from __future__ import annotations

import base64
import binascii
import hashlib
import time
from typing import Optional
from urllib.parse import urlsplit

from app.core.config import env
from app.core.errors import bad_request
from app.database.session import query

KEY = "email_logo"
MAX_BYTES = 512 * 1024
TYPES = {"image/png": b"\x89PNG\r\n\x1a\n", "image/jpeg": b"\xff\xd8\xff"}
PATH = "/api/v1/public/email-logo"

_meta_cache: Optional[dict] = None
_meta_at = 0.0
_preview_url: Optional[str] = None  # only used by the preview script


def invalidate() -> None:
    global _meta_cache
    _meta_cache = None


def info() -> Optional[dict]:
    """{'version', 'contentType', 'updatedAt'} of the uploaded logo, or None. Cached briefly; the image itself is not read."""
    global _meta_cache, _meta_at
    if _meta_cache is not None and time.monotonic() - _meta_at < 10.0:
        return _meta_cache or None
    try:
        rows = query("SELECT value->>'sha' AS sha, value->>'contentType' AS ct, updated_at FROM system_settings WHERE key = $1", [KEY]).rows
        _meta_cache = {"version": rows[0]["sha"][:12], "contentType": rows[0]["ct"], "updatedAt": rows[0]["updated_at"]} if rows and rows[0]["sha"] else {}
    except Exception:
        _meta_cache = {}
    _meta_at = time.monotonic()
    return _meta_cache or None


def public_url() -> str:
    """The address mail clients load the logo from: this API's public address (APP_URL's site plus BASE_PATH)."""
    if _preview_url is not None:
        return _preview_url
    meta = info()
    if not meta:
        return ""
    parts = urlsplit(str(env.APP_URL or ""))
    origin = f"{parts.scheme}://{parts.netloc}" if parts.scheme and parts.netloc else ""
    return f"{origin}{env.BASE_PATH}{PATH}?v={meta['version']}" if origin else ""


def load() -> Optional[tuple[bytes, str]]:
    rows = query("SELECT value FROM system_settings WHERE key = $1", [KEY]).rows
    if not rows or not rows[0]["value"].get("data"):
        return None
    v = rows[0]["value"]
    return base64.b64decode(v["data"]), v["contentType"]


def save(db, content_type: str, data_b64: str) -> dict:
    sig = TYPES.get(content_type)
    if not sig:
        raise bad_request("Upload a PNG or JPG image", {"logo": "Upload a PNG or JPG image"})
    try:
        raw = base64.b64decode(data_b64, validate=True)
    except (binascii.Error, ValueError):
        raise bad_request("That file could not be read", {"logo": "That file could not be read"})
    if not raw.startswith(sig):
        raise bad_request("That file is not a real PNG or JPG image", {"logo": "That file is not a real PNG or JPG image"})
    if len(raw) > MAX_BYTES:
        raise bad_request("The logo must be 500 KB or smaller", {"logo": "The logo must be 500 KB or smaller"})
    sha = hashlib.sha256(raw).hexdigest()
    db.query("INSERT INTO system_settings(key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()",
             [KEY, {"contentType": content_type, "data": base64.b64encode(raw).decode(), "sha": sha, "bytes": len(raw)}])
    invalidate()
    return {"bytes": len(raw), "version": sha[:12]}


def remove(db) -> None:
    db.query("DELETE FROM system_settings WHERE key = $1", [KEY])
    invalidate()
