"""In-app inbox, browser alerts, devices, reminder rules and preferences (modules/notifications/routes.js)."""
from __future__ import annotations

import time
from typing import Annotated, Literal, Optional

from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel, Field, StringConstraints, field_validator

from app.core.errors import not_found
from app.core.security import random_token
from app.database.session import pool, query, with_tx
from app.middleware.auth import AuthCtx, require_auth
from app.middleware.rate_limit import client_ip
from app.middleware.workspace import WorkspaceCtx, workspace_access
from app.services.audit import audit
from app.services.entitlements import assert_feature
from app.services.reminders import enqueue, reschedule_workspace, rule_offsets
from app.utils.dates import today_in
from app.utils.http import created, ok
from app.utils.pagination import PageQ, page_rows
from app.utils.validation import Uuid, UuidPath, query_params

STATUSES = Literal["pending", "processing", "sent", "failed", "cancelled", "skipped"]


def notif_dto(n) -> dict:
    out = {
        "id": n["id"], "number": n.get("display_no") or n.get("seq_no"), "workspaceId": n["workspace_id"], "renewalId": n["renewal_id"],
        "kind": n["kind"], "channel": n["channel"], "title": n["title"], "body": n["body"], "link": n["link"], "status": n["status"],
        "scheduledFor": n["scheduled_for"], "sentAt": n["sent_at"], "readAt": n["read_at"], "createdAt": n["created_at"],
    }
    if n.get("last_error") is not None:
        out["lastError"] = n["last_error"]
    out["attempts"] = n["attempts"]
    return out


# ------------------------------------------------ /notifications (per user)
notification_router = APIRouter(prefix="/notifications", tags=["notifications"], dependencies=[Depends(require_auth)])

# In-app inbox: due, still-relevant rows across every workspace the user actively belongs to.
INBOX = """FROM notifications n
  JOIN workspace_members m ON m.workspace_id = n.workspace_id AND m.user_id = n.user_id AND m.status = 'active'
 WHERE n.user_id = $1 AND n.channel = 'in_app' AND n.status IN ('pending','processing','sent') AND n.scheduled_for <= now()"""


class InboxQ(PageQ):
    unread: Optional[Literal["true", "false"]] = None


@notification_router.get("")
def inbox(q: InboxQ = Depends(query_params(InboxQ)), auth: AuthCtx = Depends(require_auth)):
    # the number is the position in the user's whole inbox (oldest = 1), assigned before the unread filter so it never changes
    unread = "WHERE x.read_at IS NULL" if q.unread == "true" else ""
    rows, meta = page_rows(
        f"SELECT x.*, COUNT(*) OVER() AS total FROM (SELECT n.*, row_number() OVER (ORDER BY n.scheduled_for, n.id) AS display_no {INBOX}) x {unread} ORDER BY x.display_no DESC",
        [auth.user.id], q.page, q.pageSize)
    unread_count = int(query(f"SELECT COUNT(*) AS c {INBOX} AND n.read_at IS NULL", [auth.user.id]).rows[0]["c"])
    return ok({"items": [notif_dto(r) for r in rows], "unreadCount": unread_count}, meta)


class AlertsQ(BaseModel):
    after: Optional[int] = Field(None, ge=0)


