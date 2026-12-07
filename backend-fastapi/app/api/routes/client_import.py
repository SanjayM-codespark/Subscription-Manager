"""Client import and export (company workspaces). The file is sent as the raw request body."""
from __future__ import annotations

import json
from typing import Literal, Optional

from fastapi import APIRouter, Depends, Request, Response
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool

from app.core.errors import AppError, bad_request
from app.middleware.auth import AuthCtx, require_auth
from app.middleware.workspace import WorkspaceCtx
from app.services import client_import_service as svc
from app.services import report_export
from app.services import subscription_import_service as subscription_import
from app.services.audit import audit
from app.services.clients_common import client_access
from app.utils.http import ok
from app.utils.validation import UuidPath, query_params

router = APIRouter(prefix="/workspaces/{workspaceId}/client-import", tags=["clients"], dependencies=[Depends(require_auth)])

WRITE = client_access("clients.import")
MAX_BYTES = 5 * 1024 * 1024
XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"


class ImportQ(BaseModel):
    fileName: str = Field(min_length=1, max_length=250)
    mapping: Optional[str] = Field(None, max_length=2000)   # JSON {field: column index}
    commit: bool = False
    includeDuplicates: bool = False


class ExportQ(BaseModel):
    status: Optional[Literal["active", "inactive"]] = None


async def _upload(request: Request) -> bytes:
    data = bytearray()
    async for chunk in request.stream():
        data.extend(chunk)
        if len(data) > MAX_BYTES:
            raise AppError(413, "PAYLOAD_TOO_LARGE", "The file must be 5 MB or smaller")
    return bytes(data)


def _xlsx(sheet: dict, name: str) -> Response:
    return Response(content=report_export.to_xlsx(sheet, ""), media_type=XLSX,
                    headers={"Cache-Control": "private, no-store", "Content-Disposition": f'attachment; filename="{name}.xlsx"'})


@router.post("")
async def import_clients(workspaceId: UuidPath, request: Request, q: ImportQ = Depends(query_params(ImportQ)),
                         auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(WRITE)):
    data = await _upload(request)
    mapping = None
    if q.mapping:
        try:
            mapping = json.loads(q.mapping)
        except ValueError:
            mapping = []
        if not isinstance(mapping, dict):
            raise bad_request("The column matching does not fit this file")
    return ok(await run_in_threadpool(
        lambda: svc.run(ws, auth.user, q.fileName, data, mapping, commit=q.commit, include_duplicates=q.includeDuplicates)))


@router.get("/template")
def template(workspaceId: UuidPath, ws: WorkspaceCtx = Depends(WRITE)):
    return _xlsx(svc.template(), "client-import-template")


@router.get("/export")
def export(workspaceId: UuidPath, q: ExportQ = Depends(query_params(ExportQ)), auth: AuthCtx = Depends(require_auth),
           ws: WorkspaceCtx = Depends(WRITE)):
    sheet = svc.export(ws, q.status)
    audit(None, workspace_id=ws.id, actor_id=auth.user.id, action="clients.exported", entity_type="workspace", entity_id=ws.id,
          metadata={"rows": len(sheet["rows"])})
    return _xlsx(sheet, "clients")


class SubscriptionImportQ(BaseModel):
    fileName: str = Field(min_length=1, max_length=250)
    commit: bool = False


@router.post("/subscriptions")
async def import_subscriptions(workspaceId: UuidPath, request: Request, q: SubscriptionImportQ = Depends(query_params(SubscriptionImportQ)),
                               auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(WRITE)):
    data = await _upload(request)
    return ok(await run_in_threadpool(lambda: subscription_import.run(ws, auth.user, q.fileName, data, commit=q.commit)))


@router.get("/subscriptions/template")
def subscription_template(workspaceId: UuidPath, ws: WorkspaceCtx = Depends(WRITE)):
    return _xlsx(subscription_import.template(ws), "subscription-import-template")
