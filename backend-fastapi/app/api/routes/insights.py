"""Dashboard of the subscription flow (company workspaces)."""
from __future__ import annotations

from fastapi import APIRouter, Depends

from app.middleware.auth import require_auth
from app.middleware.workspace import WorkspaceCtx
from app.services import insights_service as svc
from app.services.clients_common import client_access
from app.utils.http import ok
from app.utils.validation import UuidPath

router = APIRouter(prefix="/workspaces/{workspaceId}/subscription-dashboard", tags=["dashboard"], dependencies=[Depends(require_auth)])


@router.get("")
def dashboard(workspaceId: UuidPath, ws: WorkspaceCtx = Depends(client_access("invoices.read"))):
    return ok(svc.dashboard(ws))
