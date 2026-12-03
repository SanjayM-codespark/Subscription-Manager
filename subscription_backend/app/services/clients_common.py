"""Shared helpers for client management (modules/clients/common.js)."""
from __future__ import annotations

from fastapi import Depends, Request

from app.core.errors import bad_request, forbidden
from app.middleware.workspace import WorkspaceCtx, workspace_access


def client_access(permission: str, **opts):
    """Client management belongs to company workspaces only; personal workspaces are refused even for the owner."""
    base = workspace_access(permission, **opts)

    def dep(request: Request, ws: WorkspaceCtx = Depends(base)) -> WorkspaceCtx:
        if ws.type != "company":
            raise forbidden("Client management is available in company workspaces only")
        return ws

    return dep


def log_activity(db, *, workspace_id, action, client_id=None, service_id=None, term_id=None, actor_id=None, details=None) -> None:
    """One audit trail for everything staff do to a client, service, renewal or payment."""
    db.query(
        """INSERT INTO renewal_activity_logs(workspace_id, client_id, service_id, service_renewal_id, actor_user_id, action, details)
     VALUES ($1,$2,$3,$4,$5,$6,$7)""",
        [workspace_id, client_id, service_id, term_id, actor_id, action, details or {}])


def client_code(n) -> str:
    return f"CLT-{int(n):04d}"


def service_code(n) -> str:
    return f"SVC-{int(n):04d}"


def cents(v) -> int:
    """'12.50' -> 1250. Amounts are validated to at most 2 decimals, so this is exact."""
    a, _, b = str(v).partition(".")
    return int(a) * 100 + int((b + "00")[:2])


def assert_in_workspace(db, table: str, id_, workspace_id, label: str) -> None:
    """A tenant check for ids taken from the request body: the row must live in this workspace."""
    if not id_:
        return
    if not db.query(f"SELECT 1 FROM {table} WHERE id = $1 AND workspace_id = $2", [id_, workspace_id]).rowcount:
        raise bad_request(f"Unknown {label}")
