from typing import Literal, Optional

from fastapi import APIRouter, Depends, Path, Request
from pydantic import BaseModel, Field, StringConstraints
from starlette.responses import Response
from typing_extensions import Annotated

from app.middleware.auth import AuthCtx, require_auth
from app.middleware.rate_limit import client_ip
from app.middleware.workspace import WorkspaceCtx, workspace_access
from app.services import report_service as svc
from app.services.audit import audit
from app.services.entitlements import BASIC_REPORTS, assert_feature_for_read
from app.utils.http import ok
from app.utils.pagination import PageQ, page_rows
from app.utils.validation import Currency, IsoDate, Uuid, UuidPath, query_params

router = APIRouter(prefix="/workspaces/{workspaceId}", tags=["reports"], dependencies=[Depends(require_auth)])


@router.get("/dashboard")
def dashboard(workspaceId: UuidPath, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(workspace_access("renewal.read"))):
    return ok(svc.dashboard(ws, auth.user.id))


@router.get("/reports")
def report_catalog(workspaceId: UuidPath, ws: WorkspaceCtx = Depends(workspace_access("reports.read"))):
    return ok(svc.report_catalog(ws))


class ReportQ(BaseModel):
    format: Literal["json", "csv"] = "json"
    from_: Optional[IsoDate] = Field(None, alias="from")
    to: Optional[IsoDate] = None
    categoryId: Optional[Uuid] = None
    status: Optional[Literal["active", "cancelled", "archived", "current", "completed", "lapsed"]] = None
    assignedUserId: Optional[Uuid] = None
    currency: Optional[Currency] = None


ReportType = Literal["upcoming", "expired", "history", "payments-monthly", "cost-by-category", "completions", "employee-assignments"]


@router.get("/reports/{type}")
def run_report(workspaceId: UuidPath, type: ReportType, request: Request, q: ReportQ = Depends(query_params(ReportQ)),
               auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(workspace_access("reports.read"))):
    ent = ws.entitlements
    if type not in BASIC_REPORTS:
        assert_feature_for_read(ent, "advancedReports")
    if q.format == "csv":
        assert_feature_for_read(ent, "csvExport")
    report = svc.run_report(ws, type, {**q.model_dump(), "from_": q.from_})
    if q.format == "csv":
        audit(None, workspace_id=ws.id, actor_id=auth.user.id, action="report.exported", entity_type="report", entity_id=type, ip=client_ip(request))
        return Response(content=svc.to_csv(report).encode("utf-8"), headers={
            "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": f'attachment; filename="{type}-{report["generatedAt"][:10]}.csv"',
            "Cache-Control": "private, no-store"})
    return ok(report)


class AuditQ(PageQ):
    action: Optional[Annotated[str, StringConstraints(max_length=100)]] = None


@router.get("/audit-logs")
def audit_logs(workspaceId: UuidPath, q: AuditQ = Depends(query_params(AuditQ)), ws: WorkspaceCtx = Depends(workspace_access("audit.read"))):
    assert_feature_for_read(ws.entitlements, "auditHistory")
    params = [ws.id]
    extra = ""
    if q.action:
        params.append(f"{q.action}%")
        extra = " AND a.action LIKE $2"
    rows, meta = page_rows(
        f"""SELECT a.id, a.display_no, a.action, a.entity_type, a.entity_id, a.metadata, a.created_at, u.full_name AS actor, COUNT(*) OVER() AS total
         FROM (SELECT l.*, row_number() OVER (ORDER BY l.id) AS display_no FROM audit_logs l WHERE l.workspace_id = $1) a
         LEFT JOIN users u ON u.id = a.actor_user_id WHERE true{extra}
        ORDER BY a.id DESC""", params, q.page, q.pageSize)
    return ok([{"id": r["id"], "number": r["display_no"], "action": r["action"], "entityType": r["entity_type"], "entityId": r["entity_id"],
                "metadata": r["metadata"], "actor": r["actor"], "createdAt": r["created_at"]} for r in rows], meta)
