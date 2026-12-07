"""Workspace membership + permission dependency (middleware/workspace.js)."""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any, Callable

from fastapi import Depends, Request

from app.core.errors import forbidden, not_found
from app.database.session import pool
from app.middleware.auth import SAFE, AuthCtx, require_auth
from app.services.entitlements import assert_writable, workspace_entitlements
from app.services.own_records import assert_own
from app.utils.permissions import ASSIGNEE_PERMISSIONS, can

_UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.I)


def _id(value):
    """A malformed id is left to the route's own validation."""
    return value if value and _UUID.match(value) else None


@dataclass
class WorkspaceCtx:
    id: str
    name: str
    type: str
    timezone: str
    currency: str
    role: str
    assigneeOnly: bool
    entitlements: dict = field(default_factory=dict)
    own_user: str | None = None   # set for Staff: they see only their own records


def workspace_access(permission: str, *, assignee: bool = False, allow_suspended: bool = False,
                     allow_restricted: bool = False) -> Callable[..., WorkspaceCtx]:
    """Resolves {workspaceId}, verifies ACTIVE membership, then checks the permission.

    Non-members get the same 404 as a nonexistent workspace. With assignee=True plain members pass for
    assignee-scoped permissions and `assigneeOnly` is set. Writes are refused with 402 when the subscription
    does not allow changes, unless allow_restricted=True.
    """

    def dep(request: Request, auth: AuthCtx = Depends(require_auth)) -> WorkspaceCtx:
        wid = request.path_params.get("workspaceId", "")
        if not _UUID.match(wid):
            raise not_found("Workspace not found")
        rows = pool.query(
            """SELECT w.id, w.name, w.type, w.timezone, w.default_currency, w.status AS ws_status, m.role
         FROM workspaces w JOIN workspace_members m ON m.workspace_id = w.id
        WHERE w.id = $1 AND m.user_id = $2 AND m.status = 'active'""",
            [wid, auth.user.id],
        ).rows
        ws = rows[0] if rows else None
        if not ws or ws["ws_status"] == "archived":
            raise not_found("Workspace not found")
        if ws["ws_status"] == "suspended" and not allow_suspended:
            raise forbidden("This workspace is suspended")
        allowed = can(ws["role"], permission)
        assignee_only = False
        if not allowed and assignee and permission in ASSIGNEE_PERMISSIONS and ws["role"] == "member":
            allowed = True
            assignee_only = True
        if not allowed:
            raise forbidden()
        ctx = WorkspaceCtx(id=ws["id"], name=ws["name"], type=ws["type"], timezone=ws["timezone"],
                           currency=ws["default_currency"], role=ws["role"], assigneeOnly=assignee_only)
        ctx.entitlements = workspace_entitlements(pool, ws["id"])
        if ws["role"] == "staff":
            ctx.own_user = auth.user.id
            ids = request.path_params
            assert_own(ctx, client_id=_id(ids.get("clientId")), subscription_id=_id(ids.get("subscriptionId")),
                       document_id=_id(ids.get("documentId")), invoice_id=None)
        if request.method not in SAFE and not allow_restricted:
            assert_writable(ctx.entitlements)
        return ctx

    return dep
