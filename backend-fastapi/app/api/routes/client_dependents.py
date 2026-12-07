"""Dependents under a client. The client id in the path is checked for Staff by the workspace guard."""
from __future__ import annotations

from typing import Optional

from fastapi import APIRouter, Depends
from pydantic import BaseModel

from app.middleware.auth import AuthCtx, require_auth
from app.middleware.workspace import WorkspaceCtx
from app.services import client_dependent_service as svc
from app.services.clients_common import client_access
from app.utils.http import created, ok
from app.utils.validation import UuidPath, trimmed

router = APIRouter(prefix="/workspaces/{workspaceId}/clients/{clientId}/dependents", tags=["clients"], dependencies=[Depends(require_auth)])

READ = client_access("clients.read")
WRITE = client_access("clients.write")


class DependentBody(BaseModel):
    name: trimmed(1, 200)
    kind: Optional[trimmed(0, 50)] = None
    notes: Optional[trimmed(0, 1000)] = None


@router.get("")
def list_dependents(workspaceId: UuidPath, clientId: UuidPath, ws: WorkspaceCtx = Depends(READ)):
    return ok(svc.list_dependents(ws, clientId))


@router.post("")
def create(workspaceId: UuidPath, clientId: UuidPath, body: DependentBody, auth: AuthCtx = Depends(require_auth),
           ws: WorkspaceCtx = Depends(WRITE)):
    return created(svc.save(ws, auth.user, clientId, None, body.model_dump()))


@router.put("/{dependentId}")
def update(workspaceId: UuidPath, clientId: UuidPath, dependentId: UuidPath, body: DependentBody, auth: AuthCtx = Depends(require_auth),
           ws: WorkspaceCtx = Depends(WRITE)):
    return ok(svc.save(ws, auth.user, clientId, dependentId, body.model_dump()))


@router.delete("/{dependentId}")
def delete(workspaceId: UuidPath, clientId: UuidPath, dependentId: UuidPath, auth: AuthCtx = Depends(require_auth),
           ws: WorkspaceCtx = Depends(WRITE)):
    return ok(svc.remove(ws, auth.user, clientId, dependentId))
