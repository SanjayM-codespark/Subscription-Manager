"""Which event emails a company sends to its clients."""
from __future__ import annotations

from fastapi import APIRouter, Depends
from pydantic import BaseModel

from app.middleware.auth import AuthCtx, require_auth
from app.middleware.workspace import WorkspaceCtx
from app.services import client_message_service as svc
from app.services.clients_common import client_access
from app.utils.http import ok
from app.utils.validation import UuidPath

router = APIRouter(prefix="/workspaces/{workspaceId}/client-messages", tags=["client messages"], dependencies=[Depends(require_auth)])


class MessagesBody(BaseModel):
    welcome: bool
    activation: bool
    cancellation: bool


@router.get("")
def get_settings(workspaceId: UuidPath, ws: WorkspaceCtx = Depends(client_access("reminder_rules.read"))):
    return ok(svc.get_settings(ws))


@router.put("")
def save_settings(workspaceId: UuidPath, body: MessagesBody, auth: AuthCtx = Depends(require_auth),
                  ws: WorkspaceCtx = Depends(client_access("reminder_rules.manage"))):
    return ok(svc.save_settings(ws, auth.user, body.model_dump()))