@notification_router.get("/alerts")
def alerts(q: AlertsQ = Depends(query_params(AlertsQ)), auth: AuthCtx = Depends(require_auth)):
    """Reminders released for this user's registered browsers; the browser keeps its own millisecond cursor."""
    now = int(time.time() * 1000)
    if q.after is None:
        return ok({"items": [], "cursor": now})
    rows = query(
        """SELECT n.id, n.title, n.body, n.link, floor(extract(epoch FROM n.sent_at) * 1000)::bigint AS at
         FROM notifications n
         JOIN workspace_members m ON m.workspace_id = n.workspace_id AND m.user_id = n.user_id AND m.status = 'active'
         LEFT JOIN renewals r ON r.id = n.renewal_id
         LEFT JOIN renewal_periods per ON per.id = n.renewal_period_id
        WHERE n.user_id = $1 AND n.channel = 'push' AND n.status = 'sent'
          AND floor(extract(epoch FROM n.sent_at) * 1000) > $2 AND n.sent_at > now() - interval '1 day'
          AND (n.kind <> 'reminder' OR (r.status = 'active' AND per.status = 'current'))
          AND (n.kind <> 'client_reminder' OR EXISTS (SELECT 1 FROM service_renewals sr WHERE sr.id = n.service_renewal_id AND sr.status = 'current'))
        ORDER BY n.sent_at, n.id LIMIT 10""",
        [auth.user.id, q.after]).rows
    # free-trial reminders released as browser alerts travel the same way
    trial_rows = query(
        """SELECT t.id, t.title, t.body, floor(extract(epoch FROM t.sent_at) * 1000)::bigint AS at
         FROM trial_notifications t JOIN subscriptions s ON s.id = t.subscription_id
        WHERE t.user_id = $1 AND t.channel = 'push' AND t.status = 'sent' AND s.billing_model = 'trial'
          AND floor(extract(epoch FROM t.sent_at) * 1000) > $2 AND t.sent_at > now() - interval '1 day'
        ORDER BY t.sent_at, t.id LIMIT 10""", [auth.user.id, q.after]).rows
    merged = sorted([*rows, *({**t, "link": "/app/subscription"} for t in trial_rows)], key=lambda r: (r["at"], str(r["id"])))[:10]
    return ok({"items": [{"id": n["id"], "title": n["title"], "body": n["body"], "link": n["link"]} for n in merged],
               "cursor": int(merged[-1]["at"]) if merged else max(q.after, now - 5000)})


@notification_router.post("/read-all")
def read_all(auth: AuthCtx = Depends(require_auth)):
    query("UPDATE notifications SET read_at = now() WHERE user_id = $1 AND channel = 'in_app' AND read_at IS NULL", [auth.user.id])
    return ok({"done": True})


@notification_router.post("/{id}/read")
def mark_read(id: UuidPath, auth: AuthCtx = Depends(require_auth)):
    res = query("UPDATE notifications SET read_at = COALESCE(read_at, now()) WHERE id = $1 AND user_id = $2 AND channel = 'in_app'", [id, auth.user.id])
    if not res.rowcount:
        raise not_found("Notification not found")
    return ok({"read": True})


# ------------------------------------------------------------- /devices
device_router = APIRouter(prefix="/devices", tags=["devices"], dependencies=[Depends(require_auth)])


def device_dto(d) -> dict:
    return {"id": d["id"], "number": d.get("display_no") or d.get("seq_no"), "platform": d["platform"], "isActive": d["is_active"],
            "lastSeenAt": d["last_seen_at"], "createdAt": d["created_at"]}


class DeviceListQ(BaseModel):
    page: Optional[int] = Field(None, ge=1, le=1_000_000)
    pageSize: int = Field(10, ge=1, le=100)


class DeviceBody(BaseModel):
    platform: Literal["android", "ios", "web"]
    token: Annotated[str, StringConstraints(min_length=20, max_length=4096)]


class DeviceTokenBody(BaseModel):
    token: Annotated[str, StringConstraints(min_length=20, max_length=4096)]


@device_router.get("")
def list_devices(q: DeviceListQ = Depends(query_params(DeviceListQ)), auth: AuthCtx = Depends(require_auth)):
    # Without ?page the full (small) list is returned for callers that need every device; with it, one page.
    if not q.page:
        rows = query("SELECT d.*, row_number() OVER (ORDER BY d.created_at, d.id) AS display_no FROM devices d WHERE d.user_id = $1 AND d.is_active ORDER BY d.created_at DESC",
                     [auth.user.id]).rows
        return ok([device_dto(r) for r in rows])
    rows, meta = page_rows("SELECT x.*, COUNT(*) OVER() AS total FROM (SELECT d.*, row_number() OVER (ORDER BY d.created_at, d.id) AS display_no FROM devices d WHERE d.user_id = $1 AND d.is_active) x ORDER BY x.created_at DESC, x.id",
                           [auth.user.id], q.page, q.pageSize)
    return ok([device_dto(r) for r in rows], meta)


