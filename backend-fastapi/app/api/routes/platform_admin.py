"""Platform operator area (modules/platform-admin/routes.js and operator-auth.js).

By design nothing here returns renewal, payment or receipt details: only account-level metadata and aggregate counts.
Operators are a separate identity from customer users.
"""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Literal

from fastapi import APIRouter, BackgroundTasks, Depends, Path, Request

from app.api.routes import billing_admin
from app.api.routes.public import legal_dto
from app.core.config import env
from app.core.errors import bad_request, not_found, unauthorized
from app.core.security import hash_password, random_token, sha256, verify_password
from app.database.session import pool, query, with_tx
from app.middleware.auth import (OPERATOR_COOKIE, OperatorCtx, require_operator, require_operator_pw)
from app.middleware.rate_limit import auth_limiter, client_ip, sensitive_limiter
from app.schemas import platform as S
from app.services import runtime_settings as rs
from app.services.audit import audit
from app.utils.http import created, ok
from app.utils.pagination import like_pattern, order_by, page_rows
from app.utils.validation import UuidPath, query_params

OPERATOR_SESSION_HOURS = 8  # short, fixed lifetime: operators sign in again each working day
MAX_FAILED = 5
LOCK_MINUTES = 15
_dummy_hash = None

router = APIRouter(prefix="/platform-admin", tags=["platform-admin"])

# ------------------------------------------------------------------ operator sign-in (own cookie and sessions)
auth_router = APIRouter(prefix="/auth")


def _public_operator(o) -> dict:
    return {"id": o["id"], "email": o["email"], "fullName": o["full_name"], "mustChangePassword": o["must_change_password"]}


def _op_cookie(res, token: str) -> None:
    res.set_cookie(OPERATOR_COOKIE, token, httponly=True, samesite="strict",
                   secure=rs.cookie_secure(), path="/", max_age=OPERATOR_SESSION_HOURS * 3600)


_AUDIT_OP = "INSERT INTO audit_logs(actor_operator_id, action, entity_type, entity_id, ip) VALUES ($1::uuid,$3,'operator',$1::text,$2)"


@auth_router.post("/login", dependencies=[Depends(auth_limiter)])
def operator_login(request: Request, body: S.OperatorLoginBody):
    global _dummy_hash
    ip = client_ip(request)
    rows = query("SELECT * FROM operators WHERE email = $1", [body.email]).rows
    o = rows[0] if rows else None
    if not o:
        if _dummy_hash is None:
            _dummy_hash = hash_password("dummy-password-for-timing")
        verify_password(_dummy_hash, body.password)
        raise unauthorized("Invalid email or password")
    if o["locked_until"] and o["locked_until"] > datetime.now(timezone.utc):
        raise unauthorized("Account temporarily locked. Try again later.")
    if not verify_password(o["password_hash"], body.password):
        lock = o["failed_logins"] + 1 >= MAX_FAILED
        query("""UPDATE operators SET failed_logins = CASE WHEN $2 THEN 0 ELSE failed_logins + 1 END,
              locked_until = CASE WHEN $2 THEN now() + make_interval(mins => $3) ELSE locked_until END
        WHERE id = $1""", [o["id"], lock, LOCK_MINUTES])
        pool.query(_AUDIT_OP, [o["id"], ip, "platform.operator_login_failed"])
        raise unauthorized("Invalid email or password")
    if o["status"] != "active":
        raise unauthorized("Invalid email or password")
    query("UPDATE operators SET failed_logins = 0, locked_until = NULL, last_login_at = now() WHERE id = $1", [o["id"]])
    token = random_token()
    csrf = random_token(16)
    ua = request.headers.get("user-agent")
    query("""INSERT INTO operator_sessions(operator_id, token_hash, csrf_token, ip, user_agent, expires_at)
     VALUES ($1,$2,$3,$4,$5, now() + make_interval(hours => $6))""",
          [o["id"], sha256(token), csrf, ip, ua[:300] if ua else None, OPERATOR_SESSION_HOURS])
    pool.query(_AUDIT_OP, [o["id"], ip, "platform.operator_login"])
    res = ok({"operator": _public_operator(o), "csrfToken": csrf})
    _op_cookie(res, token)
    return res


