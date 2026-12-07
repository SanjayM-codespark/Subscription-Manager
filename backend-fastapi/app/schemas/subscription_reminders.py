"""Request bodies of the subscription reminder routes."""
from __future__ import annotations

from typing import Annotated, Literal, Optional

from pydantic import BaseModel, ConfigDict, Field, StringConstraints

from app.schemas.invoices import IsoDate, Uuid

Code = Literal["upcoming_renewal", "final_reminder", "expired", "payment_due", "overdue", "document_expiring", "task_due"]
Name = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=100)]
Time = Annotated[str, StringConstraints(pattern=r"^([01][0-9]|2[0-3]):[0-5][0-9]$")]


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


class SettingsBody(_Strict):
    enabled: bool
    minGapHours: Annotated[int, Field(ge=0, le=720)] = 24


class StepIn(_Strict):
    offsetDays: Annotated[int, Field(ge=-365, le=365)]
    template: Code
    recipients: Literal["primary", "all", "staff", "both"] = "primary"


class RuleBody(_Strict):
    name: Name
    type: Literal["renewal", "payment", "document", "task"]
    sendTime: Time = "09:00"
    skipWeekends: bool = True
    steps: Annotated[list[StepIn], Field(max_length=12)]


class AssignBody(_Strict):
    renewalRuleId: Optional[Uuid] = None
    paymentRuleId: Optional[Uuid] = None


class WordingBody(_Strict):
    subject: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=250)]
    body: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=8000)]


class SendNowBody(_Strict):
    template: Code
    subscriptionId: Optional[Uuid] = None
    invoiceId: Optional[Uuid] = None


class SkipBody(_Strict):
    type: Literal["renewal", "payment"]
    offsetDays: Annotated[int, Field(ge=-365, le=365)]
    anchorDate: IsoDate
    skipped: bool