# A token belongs to exactly one user: re-registering on a shared handset reassigns it.
@device_router.post("")
def register_device(body: DeviceBody, auth: AuthCtx = Depends(require_auth)):
    rows = query(
        """INSERT INTO devices(user_id, platform, token) VALUES ($1,$2,$3)
       ON CONFLICT (token) DO UPDATE SET user_id = EXCLUDED.user_id, platform = EXCLUDED.platform, is_active = true, last_seen_at = now()
       RETURNING *""", [auth.user.id, body.platform, body.token]).rows
    return created(device_dto(rows[0]))


@device_router.put("/{id}")
def update_device(id: UuidPath, body: DeviceTokenBody, auth: AuthCtx = Depends(require_auth)):
    rows = query("UPDATE devices SET token = $3, is_active = true, last_seen_at = now() WHERE id = $1 AND user_id = $2 RETURNING *",
                 [id, auth.user.id, body.token]).rows
    if not rows:
        raise not_found("Device not found")
    return ok(device_dto(rows[0]))


@device_router.delete("/{id}")
def remove_device(id: UuidPath, auth: AuthCtx = Depends(require_auth)):
    if not query("UPDATE devices SET is_active = false WHERE id = $1 AND user_id = $2", [id, auth.user.id]).rowcount:
        raise not_found("Device not found")
    return ok({"removed": True})


# --------------------------------------- /workspaces/:id (rules, prefs, test)
reminder_router = APIRouter(prefix="/workspaces/{workspaceId}", tags=["reminders"], dependencies=[Depends(require_auth)])


def _rules_dto(ws) -> dict:
    own = query("SELECT 1 FROM reminder_rules WHERE workspace_id = $1 LIMIT 1", [ws.id]).rowcount > 0
    days = query("SELECT days_before FROM reminder_rules WHERE workspace_id = $1 AND is_active ORDER BY days_before DESC", [ws.id])
    w = query("SELECT notification_channels, reminder_time, timezone FROM workspaces WHERE id = $1", [ws.id]).rows[0]
    # the time of day reminders go out, as HH:MM in the workspace's own timezone
    return {"days": [r["days_before"] for r in days.rows] if own else rule_offsets(pool, ws.id), "customised": own,
            "channels": w["notification_channels"], "time": str(w["reminder_time"])[:5], "timezone": w["timezone"]}


@reminder_router.get("/reminder-rules")
def get_rules(workspaceId: UuidPath, ws: WorkspaceCtx = Depends(workspace_access("renewal.read"))):
    return ok(_rules_dto(ws))


class Channels(BaseModel):
    email: bool
    push: bool


class RulesBody(BaseModel):
    days: Annotated[list[Annotated[int, Field(ge=0, le=365)]], Field(min_length=1, max_length=12)]
    channels: Optional[Channels] = None
    time: Optional[str] = None

    @field_validator("time")
    @classmethod
    def _time(cls, v):
        import re
        if v is not None and not re.match(r"^([01]\d|2[0-3]):[0-5]\d$", v):
            raise ValueError("Use a time such as 09:00 or 17:30")
        return v


@reminder_router.put("/reminder-rules")
def put_rules(workspaceId: UuidPath, request: Request, body: RulesBody, auth: AuthCtx = Depends(require_auth),
              ws: WorkspaceCtx = Depends(workspace_access("reminders.manage"))):
    assert_feature(ws.entitlements, "customReminders")
    days = list(dict.fromkeys(body.days))

    def run(db):
        db.query("DELETE FROM reminder_rules WHERE workspace_id = $1", [ws.id])
        for d in days:
            db.query("INSERT INTO reminder_rules(workspace_id, days_before) VALUES ($1,$2)", [ws.id, d])
        if body.channels:
            db.query("UPDATE workspaces SET notification_channels = $2 WHERE id = $1", [ws.id, body.channels.model_dump()])
        if body.time:
            db.query("UPDATE workspaces SET reminder_time = $2::time WHERE id = $1", [ws.id, body.time])
        reschedule_workspace(db, ws.id)
        audit(db, workspace_id=ws.id, actor_id=auth.user.id, action="reminder_rules.updated",
              metadata={"days": days, "channels": body.channels.model_dump() if body.channels else None, "time": body.time}, ip=client_ip(request))
    with_tx(run)
    return ok(_rules_dto(ws))


