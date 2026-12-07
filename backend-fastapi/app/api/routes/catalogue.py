"""Service catalogue routes (company workspaces)."""
from __future__ import annotations

from fastapi import APIRouter, Depends

from app.middleware.auth import AuthCtx, require_auth
from app.middleware.workspace import WorkspaceCtx
from app.schemas import catalogue as S
from app.services import catalogue_service as catalogue
from app.services.clients_common import client_access
from app.utils.http import created, ok
from app.utils.validation import UuidPath, query_params

router = APIRouter(prefix="/workspaces/{workspaceId}/catalogue-services", tags=["catalogue"], dependencies=[Depends(require_auth)])

READ = client_access("catalogue.read")
WRITE = client_access("catalogue.write")


@router.get("")
def list_services(workspaceId: UuidPath, q: S.ServiceCatalogueQ = Depends(query_params(S.ServiceCatalogueQ)), ws: WorkspaceCtx = Depends(READ)):
    items, meta = catalogue.list_services(ws, q.model_dump())
    return ok(items, meta)


@router.post("")
def create_service(workspaceId: UuidPath, body: S.ServiceBody, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(WRITE)):
    return created(catalogue.create(ws, auth.user, body.model_dump()))


@router.get("/options")
def service_options(workspaceId: UuidPath, ws: WorkspaceCtx = Depends(READ)):
    return ok(catalogue.options(ws))


@router.get("/{serviceId}")
def get_service(workspaceId: UuidPath, serviceId: UuidPath, ws: WorkspaceCtx = Depends(READ)):
    return ok(catalogue.get_one(ws, serviceId))


@router.put("/{serviceId}")
def update_service(workspaceId: UuidPath, serviceId: UuidPath, body: S.ServiceBody, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(WRITE)):
    return ok(catalogue.update(ws, auth.user, serviceId, body.model_dump()))


@router.patch("/{serviceId}/status")
def set_status(workspaceId: UuidPath, serviceId: UuidPath, body: S.ServiceStatusBody, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(WRITE)):
    return ok(catalogue.set_active(ws, auth.user, serviceId, body.isActive))
