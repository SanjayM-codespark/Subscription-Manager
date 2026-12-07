"""Workspaces, members, invitations (modules/workspaces/service.js)."""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Optional

from app.core.errors import bad_request, conflict, forbidden, not_found
from app.core.security import random_token, sha256
from app.database.session import pool, query, with_tx
from app.notifications import email_templates as tpl
from app.notifications.mailer import send_mail
from app.services.audit import audit
from app.services.own_records import assert_member
from app.services.trial_service import remaining_days as trial_remaining
from app.services.entitlements import (assert_feature, assert_within_limit, usage, user_entitlements,
                                       workspace_entitlements)
from app.utils.pagination import like_pattern, page_rows
from app.utils.permissions import rank

INVITE_TTL_DAYS = 7


def ws_dto(r) -> dict:
    return {
        "id": r["id"], "name": r["name"], "type": r["type"], "timezone": r["timezone"],
        "defaultCurrency": r["default_currency"], "status": r["status"], "profile": r["profile"], "role": r["role"],
        "createdAt": r["created_at"], "updatedAt": r["updated_at"],
    }


def entitlement_summary(workspace, user_id) -> dict:
    """Plan, access mode, limits and current usage for one workspace (as the owner's subscription defines them)."""
    ent = workspace.entitlements
    used = {
        "maxActiveRenewals": usage.active_renewals(pool, workspace.id),
        "maxCustomCategories": usage.custom_categories(pool, workspace.id),
    }
    if workspace.type == "company":
        used["maxMembers"] = usage.active_members(pool, workspace.id)
    used["maxCompanies"] = usage.owned_companies(pool, ent["payerUserId"])
    return {
        "plan": ent["plan"], "mode": ent["access"]["mode"], "status": ent["access"]["status"],
        "periodEnd": ent["access"]["periodEnd"], "graceEndsAt": ent["access"]["graceEndsAt"],
        "writable": ent["writable"], "limits": ent["limits"], "features": ent["features"], "usage": used,
        "youArePayer": ent["payerUserId"] == user_id,
        # set while the owner is on a free trial, so the app can say "trial" instead of "subscription"
        "trial": ({"endsAt": ent["subscription"]["trial_ends_at"], "remainingDays": trial_remaining(ent["subscription"]["trial_ends_at"])}
                  if ent["subscription"] and ent["subscription"]["billing_model"] == "trial" and ent["subscription"]["trial_ends_at"] else None),
    }


def list_mine(user_id) -> list:
    rows = query(
        """SELECT w.*, m.role FROM workspaces w JOIN workspace_members m ON m.workspace_id = w.id
      WHERE m.user_id = $1 AND m.status = 'active' AND w.status <> 'archived'
      ORDER BY (w.type = 'personal') DESC, w.name""",
        [user_id],
    ).rows
    return [ws_dto(r) for r in rows]


def create_company(user, *, name, timezone, currency, profile, ip) -> dict:
    if not user.emailVerified:
        raise forbidden("Verify your email before creating a company workspace")

    def run(db):
        # one company at a time per user, so two parallel requests cannot both slip under the limit
        db.query("SELECT 1 FROM users WHERE id = $1 FOR UPDATE", [user.id])
        ent = user_entitlements(db, user.id)
        assert_feature(ent, "companyWorkspaces")
        assert_within_limit(ent, "maxCompanies", usage.owned_companies(db, user.id))
        ws = db.query(
            """INSERT INTO workspaces(name, type, timezone, default_currency, profile, created_by)
       VALUES ($1,'company',$2,$3,$4,$5) RETURNING *""",
            [name, timezone, currency, profile or {}, user.id],
        ).rows[0]
        db.query("INSERT INTO workspace_members(workspace_id, user_id, role) VALUES ($1,$2,'owner')", [ws["id"], user.id])
        audit(db, workspace_id=ws["id"], actor_id=user.id, action="workspace.created", entity_type="workspace", entity_id=ws["id"], ip=ip)
        return ws_dto({**ws, "role": "owner"})

    return with_tx(run)


def get(workspace_id, role) -> dict:
    rows = query("SELECT * FROM workspaces WHERE id = $1", [workspace_id]).rows
    return ws_dto({**rows[0], "role": role})


def update(workspace_id, actor, patch: dict, ip) -> dict:
    rows = query(
        """UPDATE workspaces SET name = COALESCE($2, name), timezone = COALESCE($3, timezone),
            default_currency = COALESCE($4, default_currency), profile = COALESCE($5, profile)
      WHERE id = $1 RETURNING *""",
        [workspace_id, patch.get("name"), patch.get("timezone"), patch.get("currency"), patch.get("profile")],
    ).rows
    audit(None, workspace_id=workspace_id, actor_id=actor["id"], action="workspace.updated", entity_type="workspace",
          entity_id=workspace_id, metadata=patch, ip=ip)
    return ws_dto({**rows[0], "role": actor["role"]})


