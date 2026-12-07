"""Welcome email + "how to begin" steps, editable by platform admins (stored in system_settings, key 'onboarding')."""
from __future__ import annotations

from copy import deepcopy
from typing import Optional

from app.database.session import pool

KEY = "onboarding"
PLACEHOLDERS = ["{name}", "{plan}"]

DEFAULTS = {
    "welcome": {
        "subject": "Welcome to Subscription Manager",
        "intro": "Hi {name}, thank you for verifying your email. Welcome to Subscription Manager: your {plan} plan is active, and here is how to begin:",
        "closing": "If you get stuck, just reply to this email and we will help.",
    },
    "steps": {
        "personal": [
            {"title": "Add your first renewal", "text": "Open Renewals and add the name, start and expiry date, cost and how often it renews.", "path": "/app/renewals"},
            {"title": "Choose your reminders", "text": "Under Reminders pick how many days before expiry, the time of day, and email or browser alerts.", "path": "/app/reminders"},
            {"title": "Turn on browser alerts", "text": "Under Devices & alerts enable alerts to be reminded while the app is open.", "path": "/app/devices"},
            {"title": "Complete renewals as you pay them", "text": "Press Complete on a renewal: the next period and its reminders are created for you.", "path": "/app/renewals"},
        ],
        "company": [
            {"title": "Create your company workspace", "text": "Use the workspace switcher to create your company, then invite your team under Team.", "path": "/app/team"},
            {"title": "Add your clients", "text": "Under Clients add each company you sell to, with a contact person and email.", "path": "/app/business/clients"},
            {"title": "List what you sell", "text": "Under Service Catalogue add each service with its price and billing cycle.", "path": "/app/business/catalogue"},
            {"title": "Subscribe your clients", "text": "Under Client Subscriptions choose the client, the service and the dates. Renew from the same place.", "path": "/app/business/subscriptions"},
            {"title": "Set up reminders", "text": "Under Reminder Rules choose when clients and your own team are reminded.", "path": "/app/business/reminder-rules"},
        ],
    },
}


def get_content(db=None) -> dict:
    """The saved content over the defaults (a missing or damaged part falls back to the default)."""
    db = db or pool
    rows = db.query("SELECT value FROM system_settings WHERE key = $1", [KEY]).rows
    saved = (rows[0]["value"] if rows else None) or {}
    out = deepcopy(DEFAULTS)
    for k, v in (saved.get("welcome") or {}).items():
        if k in out["welcome"] and isinstance(v, str):
            out["welcome"][k] = v
    for audience in ("personal", "company"):
        steps = (saved.get("steps") or {}).get(audience)
        if isinstance(steps, list) and steps:
            out["steps"][audience] = [{"title": str(s.get("title", "")), "text": str(s.get("text", "")), "path": s.get("path") or ""} for s in steps if isinstance(s, dict)]
    return out


def fill(text: str, *, name: str = "", plan: Optional[str] = "") -> str:
    return (text or "").replace("{name}", name or "").replace("{plan}", plan or "")