@auth_router.get("/me")
def operator_me(op: OperatorCtx = Depends(require_operator_pw)):
    rows = query("SELECT csrf_token FROM operator_sessions WHERE id = $1", [op.session_id]).rows
    o = op.operator
    return ok({"operator": {"id": o.id, "email": o.email, "fullName": o.fullName, "mustChangePassword": o.mustChangePassword}, "csrfToken": rows[0]["csrf_token"]})


@auth_router.post("/logout")
def operator_logout(op: OperatorCtx = Depends(require_operator_pw)):
    query("UPDATE operator_sessions SET revoked_at = now() WHERE id = $1", [op.session_id])
    res = ok({"loggedOut": True})
    res.delete_cookie(OPERATOR_COOKIE, path="/")
    return res


@auth_router.post("/change-password", dependencies=[Depends(sensitive_limiter)])
def operator_change_password(request: Request, body: S.OperatorChangePasswordBody, op: OperatorCtx = Depends(require_operator_pw)):
    o = query("SELECT * FROM operators WHERE id = $1", [op.operator.id]).rows[0]
    if not verify_password(o["password_hash"], body.currentPassword):
        raise bad_request("Current password is incorrect", {"currentPassword": "Current password is incorrect"})
    if body.currentPassword == body.newPassword:
        raise bad_request("Choose a different password", {"newPassword": "Choose a different password"})
    h = hash_password(body.newPassword)
    ip = client_ip(request)

    def run(db):
        db.query("UPDATE operators SET password_hash = $2, must_change_password = false, failed_logins = 0, locked_until = NULL WHERE id = $1", [op.operator.id, h])
        db.query("UPDATE operator_sessions SET revoked_at = now() WHERE operator_id = $1 AND id <> $2 AND revoked_at IS NULL", [op.operator.id, op.session_id])
        db.query(_AUDIT_OP, [op.operator.id, ip, "platform.operator_password_changed"])
    with_tx(run)
    return ok({"changed": True})


router.include_router(auth_router)

# ------------------------------------------------------------------ everything else needs an operator session
protected = APIRouter(dependencies=[Depends(require_operator)])
protected.include_router(billing_admin.router)
protected.include_router(billing_admin.razorpay_router)
protected.include_router(billing_admin.app_config_router)

USER_SORTS = {"id": "seq_no", "email": "lower(email)", "name": "lower(full_name)", "status": "status", "lastLogin": "last_login_at", "created": "created_at"}
WORKSPACE_SORTS = {"id": "w.display_no", "name": "lower(w.name)", "status": "w.status", "members": "members", "renewals": "renewals", "created": "w.created_at"}
NOTIFICATION_SORTS = {"id": "display_no", "channel": "channel", "status": "status", "attempts": "attempts", "scheduled": "scheduled_for", "created": "created_at"}
AUDIT_SORTS = {"id": "a.id", "action": "a.action", "created": "a.created_at"}


def _status_counts(table: str, where: str, params: list, alias: str = "") -> dict:
    """Rows per status for the tab badges: { active, suspended, ..., all }. `where` is the search-only clause."""
    col = f"{alias}status"
    rows = query(f"SELECT {col} AS status, count(*) AS n FROM {table} {'w' if alias else ''} {where} GROUP BY {col}", params).rows
    out = {r["status"]: int(r["n"]) for r in rows}
    return {**out, "all": sum(int(r["n"]) for r in rows)}


