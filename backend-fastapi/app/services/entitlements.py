"""One place that says what a plan can do (port of services/entitlements.js)."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Any, Optional

from app.core.errors import AppError
from app.database.session import pool

LIMITS = {
    "maxActiveRenewals": {"label": "Active renewals per workspace", "text": lambda n: f"Up to {n} active renewals per workspace", "unlimited": "Unlimited active renewals"},
    "maxCompanies": {"label": "Company workspaces you can own", "text": lambda n: f"{n} company workspace{'' if n == 1 else 's'}", "unlimited": "Unlimited company workspaces", "hideWhenZero": True},
    "maxMembers": {"label": "Members per company workspace", "text": lambda n: f"Up to {n} team members per company", "unlimited": "Unlimited team members", "hideWhenOne": True},
    "maxCustomCategories": {"label": "Custom categories per workspace", "text": lambda n: f"Up to {n} custom categories", "unlimited": "Unlimited custom categories"},
}

FEATURES = {
    "companyWorkspaces": {"label": "Company workspaces with roles and invitations"},
    "advancedReports": {"label": "Cost, payment, completion and assignment reports"},
    "csvExport": {"label": "CSV export of reports"},
    "customReminders": {"label": "Custom reminder schedule"},
    "pushAlerts": {"label": "Browser alerts for reminders"},
    "auditHistory": {"label": "Workspace audit history"},
}

BASIC_REPORTS = {"upcoming", "expired", "history"}


def _num(v):
    f = float(v)
    return int(f) if f == int(f) else f


def normalize_limits(raw: Optional[dict] = None) -> dict:
    raw = raw or {}
    return {k: _num(raw[k]) for k in LIMITS if raw.get(k) is not None}


def normalize_features(raw: Optional[dict] = None) -> dict:
    raw = raw or {}
    return {k: raw.get(k) is True for k in FEATURES}


def plan_highlights(plan: dict) -> list[str]:
    limits = normalize_limits(plan.get("limits"))
    features = normalize_features(plan.get("features"))
    out: list[str] = []
    company = features["companyWorkspaces"]
    if company:
        out += ["Unlimited clients and subscriptions", "Invoices and email reminders", "Client portal with online payment"]
    for key, d in LIMITS.items():
        if company and key in ("maxActiveRenewals", "maxCustomCategories"):
            continue   # limits of the earlier renewal lists, which company screens no longer show
        n = limits.get(key)
        if n == 0 and d.get("hideWhenZero"):
            continue
        if n is None:
            if key == "maxCompanies" and not features["companyWorkspaces"]:
                continue
            if key == "maxMembers" and not features["companyWorkspaces"]:
                continue
            out.append(d["unlimited"])
            continue
        if key == "maxMembers" and (not features["companyWorkspaces"] or (n <= 1 and d.get("hideWhenOne"))):
            continue
        out.append(d["text"](n))
    for key, d in FEATURES.items():
        # the other switches only affect the earlier renewal lists, so company plans do not advertise them
        if features[key] and (not company or key == "auditHistory"):
            out.append(d["label"])
    return out


DEFAULT_BILLING_SETTINGS = {
    "graceDays": 3,
    "expiryReminderDays": [7, 1],
    "pendingRegistrationHours": 24,
    "unsupportedCountryBehavior": "fallback",
    # free trials
    "trialGraceDays": 0,                  # days of full access after a trial ends (0 = none)
    "trialAfterGrace": "expired",         # status once the trial (and its grace) is over: expired | suspended
    "trialReminderDays": [7, 3, 1],       # reminders before the trial ends (the end date itself is always reminded)
    "trialPostExpiryDays": [3],           # follow-up reminders after the trial ended and nothing was paid
}


def billing_settings(db=None) -> dict:
    db = db or pool
    rows = db.query("SELECT value FROM system_settings WHERE key = 'billing'").rows
    return {**DEFAULT_BILLING_SETTINGS, **((rows[0]["value"] if rows else None) or {})}


def _now() -> datetime:
    return datetime.now(timezone.utc)


def access_for(sub: Optional[dict], settings: dict, now: Optional[datetime] = None) -> dict:
    """What a subscription allows right now, computed from dates (not from a stored flag)."""
    now = now or _now()
    if not sub:
        return {"mode": "none", "status": "none", "periodEnd": None, "graceEndsAt": None}
    if sub.get("billing_model") == "trial":
        return trial_access(sub, settings, now)
    end = sub.get("current_period_end")
    if sub["status"] in ("pending", "payment_failed"):
        return {"mode": "restricted", "status": sub["status"], "periodEnd": end, "graceEndsAt": None}
    if not end:
        return {"mode": "full", "status": sub["status"], "periodEnd": None, "graceEndsAt": None}
    cancelled = bool(sub.get("cancel_at_period_end")) or sub["status"] == "cancelled"
    if now <= end:
        return {"mode": "full", "status": "cancelled" if cancelled else "active", "periodEnd": end, "graceEndsAt": None}
    grace_ends = end + timedelta(days=settings["graceDays"])
    if now <= grace_ends and not sub.get("cancel_at_period_end") and sub["status"] != "cancelled":
        return {"mode": "grace", "status": "past_due", "periodEnd": end, "graceEndsAt": grace_ends}
    return {"mode": "restricted", "status": "expired", "periodEnd": end, "graceEndsAt": grace_ends}


def trial_access(sub: dict, settings: dict, now: datetime) -> dict:
    """Access during a free trial. Only the stored state 'trialing' or 'grace_period' can ever open access, and then only
    while the dates allow it: a trial that is stored as expired, suspended or cancelled stays closed whatever the date says."""
    status, end = sub["status"], sub.get("trial_ends_at")
    closed = {"mode": "restricted", "periodEnd": end, "graceEndsAt": None}
    if status in ("pending", "cancelled", "suspended") or not end:
        return {**closed, "status": status}
    if status == "expired":
        return {**closed, "status": "expired"}
    if now <= end:
        return {"mode": "full", "status": "trialing", "periodEnd": end, "graceEndsAt": None}
    grace_days = int(settings.get("trialGraceDays") or 0)
    grace_ends = end + timedelta(days=grace_days)
    if grace_days > 0 and now <= grace_ends:
        return {"mode": "grace", "status": "grace_period", "periodEnd": end, "graceEndsAt": grace_ends}
    return {**closed, "graceEndsAt": grace_ends if grace_days > 0 else None, "status": "suspended" if settings.get("trialAfterGrace") == "suspended" else "expired"}


def effective_plan_entitlements(sub: dict) -> dict:
    """What the subscription's plan grants. A trial keeps the limits and features it was given at sign-up, so editing the
    plan later never changes a trial that is already running."""
    snap = sub.get("trial_entitlements") if sub.get("billing_model") == "trial" else None
    if snap:
        return {"limits": normalize_limits(snap.get("limits")), "features": normalize_features(snap.get("features"))}
    return {"limits": normalize_limits(sub["limits"]), "features": normalize_features(sub["features"])}


SUBSCRIPTION_SQL = """SELECT s.*, p.code AS plan_code, p.name AS plan_name, p.audience, p.limits, p.features
  FROM subscriptions s JOIN subscription_plans p ON p.id = s.plan_id"""


def user_entitlements(db, user_id, now: Optional[datetime] = None) -> dict:
    """Entitlements of one user as the payer. Paid features are off whenever access is restricted."""
    settings = billing_settings(db)
    rows = db.query(f"{SUBSCRIPTION_SQL} WHERE s.user_id = $1", [user_id]).rows
    sub = rows[0] if rows else None
    access = access_for(sub, settings, now)
    live = access["mode"] in ("full", "grace")
    granted = effective_plan_entitlements(sub) if sub else {"limits": {}, "features": normalize_features({})}
    return {
        "payerUserId": user_id,
        "subscription": sub,
        "plan": {"id": sub["plan_id"], "code": sub["plan_code"], "name": sub["plan_name"]} if sub else None,
        "access": access,
        "limits": granted["limits"] if live else {},
        "features": granted["features"] if live else normalize_features({}),
        "writable": live,
    }


def workspace_entitlements(db, workspace_id, now: Optional[datetime] = None) -> dict:
    """A workspace is paid for by its owner: personal by its user, a company by whoever owns it now."""
    rows = db.query(
        """SELECT COALESCE((SELECT m.user_id FROM workspace_members m WHERE m.workspace_id = w.id AND m.role = 'owner' AND m.status = 'active'), w.created_by) AS payer
       FROM workspaces w WHERE w.id = $1""",
        [workspace_id],
    ).rows
    return user_entitlements(db, rows[0]["payer"] if rows else None, now)


# ---------------------------------------------------------------- guards (402 = payment / plan required)
def _plan_error(code: str, message: str, ent: dict) -> AppError:
    return AppError(402, code, message, {"upgrade": True, "plan": (ent["plan"] or {}).get("name"), "status": ent["access"]["status"]})


def assert_writable(ent: dict) -> None:
    if ent["writable"]:
        return
    ended = ent["access"]["mode"] == "restricted" and ent["subscription"]
    raise _plan_error(
        "SUBSCRIPTION_REQUIRED",
        "The subscription for this workspace has ended, so it is read-only. Renew the subscription to make changes."
        if ended else "This workspace has no active subscription, so it is read-only.", ent)


def assert_feature(ent: dict, key: str) -> None:
    assert_writable(ent)
    if ent["features"].get(key):
        return
    raise _plan_error("FEATURE_NOT_AVAILABLE",
                      f"{FEATURES[key]['label']} is not included in the {(ent['plan'] or {}).get('name') or 'current'} plan. Upgrade your plan to use it.", ent)


def assert_feature_for_read(ent: dict, key: str) -> None:
    """Read-only features (reports, exports) must still say why they are closed on an ended subscription."""
    if ent["features"].get(key):
        return
    if not ent["writable"]:
        raise _plan_error("SUBSCRIPTION_REQUIRED", "The subscription for this workspace has ended. Renew it to use this feature.", ent)
    raise _plan_error("FEATURE_NOT_AVAILABLE",
                      f"{FEATURES[key]['label']} is not included in the {(ent['plan'] or {}).get('name') or 'current'} plan. Upgrade your plan to use it.", ent)


def assert_within_limit(ent: dict, key: str, used: int) -> None:
    assert_writable(ent)
    cap = ent["limits"].get(key)
    if cap is None or used < cap:
        return
    plan = (ent["plan"] or {}).get("name") or "current"
    raise _plan_error("PLAN_LIMIT_REACHED",
                      f"The {plan} plan allows {'none' if cap == 0 else f'up to {cap}'}: {LIMITS[key]['label'].lower()}. Upgrade your plan to add more.", ent)


# ---------------------------------------------------------------- usage (what the limits are compared with)
class usage:
    @staticmethod
    def active_renewals(db, workspace_id) -> int:
        return int(db.query(
            """SELECT (SELECT count(*) FROM renewals WHERE workspace_id = $1 AND status = 'active')
            + (SELECT count(*) FROM client_services WHERE workspace_id = $1 AND status <> 'cancelled') AS c""", [workspace_id]).rows[0]["c"])

    @staticmethod
    def owned_companies(db, user_id) -> int:
        return int(db.query(
            """SELECT count(*) AS c FROM workspace_members m JOIN workspaces w ON w.id = m.workspace_id
        WHERE m.user_id = $1 AND m.role = 'owner' AND m.status = 'active' AND w.type = 'company' AND w.status <> 'archived'""", [user_id]).rows[0]["c"])

    @staticmethod
    def members(db, workspace_id) -> int:
        """active members plus invitations that are still open"""
        m = db.query("SELECT count(*) AS c FROM workspace_members WHERE workspace_id = $1 AND status = 'active'", [workspace_id]).rows[0]["c"]
        i = db.query("SELECT count(*) AS c FROM workspace_invitations WHERE workspace_id = $1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now()", [workspace_id]).rows[0]["c"]
        return int(m) + int(i)

    @staticmethod
    def active_members(db, workspace_id) -> int:
        return int(db.query("SELECT count(*) AS c FROM workspace_members WHERE workspace_id = $1 AND status = 'active'", [workspace_id]).rows[0]["c"])

    @staticmethod
    def custom_categories(db, workspace_id) -> int:
        return int(db.query("SELECT count(*) AS c FROM categories WHERE workspace_id = $1", [workspace_id]).rows[0]["c"])
