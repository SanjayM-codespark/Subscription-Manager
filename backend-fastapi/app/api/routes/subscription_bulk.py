"""Actions on several subscriptions at once."""
from __future__ import annotations

from typing import Annotated, Literal, Optional

from fastapi import APIRouter, Depends, Response
from pydantic import BaseModel, Field

from app.middleware.auth import AuthCtx, require_auth
from app.middleware.workspace import WorkspaceCtx
from app.services import report_export
from app.services import subscription_bulk_service as svc
from app.services.audit import audit
from app.services.clients_common import client_access
from app.utils.http import ok
from app.utils.validation import Uuid, UuidPath

router = APIRouter(prefix="/workspaces/{workspaceId}/client-subscriptions", tags=["client subscriptions"], dependencies=[Depends(require_auth)])

Ids = Annotated[list[Uuid], Field(min_length=1, max_length=100)]


class BulkBody(BaseModel):
    ids: Ids
    action: Literal["renew", "price", "reassign", "pause_reminders", "resume_reminders"]
    percent: Optional[float] = Field(None, gt=0, le=100)
    assignedUserId: Optional[Uuid] = None
    createInvoice: bool = True
    sendConfirmation: bool = False


class ExportBody(BaseModel):
    ids: Ids


@router.post("/bulk")
def bulk(workspaceId: UuidPath, body: BulkBody, auth: AuthCtx = Depends(require_auth),
         ws: WorkspaceCtx = Depends(client_access("clients.write"))):
    d = body.model_dump()
    d["percent"] = None if body.percent is None else str(body.percent)
    return ok(svc.run(ws, auth.user, d))


@router.post("/bulk/export")
def export(workspaceId: UuidPath, body: ExportBody, auth: AuthCtx = Depends(require_auth),
           ws: WorkspaceCtx = Depends(client_access("clients.read"))):
    sheet = svc.export(ws, body.ids)
    audit(None, workspace_id=ws.id, actor_id=auth.user.id, action="subscriptions.exported", entity_type="workspace", entity_id=ws.id,
          metadata={"rows": len(sheet["rows"])})
    return Response(content=report_export.to_xlsx(sheet, ""), media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                    headers={"Cache-Control": "private, no-store", "Content-Disposition": 'attachment; filename="subscriptions.xlsx"'})