@protected.get("/stats")
def stats():
    u = query("SELECT count(*) AS total, count(*) FILTER (WHERE status = 'active') AS active, count(*) FILTER (WHERE created_at > now() - interval '7 days') AS new7 FROM users")
    w = query("""SELECT count(*) FILTER (WHERE type = 'company') AS companies, count(*) FILTER (WHERE type = 'personal') AS personal,
                  count(*) FILTER (WHERE status = 'suspended') AS suspended FROM workspaces WHERE status <> 'archived'""")
    r = query("SELECT count(*) AS total, count(*) FILTER (WHERE status = 'active') AS active FROM renewals")
    n = query("SELECT channel, status, count(*) AS count FROM notifications WHERE channel <> 'in_app' AND created_at > now() - interval '7 days' GROUP BY 1, 2")
    h = query("""SELECT now() AS db_time, (SELECT count(*) FROM notifications WHERE status = 'pending' AND next_attempt_at < now() - interval '15 minutes') AS stuck,
                  (SELECT count(*) FROM notifications WHERE status = 'processing' AND locked_at < now() - interval '5 minutes') AS stale""")
    return ok({
        "users": u.rows[0], "workspaces": w.rows[0], "renewals": r.rows[0],
        "notifications7d": [{"channel": x["channel"], "status": x["status"], "count": int(x["count"])} for x in n.rows],
        "health": {"database": "ok", "dbTime": h.rows[0]["db_time"], "overdueQueue": int(h.rows[0]["stuck"]), "staleLocks": int(h.rows[0]["stale"])},
    })


@protected.get("/users")
def list_users(q: S.UsersQ = Depends(query_params(S.UsersQ))):
    params: list = []
    where = ""
    if q.q:
        params.append(like_pattern(q.q))
        where = "WHERE (email ILIKE $1 OR full_name ILIKE $1 OR phone ILIKE $1)"
    # tab counts follow the search but not the selected tab, so every tab shows how many it holds
    counts = _status_counts("users", where, params)
    if q.status:
        params.append(q.status)
        where += f"{' AND' if where else 'WHERE'} status = ${len(params)}"
    rows, meta = page_rows(
        f"""SELECT id, seq_no, email, full_name, phone, status, email_verified_at, last_login_at, created_at, COUNT(*) OVER() AS total
         FROM users {where} {order_by(USER_SORTS, q.sort, q.order, {'key': 'created', 'order': 'desc'}, 'id')}""", params, q.page, q.pageSize)
    return ok([{"id": u["id"], "number": u["seq_no"], "email": u["email"], "fullName": u["full_name"], "phone": u["phone"], "status": u["status"],
                "emailVerified": bool(u["email_verified_at"]), "lastLoginAt": u["last_login_at"], "createdAt": u["created_at"]} for u in rows],
              {**meta, "counts": counts})


@protected.patch("/users/{id}/status")
def set_user_status(id: UuidPath, request: Request, body: S.UserStatusBody, op: OperatorCtx = Depends(require_operator)):
    def run(db):
        rows = db.query("UPDATE users SET status = $2 WHERE id = $1 AND status <> 'deactivated' RETURNING id", [id, body.status]).rows
        if not rows:
            raise not_found("User not found")
        if body.status == "suspended":
            db.query("UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL", [id])
        audit(db, actor_operator_id=op.operator.id, action=f"platform.user_{body.status}", entity_type="user", entity_id=id, ip=client_ip(request))
    with_tx(run)
    return ok({"updated": True})


@protected.get("/workspaces")
def list_workspaces(q: S.WorkspacesQ = Depends(query_params(S.WorkspacesQ))):
    params: list = [q.type]
    where = "WHERE w.type = $1"
    if q.q:
        params.append(like_pattern(q.q))
        where += f" AND w.name ILIKE ${len(params)}"
    counts = _status_counts("workspaces", where, params, "w.")
    if q.status:
        params.append(q.status)
        where += f" AND w.status = ${len(params)}"
    rows, meta = page_rows(
        f"""SELECT w.id, w.display_no, w.name, w.type, w.status, w.timezone, w.default_currency, w.created_at, u.email AS owner_email,
              (SELECT count(*) FROM workspace_members m WHERE m.workspace_id = w.id AND m.status = 'active') AS members,
              (SELECT count(*) FROM renewals r WHERE r.workspace_id = w.id) AS renewals, COUNT(*) OVER() AS total
         FROM (SELECT w0.*, row_number() OVER (PARTITION BY w0.type ORDER BY w0.seq_no) AS display_no FROM workspaces w0) w JOIN users u ON u.id = w.created_by {where}
        {order_by(WORKSPACE_SORTS, q.sort, q.order, {'key': 'created', 'order': 'desc'}, 'w.id')}""", params, q.page, q.pageSize)
    return ok([{"id": w["id"], "number": w["display_no"], "name": w["name"], "type": w["type"], "status": w["status"], "timezone": w["timezone"],
                "currency": w["default_currency"], "ownerEmail": w["owner_email"], "members": int(w["members"]), "renewals": int(w["renewals"]),
                "createdAt": w["created_at"]} for w in rows], {**meta, "counts": counts})


