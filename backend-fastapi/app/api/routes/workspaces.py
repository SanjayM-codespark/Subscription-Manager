from typing import Optional

from fastapi import APIRouter, Depends, Request

from app.middleware.auth import AuthCtx, require_auth
from app.middleware.rate_limit import client_ip
from app.middleware.workspace import WorkspaceCtx, workspace_access
from app.schemas.workspaces import (CreateWorkspaceBody, InviteBody, RoleBody, TokenBody, TransferBody,
                                    UpdateWorkspaceBody)
from app.services import workspace_service as svc
from app.utils.http import created, ok
from app.utils.pagination import OptionalPageQ
from app.utils.validation import UuidPath, query_params

router = APIRouter(prefix="/workspaces", tags=["workspaces"], dependencies=[Depends(require_auth)])


@router.get("")
def list_workspaces(auth: AuthCtx = Depends(require_auth)):
    return ok(svc.list_mine(auth.user.id))


@router.post("")
def create_workspace(request: Request, body: CreateWorkspaceBody, auth: AuthCtx = Depends(require_auth)):
    data = svc.create_company(auth.user, name=body.name, timezone=body.timezone, currency=body.currency,
                              profile=body.profile.model_dump(exclude_unset=True) if body.profile else None, ip=client_ip(request))
    return created(data)


# invitation acceptance is user-scoped, not workspace-scoped (must be registered before /{workspaceId})
@router.get("/invitations/mine")
def my_invitations(auth: AuthCtx = Depends(require_auth)):
    return ok(svc.pending_invitations(auth.user))


@router.post("/invitations/{invitationId}/accept")
def accept_my_invitation(invitationId: UuidPath, request: Request, auth: AuthCtx = Depends(require_auth)):
    return ok(svc.accept_pending_invitation(auth.user, invitationId, client_ip(request)))


@router.post("/invitations/accept")
def accept_invitation(request: Request, body: TokenBody, auth: AuthCtx = Depends(require_auth)):
    return ok(svc.accept_invitation(auth.user, body.token, client_ip(request)))


@router.get("/{workspaceId}")
def get_workspace(workspaceId: UuidPath, ws: WorkspaceCtx = Depends(workspace_access("members.read", allow_suspended=True))):
    return ok(svc.get(ws.id, ws.role))


# What this workspace's subscription allows and how much of it is used (drives the plan banner and disabled buttons).
@router.get("/{workspaceId}/entitlements")
def entitlements(workspaceId: UuidPath, auth: AuthCtx = Depends(require_auth),
                 ws: WorkspaceCtx = Depends(workspace_access("members.read", allow_suspended=True))):
    return ok(svc.entitlement_summary(ws, auth.user.id))


@router.patch("/{workspaceId}")
def update_workspace(workspaceId: UuidPath, request: Request, body: UpdateWorkspaceBody,
                     auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(workspace_access("workspace.update"))):
    patch = body.model_dump(exclude_unset=True)
    return ok(svc.update(ws.id, {"id": auth.user.id, "role": ws.role}, patch, client_ip(request)))


@router.delete("/{workspaceId}")
def delete_workspace(workspaceId: UuidPath, request: Request, auth: AuthCtx = Depends(require_auth),
                     ws: WorkspaceCtx = Depends(workspace_access("workspace.delete", allow_restricted=True))):
    svc.archive(ws, auth.user.id, client_ip(request))
    return ok({"archived": True})


@router.post("/{workspaceId}/transfer-ownership")
def transfer_ownership(workspaceId: UuidPath, request: Request, body: TransferBody, auth: AuthCtx = Depends(require_auth),
                       ws: WorkspaceCtx = Depends(workspace_access("workspace.transfer", allow_restricted=True))):
    svc.transfer_ownership(ws, auth.user.id, body.userId, client_ip(request))
    return ok({"transferred": True})


# ---- members
@router.get("/{workspaceId}/members")
def list_members(workspaceId: UuidPath, q: OptionalPageQ = Depends(query_params(OptionalPageQ)),
                 ws: WorkspaceCtx = Depends(workspace_access("members.read"))):
    items, meta = svc.list_members(ws.id, q.page, q.pageSize, q.q)
    return ok(items, meta)


@router.patch("/{workspaceId}/members/{userId}")
def change_role(workspaceId: UuidPath, userId: UuidPath, request: Request, body: RoleBody,
                auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(workspace_access("members.manage"))):
    svc.change_role(ws, {"id": auth.user.id, "role": ws.role}, userId, body.role, client_ip(request))
    return ok({"updated": True})


@router.delete("/{workspaceId}/members/{userId}")
def remove_member(workspaceId: UuidPath, userId: UuidPath, request: Request, reassignTo: Optional[UuidPath] = None, auth: AuthCtx = Depends(require_auth),
                  ws: WorkspaceCtx = Depends(workspace_access("members.manage", allow_restricted=True))):
    svc.remove_member(ws, {"id": auth.user.id, "role": ws.role}, userId, client_ip(request), reassignTo)
    return ok({"removed": True})


# any member may leave (non-owners)
@router.post("/{workspaceId}/leave")
def leave(workspaceId: UuidPath, request: Request, auth: AuthCtx = Depends(require_auth),
          ws: WorkspaceCtx = Depends(workspace_access("members.read", allow_restricted=True))):
    svc.remove_member(ws, {"id": auth.user.id, "role": ws.role}, auth.user.id, client_ip(request))
    return ok({"left": True})


# ---- invitations
@router.get("/{workspaceId}/invitations")
def list_invitations(workspaceId: UuidPath, q: OptionalPageQ = Depends(query_params(OptionalPageQ)),
                     ws: WorkspaceCtx = Depends(workspace_access("invitations.manage"))):
    items, meta = svc.list_invitations(ws.id, q.page, q.pageSize, q.q)
    return ok(items, meta)


@router.post("/{workspaceId}/invitations")
def create_invitation(workspaceId: UuidPath, request: Request, body: InviteBody, auth: AuthCtx = Depends(require_auth),
                      ws: WorkspaceCtx = Depends(workspace_access("invitations.manage"))):
    return created(svc.create_invitation(ws, {"id": auth.user.id, "role": ws.role}, body.email, body.role, client_ip(request)))


@router.delete("/{workspaceId}/invitations/{invitationId}")
def revoke_invitation(workspaceId: UuidPath, invitationId: UuidPath, request: Request, auth: AuthCtx = Depends(require_auth),
                      ws: WorkspaceCtx = Depends(workspace_access("invitations.manage", allow_restricted=True))):
    svc.revoke_invitation(ws, auth.user.id, invitationId, client_ip(request))
    return ok({"revoked": True})
