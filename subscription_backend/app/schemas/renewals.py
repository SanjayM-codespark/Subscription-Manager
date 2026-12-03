from __future__ import annotations

from typing import Annotated, Literal, Optional

from pydantic import BaseModel, Field, StringConstraints, model_validator

from app.core.errors import bad_request
from app.utils.validation import Currency, IsoDate, Money, PlainEmail, Uuid, invalid

METHODS = Literal["bank_transfer", "card", "cash", "upi", "other"]


def T(n: int):
    """z.string().trim().max(n)"""
    return Annotated[str, StringConstraints(strip_whitespace=True, max_length=n)]


class PaymentBody(BaseModel):
    periodId: Optional[Uuid] = None
    amount: Money
    currency: Optional[Currency] = None
    paymentDate: IsoDate
    method: METHODS
    transactionRef: Optional[T(200)] = None
    notes: Optional[T(2000)] = None


class PaymentInput(BaseModel):
    """payment object accepted by /complete: periodId omitted, amount and paymentDate optional."""
    amount: Optional[Money] = None
    currency: Optional[Currency] = None
    paymentDate: Optional[IsoDate] = None
    method: METHODS
    transactionRef: Optional[T(200)] = None
    notes: Optional[T(2000)] = None


class CorrectPaymentBody(BaseModel):
    amount: Optional[Money] = None
    currency: Optional[Currency] = None
    paymentDate: Optional[IsoDate] = None
    method: Optional[METHODS] = None
    transactionRef: Optional[T(200)] = None
    notes: Optional[T(2000)] = None
    reason: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=500)]


class RenewalFields(BaseModel):
    name: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=250)]
    categoryId: Optional[Uuid] = None
    vendor: Optional[T(250)] = None
    description: Optional[T(4000)] = None
    referenceNumber: Optional[T(200)] = None
    startDate: IsoDate
    expiryDate: IsoDate
    frequency: Literal["one_time", "monthly", "quarterly", "semi_annual", "yearly", "custom"]
    customIntervalMonths: Optional[int] = Field(None, ge=1, le=600)
    expectedCost: Optional[Money] = None
    currency: Optional[Currency] = None
    autoRenew: Optional[bool] = None
    assignedUserId: Optional[Uuid] = None
    ownerUserId: Optional[Uuid] = None
    contactName: Optional[T(200)] = None
    contactEmail: Optional[PlainEmail] = None
    contactPhone: Optional[T(40)] = None
    notes: Optional[T(4000)] = None


class CreateRenewalBody(RenewalFields):
    @model_validator(mode="after")
    def _cross(self):
        errs = {}
        if self.expiryDate < self.startDate:
            errs["expiryDate"] = "Expiry date cannot be before the start date"
        if (self.frequency == "custom") != (self.customIntervalMonths is not None):
            errs["customIntervalMonths"] = "Required only for custom frequency"
        if errs:
            raise bad_request("Validation failed", errs)
        return self


class UpdateRenewalBody(BaseModel):
    """base.partial(): every field optional; at least one must be supplied."""
    name: Optional[Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=250)]] = None
    categoryId: Optional[Uuid] = None
    vendor: Optional[T(250)] = None
    description: Optional[T(4000)] = None
    referenceNumber: Optional[T(200)] = None
    startDate: Optional[IsoDate] = None
    expiryDate: Optional[IsoDate] = None
    frequency: Optional[Literal["one_time", "monthly", "quarterly", "semi_annual", "yearly", "custom"]] = None
    customIntervalMonths: Optional[int] = Field(None, ge=1, le=600)
    expectedCost: Optional[Money] = None
    currency: Optional[Currency] = None
    autoRenew: Optional[bool] = None
    assignedUserId: Optional[Uuid] = None
    ownerUserId: Optional[Uuid] = None
    contactName: Optional[T(200)] = None
    contactEmail: Optional[PlainEmail] = None
    contactPhone: Optional[T(40)] = None
    notes: Optional[T(4000)] = None

    @model_validator(mode="after")
    def _some(self):
        if not self.model_fields_set:
            invalid("_", "No changes supplied")
        return self


class BulkBody(BaseModel):
    ids: Annotated[list[Uuid], Field(min_length=1, max_length=100)]
    action: Literal["cancel", "archive"]


class CompleteBody(BaseModel):
    payment: Optional[PaymentInput] = None
    nextCost: Optional[Money] = None


class RenewalListQ(BaseModel):
    page: int = Field(1, ge=1, le=1_000_000)
    pageSize: int = Field(10, ge=1, le=100)
    q: Optional[Annotated[str, StringConstraints(strip_whitespace=True, max_length=100)]] = None
    categoryId: Optional[Uuid] = None
    assignedUserId: Optional[Uuid] = None
    status: Optional[Literal["active", "cancelled", "archived"]] = None
    condition: Optional[Literal["upcoming", "due_today", "expired", "renewed"]] = None
    expiryFrom: Optional[IsoDate] = None
    expiryTo: Optional[IsoDate] = None
    sort: Literal["expiry", "name", "cost", "created"] = "expiry"
    order: Literal["asc", "desc"] = "asc"


class PaymentListQ(BaseModel):
    page: int = Field(1, ge=1, le=1_000_000)
    pageSize: int = Field(10, ge=1, le=100)
    renewalId: Optional[Uuid] = None
    from_: Optional[IsoDate] = Field(None, alias="from")
    to: Optional[IsoDate] = None
    method: Optional[METHODS] = None
    currency: Optional[Currency] = None
    q: Optional[Annotated[str, StringConstraints(strip_whitespace=True, max_length=100)]] = None
    sort: Optional[Literal["id", "date", "amount", "renewal", "created"]] = None
    order: Optional[Literal["asc", "desc"]] = None
    includeVoided: Literal["true", "false"] = "false"


class CategoryBody(BaseModel):
    name: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=100)]
    color: Optional[Annotated[str, StringConstraints(pattern=r"^#[0-9a-fA-F]{6}$")]] = None


class CategoryPatch(BaseModel):
    name: Optional[Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=100)]] = None
    color: Optional[Annotated[str, StringConstraints(pattern=r"^#[0-9a-fA-F]{6}$")]] = None
