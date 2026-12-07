"""Reports of the subscription flow, as JSON, Excel or PDF (company workspaces)."""
from __future__ import annotations

from typing import Literal, Optional

from fastapi import APIRouter, Depends, Response
from pydantic import BaseModel, Field

from app.middleware.auth import AuthCtx, require_auth
from app.middleware.workspace import WorkspaceCtx
from app.services import flow_reports_service as svc
from app.services import report_export
from app.services.audit import audit
from app.services.clients_common import client_access
from app.utils.http import ok
from app.utils.validation import IsoDate, Uuid, UuidPath, query_params

router = APIRouter(prefix="/workspaces/{workspaceId}/subscription-reports", tags=["reports"], dependencies=[Depends(require_auth)])

READ = client_access("insights.read")


class ReportQ(BaseModel):
    format: Literal["json", "xlsx", "pdf"] = "json"
    from_: Optional[IsoDate] = Field(None, alias="from")
    to: Optional[IsoDate] = None
    days: Optional[Literal["7", "30", "60", "90"]] = None
    clientId: Optional[Uuid] = None
    serviceId: Optional[Uuid] = None
    staffId: Optional[Uuid] = None
    method: Optional[Literal["bank_transfer", "duitnow", "fpx", "upi", "cash", "cheque", "card", "other"]] = None
    groupBy: Optional[Literal["service", "staff"]] = None


@router.get("")
def catalog(workspaceId: UuidPath, ws: WorkspaceCtx = Depends(READ)):
    return ok(svc.catalog())


@router.get("/{key}")
def run(workspaceId: UuidPath, key: str, q: ReportQ = Depends(query_params(ReportQ)), auth: AuthCtx = Depends(require_auth),
        ws: WorkspaceCtx = Depends(READ)):
    filters = q.model_dump(by_alias=True)
    filters["from"] = filters.get("from") or q.from_
    filters["days"] = int(q.days) if q.days else None
    report = svc.run(ws, key, filters)
    if q.format == "json":
        return ok(report)
    build, mime = {"xlsx": (report_export.to_xlsx, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
                   "pdf": (report_export.to_pdf, "application/pdf")}[q.format]
    audit(None, workspace_id=ws.id, actor_id=auth.user.id, action="report.exported", entity_type="workspace", entity_id=ws.id,
          metadata={"report": key, "format": q.format, "rows": len(report["rows"])})
    return Response(content=build(report, ws.name), media_type=mime, headers={
        "Cache-Control": "private, no-store", "Content-Disposition": f'attachment; filename="{key}-{report["generatedOn"]}.{q.format}"'})