@reminder_router.get("/notification-preferences")
def get_prefs(workspaceId: UuidPath, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(workspace_access("renewal.read"))):
    rows = query("SELECT email_enabled, push_enabled FROM notification_preferences WHERE user_id = $1 AND workspace_id = $2", [auth.user.id, ws.id]).rows
    p = rows[0] if rows else None
    channels = query("SELECT notification_channels FROM workspaces WHERE id = $1", [ws.id]).rows[0]["notification_channels"]
    return ok({"emailEnabled": p["email_enabled"] if p else True, "pushEnabled": p["push_enabled"] if p else True, "workspaceAllows": channels})


class PrefsBody(BaseModel):
    emailEnabled: bool
    pushEnabled: bool


@reminder_router.put("/notification-preferences")
def put_prefs(workspaceId: UuidPath, body: PrefsBody, auth: AuthCtx = Depends(require_auth),
              ws: WorkspaceCtx = Depends(workspace_access("renewal.read", allow_restricted=True))):
    query(
        """INSERT INTO notification_preferences(user_id, workspace_id, email_enabled, push_enabled) VALUES ($1,$2,$3,$4)
       ON CONFLICT (user_id, workspace_id) DO UPDATE SET email_enabled = EXCLUDED.email_enabled, push_enabled = EXCLUDED.push_enabled, updated_at = now()""",
        [auth.user.id, ws.id, body.emailEnabled, body.pushEnabled])
    return ok({"emailEnabled": body.emailEnabled, "pushEnabled": body.pushEnabled})


class TestBody(BaseModel):
    renewalId: Optional[Uuid] = None


@reminder_router.post("/notifications/test")
def test_notification(workspaceId: UuidPath, body: TestBody, auth: AuthCtx = Depends(require_auth),
                      ws: WorkspaceCtx = Depends(workspace_access("renewal.read"))):
    """Queues a test message to the caller on all channels; the worker delivers it like any other."""
    batch = random_token(8)
    note = {"title": "Test notification", "body": f"This is a test from {ws.name}.", "link": "/notifications", "renewalId": None}
    if body.renewalId:
        rows = query("SELECT id, name, vendor, expiry_date FROM renewals WHERE id = $1 AND workspace_id = $2", [body.renewalId, ws.id]).rows
        if not rows:
            raise not_found("Renewal not found")
        r = rows[0]
        from datetime import date
        expiry = str(r["expiry_date"])[:10]
        left = (date.fromisoformat(expiry) - date.fromisoformat(today_in(ws.timezone))).days
        when = "expires today" if left == 0 else f"expires in {left} day{'' if left == 1 else 's'}" if left > 0 else f"expired {-left} day{'' if left == -1 else 's'} ago"
        vendor = f" ({r['vendor']})" if r["vendor"] else ""
        note = {"title": f"Test: {r['name']} {when}",
                "body": f"{r['name']}{vendor} {'expired' if left < 0 else 'expires'} on {expiry}. This is a test of the reminder, not a new reminder.",
                "link": f"/renewals/{r['id']}", "renewalId": r["id"]}
    for channel in ("in_app", "email", "push"):
        enqueue(pool, workspaceId=ws.id, userId=auth.user.id, renewalId=note["renewalId"], kind="test", channel=channel, title=note["title"],
                body=note["body"], link=note["link"], dedupeKey=f"test:{batch}:{channel}")
    return created({"queued": True})


class DeliveriesQ(PageQ):
    status: Optional[STATUSES] = None


# Delivery log for workspace admins (email/push outcomes incl. failures)
@reminder_router.get("/notifications/deliveries")
def deliveries(workspaceId: UuidPath, q: DeliveriesQ = Depends(query_params(DeliveriesQ)),
               ws: WorkspaceCtx = Depends(workspace_access("reminders.manage"))):
    params = [ws.id]
    st = ""
    if q.status:
        params.append(q.status)
        st = " AND status = $2"
    rows, meta = page_rows(
        f"""SELECT x.*, COUNT(*) OVER() AS total
         FROM (SELECT n.*, row_number() OVER (ORDER BY n.created_at, n.id) AS display_no FROM notifications n WHERE n.workspace_id = $1 AND n.channel <> 'in_app') x
        WHERE true{st} ORDER BY x.display_no DESC""", params, q.page, q.pageSize)
    return ok([notif_dto(r) for r in rows], meta)


router = notification_router
extra_routers = [device_router, reminder_router]
