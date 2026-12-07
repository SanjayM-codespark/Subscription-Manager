"""Settings of the daily digest, and a copy to oneself on request."""
from __future__ import annotations

from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field

from app.middleware.auth import AuthCtx, require_auth
from app.middleware.workspace import WorkspaceCtx
from app.services import digest_service as svc
from app.services.clients_common import client_access
from app.utils.http import ok
from app.utils.validation import UuidPath

router = APIRouter(prefix="/workspaces/{workspaceId}/daily-digest", tags=["daily digest"], dependencies=[Depends(require_auth)])


class DigestBody(BaseModel):
    enabled: bool
    sendTime: str = Field("08:30", pattern=r"^([01][0-9]|2[0-3]):[0-5][0-9]$")


@router.get("")
def get_settings(workspaceId: UuidPath, ws: WorkspaceCtx = Depends(client_access("reminder_rules.read"))):
    return ok(svc.get_settings(ws))


@router.put("")
def save_settings(workspaceId: UuidPath, body: DigestBody, auth: AuthCtx = Depends(require_auth),
                  ws: WorkspaceCtx = Depends(client_access("reminder_rules.manage"))):
    return ok(svc.save_settings(ws, auth.user, body.enabled, body.sendTime))


@router.post("/send-to-me")
def send_to_me(workspaceId: UuidPath, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(client_access("reminder_rules.manage"))):
    return ok(svc.send_to_me(ws, auth.user))