@protected.patch("/workspaces/{id}/status")
def set_workspace_status(id: UuidPath, request: Request, body: S.WorkspaceStatusBody, op: OperatorCtx = Depends(require_operator)):
    def run(db):
        rows = db.query("UPDATE workspaces SET status = $2 WHERE id = $1 AND status <> 'archived' RETURNING id", [id, body.status]).rows
        if not rows:
            raise not_found("Workspace not found")
        if body.status == "suspended":
            db.query("UPDATE notifications SET status = 'cancelled' WHERE workspace_id = $1 AND status = 'pending' AND kind = 'reminder'", [id])
        audit(db, workspace_id=id, actor_operator_id=op.operator.id, action="workspace.suspended" if body.status == "suspended" else "workspace.reactivated",
              entity_type="workspace", entity_id=id, metadata={"reason": body.reason}, ip=client_ip(request))
    with_tx(run)
    return ok({"updated": True})


@protected.get("/notifications")
def list_notifications(q: S.PlatformNotificationsQ = Depends(query_params(S.PlatformNotificationsQ))):
    params: list = []
    where = ["channel <> 'in_app'"]
    if q.status:
        params.append(q.status)
        where.append(f"status = ${len(params)}")
    if q.channel:
        params.append(q.channel)
        where.append(f"channel = ${len(params)}")
    # delivery diagnostics only: no titles, bodies or renewal identifiers
    rows, meta = page_rows(
        f"""SELECT id, display_no, workspace_id, channel, kind, status, attempts, last_error, scheduled_for, sent_at, created_at, COUNT(*) OVER() AS total
         FROM (SELECT n.*, row_number() OVER (ORDER BY n.created_at, n.id) AS display_no FROM notifications n WHERE n.channel <> 'in_app') x WHERE {' AND '.join(where)} {order_by(NOTIFICATION_SORTS, q.sort, q.order, {'key': 'id', 'order': 'desc'}, 'id')}""",
        params, q.page, q.pageSize)
    return ok([{"id": n["id"], "number": n["display_no"], "workspaceId": n["workspace_id"], "channel": n["channel"], "kind": n["kind"], "status": n["status"],
                "attempts": n["attempts"], "lastError": n["last_error"], "scheduledFor": n["scheduled_for"], "sentAt": n["sent_at"]} for n in rows], meta)


@protected.get("/audit")
def platform_audit(q: S.PlatformAuditQ = Depends(query_params(S.PlatformAuditQ))):
    params: list = []
    where = "WHERE true"
    if q.action:
        params.append(f"{q.action}%")
        where += " AND a.action LIKE $1"
    rows, meta = page_rows(
        f"""SELECT a.id, a.display_no, a.action, a.workspace_id, a.entity_type, a.entity_id, a.created_at, COALESCE(o.email, u.email) AS actor, (o.id IS NOT NULL) AS by_operator, COUNT(*) OVER() AS total
         FROM (SELECT l.*, row_number() OVER (ORDER BY l.id) AS display_no FROM audit_logs l WHERE (l.action LIKE 'platform.%' OR l.action LIKE 'workspace.%' OR l.action LIKE 'user.%' OR l.action LIKE 'auth.%')) a LEFT JOIN users u ON u.id = a.actor_user_id LEFT JOIN operators o ON o.id = a.actor_operator_id {where}
        {order_by(AUDIT_SORTS, q.sort, q.order, {'key': 'id', 'order': 'desc'})}""", params, q.page, q.pageSize)
    return ok([{"id": r["id"], "number": r["display_no"], "action": r["action"], "workspaceId": r["workspace_id"], "entityType": r["entity_type"],
                "entityId": r["entity_id"], "actor": r["actor"], "byOperator": r["by_operator"], "createdAt": r["created_at"]} for r in rows], meta)


