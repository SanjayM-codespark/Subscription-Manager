"""Service task schedules and tasks (company workspaces)."""
from __future__ import annotations

from fastapi import APIRouter, Depends

from app.middleware.auth import AuthCtx, require_auth
from app.middleware.workspace import WorkspaceCtx
from app.schemas import service_tasks as S
from app.services import service_task_service as svc
from app.services.clients_common import client_access
from app.utils.http import created, ok
from app.utils.validation import UuidPath, query_params

router = APIRouter(prefix="/workspaces/{workspaceId}", tags=["service tasks"], dependencies=[Depends(require_auth)])

READ = client_access("tasks.read")
UPDATE = client_access("tasks.update")
MANAGE = client_access("tasks.manage")


@router.get("/catalogue-services/{serviceId}/task-schedule")
def get_schedule(workspaceId: UuidPath, serviceId: UuidPath, ws: WorkspaceCtx = Depends(client_access("catalogue.read"))):
    return ok(svc.get_schedule(ws, serviceId))


@router.put("/catalogue-services/{serviceId}/task-schedule")
def save_schedule(workspaceId: UuidPath, serviceId: UuidPath, body: S.ScheduleBody, auth: AuthCtx = Depends(require_auth),
                  ws: WorkspaceCtx = Depends(client_access("catalogue.write"))):
    return ok(svc.save_schedule(ws, auth.user, serviceId, body.model_dump()["items"]))


@router.get("/service-tasks")
def list_tasks(workspaceId: UuidPath, q: S.TaskListQ = Depends(query_params(S.TaskListQ)), auth: AuthCtx = Depends(require_auth),
               ws: WorkspaceCtx = Depends(READ)):
    return ok(svc.list_tasks(ws, auth.user.id, q.model_dump()))


@router.post("/service-tasks")
def create(workspaceId: UuidPath, body: S.TaskBody, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(MANAGE)):
    return created(svc.create(ws, auth.user, body.model_dump()))


@router.post("/service-tasks/generate")
def generate(workspaceId: UuidPath, body: S.SyncBody, ws: WorkspaceCtx = Depends(MANAGE)):
    return ok(svc.generate(ws, body.subscriptionId))


@router.patch("/service-tasks/{taskId}")
def update(workspaceId: UuidPath, taskId: UuidPath, body: S.TaskPatch, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(UPDATE)):
    return ok(svc.update(ws, auth.user, taskId, body.model_dump(exclude_unset=True)))


@router.delete("/service-tasks/{taskId}")
def delete(workspaceId: UuidPath, taskId: UuidPath, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(MANAGE)):
    svc.remove(ws, auth.user, taskId)
    return ok({"deleted": True})
