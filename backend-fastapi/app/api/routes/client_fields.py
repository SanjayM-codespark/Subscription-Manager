"""The company's own client fields."""
from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field

from app.core.errors import bad_request
from app.database.session import pool
from app.middleware.auth import AuthCtx, require_auth
from app.middleware.workspace import WorkspaceCtx
from app.schemas.catalogue import DetailField
from app.services import client_field_service as svc
from app.services.clients_common import client_access
from app.utils.http import ok
from app.utils.validation import UuidPath

router = APIRouter(prefix="/workspaces/{workspaceId}/client-fields", tags=["clients"], dependencies=[Depends(require_auth)])


class FieldsBody(BaseModel):
    fields: Annotated[list[DetailField], Field(max_length=20)]


@router.get("")
def get(workspaceId: UuidPath, ws: WorkspaceCtx = Depends(client_access("clients.read"))):
    return ok(svc.get_fields(pool, ws.id))


@router.put("")
def save(workspaceId: UuidPath, body: FieldsBody, auth: AuthCtx = Depends(require_auth),
         ws: WorkspaceCtx = Depends(client_access("clients.manage"))):
    labels = [f.label.lower() for f in body.fields]
    if len(set(labels)) != len(labels):
        raise bad_request("Validation failed", {"fields": "Each field needs a different name"})
    if any(f.type == "dropdown" and not f.options for f in body.fields):
        raise bad_request("Validation failed", {"fields": "A drop-down field needs at least one choice"})
    return ok(svc.save_fields(ws, auth.user, [f.model_dump() for f in body.fields]))