# ---- legal pages (Privacy Policy, Terms): content shown on the public site
@protected.get("/legal")
def list_legal():
    rows = query("SELECT l.slug, l.title, l.body, l.updated_at, o.email AS updated_by FROM legal_pages l LEFT JOIN operators o ON o.id = l.updated_by ORDER BY l.slug").rows
    return ok([{**legal_dto(r), "updatedBy": r["updated_by"]} for r in rows])


@protected.put("/legal/{slug}")
def put_legal(slug: Literal["privacy", "terms"], request: Request, body: S.LegalBody, op: OperatorCtx = Depends(require_operator)):
    rows = query("UPDATE legal_pages SET title = $2, body = $3, updated_by = $4, updated_at = now() WHERE slug = $1 RETURNING slug, title, body, updated_at",
                 [slug, body.title, body.body, op.operator.id]).rows
    if not rows:
        raise not_found("Page not found")
    audit(None, actor_operator_id=op.operator.id, action="platform.legal_updated", entity_type="legal_page", entity_id=slug, ip=client_ip(request))
    return ok(legal_dto(rows[0]))


# ---- system configuration: default categories and default reminder offsets
@protected.get("/config")
def get_config():
    c = query("SELECT id, row_number() OVER (ORDER BY seq_no) AS display_no, name, color, is_active FROM categories WHERE workspace_id IS NULL ORDER BY seq_no")
    d = query("SELECT days_before FROM reminder_rules WHERE workspace_id IS NULL AND is_active ORDER BY days_before DESC")
    return ok({"categories": [{"id": x["id"], "number": x["display_no"], "name": x["name"], "color": x["color"], "isActive": x["is_active"]} for x in c.rows],
               "reminderDays": [x["days_before"] for x in d.rows]})


@protected.post("/config/categories")
def create_default_category(request: Request, body: S.NameBody, op: OperatorCtx = Depends(require_operator)):
    rows = query("INSERT INTO categories(name) VALUES ($1) RETURNING id, name", [body.name]).rows
    audit(None, actor_operator_id=op.operator.id, action="platform.category_created", entity_type="category", entity_id=rows[0]["id"], ip=client_ip(request))
    return created(rows[0])


@protected.patch("/config/categories/{id}")
def update_default_category(id: UuidPath, request: Request, body: S.ActiveBody, op: OperatorCtx = Depends(require_operator)):
    if not query("UPDATE categories SET is_active = $2 WHERE id = $1 AND workspace_id IS NULL", [id, body.isActive]).rowcount:
        raise not_found("Category not found")
    audit(None, actor_operator_id=op.operator.id, action="platform.category_updated", entity_type="category", entity_id=id, ip=client_ip(request))
    return ok({"updated": True})


@protected.put("/config/reminder-days")
def put_reminder_days(request: Request, body: S.ReminderDaysBody, op: OperatorCtx = Depends(require_operator)):
    days = list(dict.fromkeys(body.days))

    def run(db):
        db.query("DELETE FROM reminder_rules WHERE workspace_id IS NULL")
        for d in days:
            db.query("INSERT INTO reminder_rules(days_before) VALUES ($1)", [d])
        audit(db, actor_operator_id=op.operator.id, action="platform.reminder_defaults_updated", metadata={"days": days}, ip=client_ip(request))
    with_tx(run)
    return ok({"days": days})