def archive(workspace, actor_id, ip) -> None:
    """Archives (soft-deletes) a company workspace; data is retained per the retention policy."""
    if workspace.type != "company":
        raise bad_request("A personal workspace cannot be deleted; deactivate your account instead")

    def run(db):
        db.query("UPDATE workspaces SET status = 'archived' WHERE id = $1", [workspace.id])
        db.query("UPDATE notifications SET status = 'cancelled' WHERE workspace_id = $1 AND status = 'pending'", [workspace.id])
        audit(db, workspace_id=workspace.id, actor_id=actor_id, action="workspace.archived", entity_type="workspace", entity_id=workspace.id, ip=ip)
    with_tx(run)


def transfer_ownership(workspace, actor_id, new_owner_id, ip) -> None:
    if workspace.type != "company":
        raise bad_request("Personal workspaces cannot change owner")
    if new_owner_id == actor_id:
        raise bad_request("You already own this workspace")

    def run(db):
        target = db.query(
            "SELECT id FROM workspace_members WHERE workspace_id = $1 AND user_id = $2 AND status = 'active' FOR UPDATE",
            [workspace.id, new_owner_id],
        ).rows
        if not target:
            raise bad_request("The new owner must be an active member of this workspace")
        # demote first: only one active owner may exist at any moment
        db.query("UPDATE workspace_members SET role = 'admin' WHERE workspace_id = $1 AND user_id = $2", [workspace.id, actor_id])
        db.query("UPDATE workspace_members SET role = 'owner' WHERE workspace_id = $1 AND user_id = $2", [workspace.id, new_owner_id])
        audit(db, workspace_id=workspace.id, actor_id=actor_id, action="workspace.ownership_transferred", entity_type="workspace",
              entity_id=workspace.id, metadata={"to": new_owner_id}, ip=ip)
    with_tx(run)


# ------------------------------------------------------------------ members
def _member_dto(r) -> dict:
    return {"number": r["seq_no"], "userId": r["user_id"], "email": r["email"], "fullName": r["full_name"],
            "role": r["role"], "joinedAt": r["created_at"]}


def list_members(workspace_id, page: Optional[int], page_size: int, q: Optional[str]):
    """Without `page` returns every member (dropdowns); with it, one page plus meta."""
    params = [workspace_id]
    search = ""
    if q:
        params.append(like_pattern(q))
        search = " AND (u.email ILIKE $2 OR u.full_name ILIKE $2)"
    base = f"FROM workspace_members m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = $1 AND m.status = 'active'{search}"
    cols = "m.seq_no, u.id AS user_id, u.email, u.full_name, m.role, m.created_at"
    if not page:
        return [_member_dto(r) for r in query(f"SELECT {cols} {base} ORDER BY m.created_at", params).rows], None
    rows, meta = page_rows(f"SELECT {cols}, COUNT(*) OVER() AS total {base} ORDER BY m.created_at, u.id", params, page, page_size)
    return [_member_dto(r) for r in rows], meta


def _assert_personal_isolated(workspace) -> None:
    if workspace.type == "personal":
        raise bad_request("Personal workspaces have a single member")


def change_role(workspace, actor, target_user_id, new_role, ip) -> None:
    _assert_personal_isolated(workspace)

    def run(db):
        rows = db.query(
            "SELECT role FROM workspace_members WHERE workspace_id = $1 AND user_id = $2 AND status = 'active' FOR UPDATE",
            [workspace.id, target_user_id],
        ).rows
        if not rows:
            raise not_found("Member not found")
        t = rows[0]
        if t["role"] == "owner":
            raise forbidden("The owner role can only change via ownership transfer")
        if rank(actor["role"]) <= rank(t["role"]) or rank(actor["role"]) <= rank(new_role):
            raise forbidden("You cannot assign or modify a role at or above your own")
        db.query("UPDATE workspace_members SET role = $3 WHERE workspace_id = $1 AND user_id = $2", [workspace.id, target_user_id, new_role])
        audit(db, workspace_id=workspace.id, actor_id=actor["id"], action="member.role_changed", entity_type="user",
              entity_id=target_user_id, metadata={"from": t["role"], "to": new_role}, ip=ip)
    with_tx(run)


