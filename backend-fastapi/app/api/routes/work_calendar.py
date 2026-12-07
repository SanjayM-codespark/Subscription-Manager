"""Working days and public holidays of a company."""
from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field

from app.middleware.auth import AuthCtx, require_auth
from app.middleware.workspace import WorkspaceCtx
from app.services import work_calendar_service as svc
from app.services.clients_common import client_access
from app.utils.http import created, ok
from app.utils.validation import IsoDate, UuidPath, trimmed

router = APIRouter(prefix="/workspaces/{workspaceId}/work-calendar", tags=["work calendar"], dependencies=[Depends(require_auth)])

READ = client_access("reminder_rules.read")
MANAGE = client_access("reminder_rules.manage")


class WeekBody(BaseModel):
    workingDays: Annotated[list[Annotated[int, Field(ge=0, le=6)]], Field(max_length=7)]


class HolidayBody(BaseModel):
    date: IsoDate
    name: trimmed(1, 100)


@router.get("")
def get(workspaceId: UuidPath, ws: WorkspaceCtx = Depends(READ)):
    return ok(svc.get(ws))


@router.put("")
def save_week(workspaceId: UuidPath, body: WeekBody, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(MANAGE)):
    return ok(svc.save_week(ws, auth.user, body.workingDays))


@router.post("/holidays")
def add_holiday(workspaceId: UuidPath, body: HolidayBody, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(MANAGE)):
    return created(svc.add_holiday(ws, auth.user, body.date, body.name))


@router.delete("/holidays/{holidayId}")
def remove_holiday(workspaceId: UuidPath, holidayId: UuidPath, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(MANAGE)):
    return ok(svc.remove_holiday(ws, auth.user, holidayId))
