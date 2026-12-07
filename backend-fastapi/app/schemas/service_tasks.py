"""Request models for service task schedules and tasks."""
from __future__ import annotations

from typing import Annotated, Literal, Optional

from pydantic import BaseModel, Field

from app.utils.validation import IsoDate, Uuid, trimmed

Kind = Literal["visit", "compliance"]
Status = Literal["scheduled", "confirmed", "in_progress", "done", "missed", "rescheduled", "cancelled"]
Items = Annotated[list[trimmed(1, 150)], Field(max_length=30)]


class ScheduleItem(BaseModel):
    name: trimmed(1, 150)
    kind: Kind = "visit"
    everyMonths: Optional[int] = Field(None, ge=1, le=120)   # empty = once per term
    offsetDays: int = Field(0, ge=0, le=730)
    checklist: Items = Field(default_factory=list)


class ScheduleBody(BaseModel):
    items: Annotated[list[ScheduleItem], Field(max_length=20)]


class TaskBody(BaseModel):
    subscriptionId: Uuid
    name: trimmed(1, 150)
    kind: Kind = "visit"
    dueDate: IsoDate
    assignedUserId: Optional[Uuid] = None
    checklist: Items = Field(default_factory=list)


class CheckItem(BaseModel):
    name: trimmed(1, 150)
    received: bool = False


class TaskPatch(BaseModel):
    status: Optional[Status] = None
    dueDate: Optional[IsoDate] = None
    assignedUserId: Optional[Uuid] = None
    notes: Optional[trimmed(0, 4000)] = None
    checklist: Optional[Annotated[list[CheckItem], Field(max_length=30)]] = None


class SyncBody(BaseModel):
    subscriptionId: Uuid


class TaskListQ(BaseModel):
    dateFrom: Optional[IsoDate] = Field(None, alias="from")
    to: Optional[IsoDate] = None
    status: Optional[Literal["open", "scheduled", "confirmed", "in_progress", "done", "missed", "rescheduled", "cancelled"]] = None
    assignedUserId: Optional[Uuid] = None
    serviceId: Optional[Uuid] = None
    subscriptionId: Optional[Uuid] = None