def remove_member(workspace, actor, target_user_id, ip, reassign_to=None) -> None:
    _assert_personal_isolated(workspace)

    def run(db):
        rows = db.query(
            "SELECT role FROM workspace_members WHERE workspace_id = $1 AND user_id = $2 AND status = 'active' FOR UPDATE",
            [workspace.id, target_user_id],
        ).rows
        if not rows:
            raise not_found("Member not found")
        t = rows[0]
        if t["role"] == "owner":
            raise forbidden("The owner cannot be removed; transfer ownership first")
        self_ = target_user_id == actor["id"]
        if not self_ and rank(actor["role"]) <= rank(t["role"]):
            raise forbidden("You cannot remove a member at or above your own role")
        if not self_ and actor["role"] not in ("owner", "admin"):
            raise forbidden()
        db.query("UPDATE workspace_members SET status = 'removed' WHERE workspace_id = $1 AND user_id = $2", [workspace.id, target_user_id])
        db.query("UPDATE renewals SET assigned_user_id = NULL WHERE workspace_id = $1 AND assigned_user_id = $2", [workspace.id, target_user_id])
        db.query("UPDATE renewals SET owner_user_id = NULL WHERE workspace_id = $1 AND owner_user_id = $2", [workspace.id, target_user_id])
        if reassign_to == target_user_id:
            raise bad_request("Validation failed", {"reassignTo": "Choose someone else"})
        assert_member(db, workspace.id, reassign_to, "reassignTo")
        db.query("UPDATE service_tasks SET assigned_user_id = $3 WHERE workspace_id = $1 AND assigned_user_id = $2 "
                 "AND status IN ('scheduled','confirmed','in_progress','rescheduled')", [workspace.id, target_user_id, reassign_to])
        for table in ("clients", "client_subscriptions"):
            db.query(f"UPDATE {table} SET assigned_user_id = $3 WHERE workspace_id = $1 AND assigned_user_id = $2",
                     [workspace.id, target_user_id, reassign_to])
        db.query("UPDATE notifications SET status = 'cancelled' WHERE workspace_id = $1 AND user_id = $2 AND status = 'pending'", [workspace.id, target_user_id])
        audit(db, workspace_id=workspace.id, actor_id=actor["id"], action="member.left" if self_ else "member.removed",
              entity_type="user", entity_id=target_user_id, ip=ip)
    with_tx(run)


# -------------------------------------------------------------- invitations
def create_invitation(workspace, actor, email, role, ip) -> dict:
    _assert_personal_isolated(workspace)
    if rank(actor["role"]) <= rank(role):
        raise forbidden("You cannot invite someone at or above your own role")
    existing = query(
        """SELECT 1 FROM workspace_members m JOIN users u ON u.id = m.user_id
      WHERE m.workspace_id = $1 AND u.email = $2 AND m.status = 'active'""",
        [workspace.id, email],
    )
    if existing.rowcount:
        raise conflict("This person is already a member")
    token = random_token()

    def run(db):
        # replace any previous pending invitation to the same address
        db.query(
            """UPDATE workspace_invitations SET revoked_at = now()
        WHERE workspace_id = $1 AND email = $2 AND accepted_at IS NULL AND revoked_at IS NULL""",
            [workspace.id, email],
        )
        db.query("SELECT 1 FROM workspaces WHERE id = $1 FOR UPDATE", [workspace.id])
        assert_within_limit(workspace_entitlements(db, workspace.id), "maxMembers", usage.members(db, workspace.id))
        row = db.query(
            """INSERT INTO workspace_invitations(workspace_id, email, role, token_hash, invited_by, expires_at)
       VALUES ($1,$2,$3,$4,$5, now() + make_interval(days => $6)) RETURNING id, email, role, expires_at""",
            [workspace.id, email, role, sha256(token), actor["id"], INVITE_TTL_DAYS],
        ).rows[0]
        audit(db, workspace_id=workspace.id, actor_id=actor["id"], action="invitation.created", entity_type="invitation",
              entity_id=row["id"], metadata={"email": email, "role": role}, ip=ip)
        return row

    inv = with_tx(run)
    inviter = query("SELECT full_name FROM users WHERE id = $1", [actor["id"]]).rows[0]["full_name"]
    try:
        send_mail(to=email, **tpl.invitation(inviter, workspace.name, role, token))
    except Exception:
        pass
    return {"id": inv["id"], "email": inv["email"], "role": inv["role"], "expiresAt": inv["expires_at"]}


def list_invitations(workspace_id, page: Optional[int], page_size: int, q: Optional[str]):
    params = [workspace_id]
    search = ""
    if q:
        params.append(like_pattern(q))
        search = " AND email ILIKE $2"
    base = f"FROM workspace_invitations WHERE workspace_id = $1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now(){search}"

    def dto(r):
        return {"id": r["id"], "number": r["seq_no"], "email": r["email"], "role": r["role"],
                "expiresAt": r["expires_at"], "createdAt": r["created_at"]}

    if not page:
        return [dto(r) for r in query(f"SELECT id, seq_no, email, role, expires_at, created_at {base} ORDER BY created_at DESC", params).rows], None
    rows, meta = page_rows(f"SELECT id, seq_no, email, role, expires_at, created_at, COUNT(*) OVER() AS total {base} ORDER BY created_at DESC, id", params, page, page_size)
    return [dto(r) for r in rows], meta