# ---- welcome email + "how to begin" steps
@protected.get("/onboarding")
def get_onboarding():
    from app.services.onboarding import DEFAULTS, PLACEHOLDERS, get_content
    rows = query("SELECT updated_at FROM system_settings WHERE key = 'onboarding'").rows
    return ok({"content": get_content(), "defaults": DEFAULTS, "placeholders": PLACEHOLDERS, "customised": bool(rows),
               "updatedAt": rows[0]["updated_at"] if rows else None})


@protected.put("/onboarding")
def put_onboarding(request: Request, body: S.OnboardingBody, op: OperatorCtx = Depends(require_operator)):
    value = body.model_dump()

    def run(db):
        db.query("INSERT INTO system_settings(key, value) VALUES ('onboarding', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()", [value])
        audit(db, actor_operator_id=op.operator.id, action="platform.onboarding_updated", entity_type="system_settings", entity_id="onboarding", ip=client_ip(request))
    with_tx(run)
    from app.services.onboarding import get_content
    return ok({"content": get_content(), "customised": True})


@protected.delete("/onboarding")
def reset_onboarding(request: Request, op: OperatorCtx = Depends(require_operator)):
    """Back to the built-in wording."""
    def run(db):
        db.query("DELETE FROM system_settings WHERE key = 'onboarding'")
        audit(db, actor_operator_id=op.operator.id, action="platform.onboarding_reset", entity_type="system_settings", entity_id="onboarding", ip=client_ip(request))
    with_tx(run)
    from app.services.onboarding import get_content
    return ok({"content": get_content(), "customised": False})


# ---- renewal-due emails (own renewals, client reminders, internal reminders)
def _replan_everything() -> None:
    """Reminders already queued carry the old wording: re-plan every open client term so pending ones pick up the new text."""
    from app.services.client_schedule import cancel_pending_for_term, schedule_for_term
    for t in query("SELECT id FROM service_renewals WHERE status = 'current'").rows:
        try:
            with_tx(lambda db, t=t: (cancel_pending_for_term(db, t["id"]), schedule_for_term(db, t["id"])))
        except Exception:  # noqa: BLE001
            pass


@protected.get("/reminder-emails")
def get_reminder_emails():
    from app.services.email_content import DEFAULTS, PLACEHOLDERS, get_content
    rows = query("SELECT updated_at FROM system_settings WHERE key = 'reminder_emails'").rows
    return ok({"content": get_content(), "defaults": DEFAULTS, "placeholders": PLACEHOLDERS, "customised": bool(rows),
               "updatedAt": rows[0]["updated_at"] if rows else None})


@protected.put("/reminder-emails")
def put_reminder_emails(request: Request, background: BackgroundTasks, body: S.ReminderEmailsBody, op: OperatorCtx = Depends(require_operator)):
    value = body.model_dump()

    def run(db):
        db.query("INSERT INTO system_settings(key, value) VALUES ('reminder_emails', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()", [value])
        audit(db, actor_operator_id=op.operator.id, action="platform.reminder_emails_updated", entity_type="system_settings", entity_id="reminder_emails", ip=client_ip(request))
    with_tx(run)
    background.add_task(_replan_everything)
    from app.services.email_content import get_content
    return ok({"content": get_content(), "customised": True})


@protected.delete("/reminder-emails")
def reset_reminder_emails(request: Request, background: BackgroundTasks, op: OperatorCtx = Depends(require_operator)):
    def run(db):
        db.query("DELETE FROM system_settings WHERE key = 'reminder_emails'")
        audit(db, actor_operator_id=op.operator.id, action="platform.reminder_emails_reset", entity_type="system_settings", entity_id="reminder_emails", ip=client_ip(request))
    with_tx(run)
    background.add_task(_replan_everything)
    from app.services.email_content import get_content
    return ok({"content": get_content(), "customised": False})


@protected.post("/reminder-emails/preview")
def preview_reminder_email(body: S.ReminderEmailPreview):
    """The draft filled with sample data, so an admin sees what a customer would receive."""
    from app.services.email_content import preview
    return ok(preview(body.kind, {"subject": body.subject, "body": body.body, "button": body.button or ""}))


router.include_router(protected)
