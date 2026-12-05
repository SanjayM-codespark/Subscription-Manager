"""Request models for the service catalogue."""
from __future__ import annotations

from typing import Annotated, Literal, Optional

from pydantic import BaseModel, Field, StringConstraints, model_validator

from app.core.errors import bad_request
from app.utils.validation import Money, Uuid, trimmed

BillingCycle = Literal["monthly", "quarterly", "half_yearly", "yearly", "one_time", "custom"]
FieldType = Literal["text", "number", "date", "checkbox", "dropdown"]
Code = Annotated[str, StringConstraints(strip_whitespace=True, to_upper=True, pattern=r"^[A-Za-z0-9_-]{1,30}$")]
Days = Annotated[int, Field(ge=0, le=365)]
Months = Annotated[int, Field(ge=1, le=600)]


def _unique(values: list[str]) -> bool:
    return len({v.lower() for v in values}) == len(values)


class DetailField(BaseModel):
    label: trimmed(1, 100)
    type: FieldType = "text"
    options: Annotated[list[trimmed(1, 100)], Field(max_length=50)] = Field(default_factory=list)
    required: bool = False


class ServiceBody(BaseModel):
    """Create and full update: the form always sends the whole service."""

    name: trimmed(1, 200)
    code: Code
    categoryId: Optional[Uuid] = None
    description: Optional[trimmed(0, 4000)] = None
    defaultPrice: Money
    taxApplicable: bool = False
    billingCycle: BillingCycle
    cycleMonths: Optional[Months] = None
    termMonths: Optional[Months] = None  # empty = open ended
    billingMode: Literal["advance", "arrears"] = "advance"
    invoiceLeadDays: Days = 7
    paymentTermsDays: Days = 7
    graceDays: Days = 0
    fields: Annotated[list[DetailField], Field(max_length=30)] = Field(default_factory=list)
    documents: Annotated[list[trimmed(1, 150)], Field(max_length=30)] = Field(default_factory=list)

    @model_validator(mode="after")
    def _cross(self):
        errs = {}
        if (self.billingCycle == "custom") != (self.cycleMonths is not None):
            errs["cycleMonths"] = "Required only for a custom billing cycle"
        if not _unique([f.label for f in self.fields]):
            errs["fields"] = "Each detail field needs a different name"
        elif any(f.type == "dropdown" and not f.options for f in self.fields):
            errs["fields"] = "A drop-down field needs at least one choice"
        if not _unique(self.documents):
            errs["documents"] = "Each document needs a different name"
        if errs:
            raise bad_request("Validation failed", errs)
        return self


class ServiceStatusBody(BaseModel):
    isActive: bool


class ServiceCatalogueQ(BaseModel):
    page: int = Field(1, ge=1, le=1_000_000)
    pageSize: int = Field(10, ge=1, le=100)
    q: Optional[trimmed(0, 100)] = None
    status: Optional[Literal["active", "inactive"]] = None
