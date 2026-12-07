"""Request models for client subscriptions."""
from __future__ import annotations

from typing import Any, Literal, Optional

from pydantic import BaseModel, Field, model_validator

from app.core.errors import bad_request
from app.utils.validation import IsoDate, Money, Uuid, trimmed

Status = Literal["draft", "active", "due_soon", "grace", "expired", "renewed", "suspended", "cancelled"]


class SubscriptionFields(BaseModel):
    """Everything that can be edited. Client and service are fixed once the subscription exists."""

    details: dict[str, Any] = Field(default_factory=dict)
    quantity: Money = "1"
    unitPrice: Optional[Money] = None          # empty = the service's default price
    discountType: Literal["amount", "percent"] = "amount"
    discountValue: Money = "0"
    taxRate: Money = "0"
    startDate: IsoDate
    expiryDate: Optional[IsoDate] = None       # empty = calculated from the term
    expiryReason: Optional[trimmed(0, 500)] = None
    billingCycle: Optional[Literal["monthly", "quarterly", "half_yearly", "yearly", "one_time", "custom"]] = None
    cycleMonths: Optional[int] = Field(None, ge=1, le=600)
    firstInvoiceDate: Optional[IsoDate] = None
    autoRenew: bool = False
    assignedUserId: Optional[Uuid] = None
    dependentId: Optional[Uuid] = None         # the student, unit or site this is for
    notes: Optional[trimmed(0, 4000)] = None

    @model_validator(mode="after")
    def _cross(self):
        if self.billingCycle and (self.billingCycle == "custom") != (self.cycleMonths is not None):
            raise bad_request("Validation failed", {"cycleMonths": "Required only for a custom billing cycle"})
        return self


class SubscriptionCreate(SubscriptionFields):
    clientId: Uuid
    serviceId: Uuid
    activate: bool = False


class CancelBody(BaseModel):
    reason: trimmed(1, 500)
    effectiveDate: Optional[IsoDate] = None


class RenewBody(BaseModel):
    startDate: Optional[IsoDate] = None        # empty = the day after the current expiry
    termMonths: Optional[int] = Field(None, ge=1, le=600)
    unitPrice: Optional[Money] = None          # empty = the current price
    createInvoice: bool = True
    sendConfirmation: bool = True


class SuspendBody(BaseModel):
    reason: trimmed(1, 500)
    fromDate: Optional[IsoDate] = None


class ResumeBody(BaseModel):
    extend: bool = False


class SubscriptionListQ(BaseModel):
    page: int = Field(1, ge=1, le=1_000_000)
    pageSize: int = Field(10, ge=1, le=100)
    q: Optional[trimmed(0, 100)] = None
    status: Optional[Status] = None
    clientId: Optional[Uuid] = None