def revoke_invitation(workspace, actor_id, invitation_id, ip) -> None:
    res = query(
        """UPDATE workspace_invitations SET revoked_at = now()
      WHERE id = $1 AND workspace_id = $2 AND accepted_at IS NULL AND revoked_at IS NULL""",
        [invitation_id, workspace.id],
    )
    if not res.rowcount:
        raise not_found("Invitation not found")
    audit(None, workspace_id=workspace.id, actor_id=actor_id, action="invitation.revoked", entity_type="invitation", entity_id=invitation_id, ip=ip)


def preview_invitation(token: str) -> dict:
    """Public, token-gated summary so a new person can register with the invited address."""
    rows = query(
        """SELECT i.email, i.role, w.name AS workspace_name, u.full_name AS inviter,
            EXISTS (SELECT 1 FROM users x WHERE x.email = lower(i.email)) AS has_account
       FROM workspace_invitations i
       JOIN workspaces w ON w.id = i.workspace_id AND w.status = 'active'
       JOIN users u ON u.id = i.invited_by
      WHERE i.token_hash = $1 AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > now()""",
        [sha256(token)],
    ).rows
    if not rows:
        raise bad_request("This invitation is invalid or has expired")
    r = rows[0]
    return {"email": r["email"], "role": r["role"], "workspaceName": r["workspace_name"], "inviter": r["inviter"], "hasAccount": r["has_account"]}


def pending_invitations(user) -> list[dict]:
    """Invitations waiting for this account's own address, so they can be accepted without the email link."""
    rows = query(
        """SELECT i.id, i.role, i.expires_at, w.name AS workspace_name, u.full_name AS inviter
             FROM workspace_invitations i
             JOIN workspaces w ON w.id = i.workspace_id AND w.status = 'active'
             LEFT JOIN users u ON u.id = i.invited_by
            WHERE lower(i.email) = lower($1) AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > now()
              AND NOT EXISTS (SELECT 1 FROM workspace_members m WHERE m.workspace_id = i.workspace_id AND m.user_id = $2 AND m.status = 'active')
            ORDER BY i.created_at DESC""",
        [user.email, user.id],
    ).rows
    return [{"id": r["id"], "role": r["role"], "workspaceName": r["workspace_name"], "inviter": r["inviter"], "expiresAt": r["expires_at"]} for r in rows]


def accept_invitation(user, token: str, ip) -> dict:
    return _accept(user, "i.token_hash = $1", sha256(token), ip)


def accept_pending_invitation(user, invitation_id: str, ip) -> dict:
    """Accepting from inside the app. The route only lets an account with a verified email get here."""
    return _accept(user, "i.id = $1", invitation_id, ip)


def _accept(user, where: str, value: str, ip) -> dict:
    def run(db):
        rows = db.query(
            f"""SELECT i.*, w.status AS ws_status FROM workspace_invitations i JOIN workspaces w ON w.id = i.workspace_id
        WHERE {where} FOR UPDATE OF i""",
            [value],
        ).rows
        inv = rows[0] if rows else None
        if (not inv or inv["accepted_at"] or inv["revoked_at"] or inv["expires_at"] < datetime.now(timezone.utc)
                or inv["ws_status"] != "active"):
            raise bad_request("This invitation is invalid or has expired")
        if inv["email"].lower() != user.email.lower():
            raise forbidden("This invitation was sent to a different email address")
        db.query("SELECT 1 FROM workspaces WHERE id = $1 FOR UPDATE", [inv["workspace_id"]])
        already = db.query("SELECT 1 FROM workspace_members WHERE workspace_id = $1 AND user_id = $2 AND status = 'active'",
                           [inv["workspace_id"], user.id]).rowcount
        if not already:
            assert_within_limit(workspace_entitlements(db, inv["workspace_id"]), "maxMembers", usage.active_members(db, inv["workspace_id"]))
        db.query(
            """INSERT INTO workspace_members(workspace_id, user_id, role) VALUES ($1,$2,$3)
       ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = EXCLUDED.role, status = 'active'""",
            [inv["workspace_id"], user.id, inv["role"]],
        )
        db.query("UPDATE workspace_invitations SET accepted_at = now() WHERE id = $1", [inv["id"]])
        # the invitation token was delivered only to this mailbox, so accepting it proves the address
        db.query("UPDATE users SET email_verified_at = COALESCE(email_verified_at, now()) WHERE id = $1", [user.id])
        audit(db, workspace_id=inv["workspace_id"], actor_id=user.id, action="invitation.accepted", entity_type="invitation", entity_id=inv["id"], ip=ip)
        return {"workspaceId": inv["workspace_id"], "role": inv["role"]}
    return with_tx(run)
