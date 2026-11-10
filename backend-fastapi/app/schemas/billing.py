from __future__ import annotations

import re
from typing import Annotated, Literal, Optional

from pydantic import AfterValidator, BaseModel, Field, StringConstraints, field_validator
from pydantic_core import PydanticCustomError

from app.schemas.workspaces import Timezone
from app.utils.validation import Email, Password, Phone, Uuid, trimmed


def _country(v: str) -> str:
    v = v.strip().upper()
    if not re.match(r"^[A-Z]{2}$", v):
        raise ValueError("Use a 2-letter country code")
    return v


def _currency3(v: str) -> str:
    v = v.strip().upper()
    if not re.match(r"^[A-Z]{3}$", v):
        raise ValueError("Invalid string")
    return v


def _name(v: str) -> str:
    if not v:
        raise ValueError("Enter your name")
    return v


def _plan_code(v: str) -> str:
    v = v.strip().lower()
    if not 2 <= len(v) <= 40:
        raise ValueError("Invalid plan code")
    return v


Country = Annotated[str, AfterValidator(_country)]
PlanCode = Annotated[str, AfterValidator(_plan_code)]
Interval = Literal["month", "year"]
Cur3 = Annotated[str, AfterValidator(_currency3)]
ResumeToken = Annotated[str, StringConstraints(min_length=10, max_length=200)]


class RegisterPendingBody(BaseModel):
    planCode: PlanCode
    interval: Interval
    countryCode: Country
    expectedTotalMinor: Optional[int] = Field(None, gt=0)
    expectedCurrency: Optional[Cur3] = None
    email: Email
    password: Password
    confirmPassword: Annotated[str, StringConstraints(max_length=128)]
    fullName: Annotated[str, StringConstraints(strip_whitespace=True, max_length=200), AfterValidator(_name)]
    phone: Phone
    timezone: Timezone = "UTC"
    acceptTerms: bool

    @field_validator("confirmPassword")
    @classmethod
    def _match(cls, v, info):
        if "password" in info.data and v != info.data["password"]:
            raise ValueError("Passwords do not match")
        return v

    @field_validator("acceptTerms")
    @classmethod
    def _terms(cls, v):
        if v is not True:
            raise ValueError("Invalid input: expected true")
        return v


class RegRef(BaseModel):
    registrationId: Uuid
    resumeToken: ResumeToken


class CreateOrderBody(RegRef):
    expectedTotalMinor: Optional[int] = Field(None, gt=0)
    expectedCurrency: Optional[Annotated[str, StringConstraints(min_length=3, max_length=3)]] = None


class RequoteBody(RegRef):
    planCode: Optional[PlanCode] = None
    interval: Optional[Interval] = None
    countryCode: Optional[Country] = None
    expectedTotalMinor: Optional[int] = Field(None, gt=0)
    expectedCurrency: Optional[Cur3] = None


class Proof(BaseModel):
    razorpay_order_id: Annotated[str, StringConstraints(min_length=5, max_length=64)]
    razorpay_payment_id: Annotated[str, StringConstraints(min_length=5, max_length=64)]
    razorpay_signature: Annotated[str, StringConstraints(min_length=10, max_length=200)]


class VerifyBody(RegRef, Proof):
    pass


class UserCheckoutBody(BaseModel):
    planCode: PlanCode
    interval: Interval
    countryCode: Optional[Country] = None
    expectedTotalMinor: Optional[int] = Field(None, gt=0)
    expectedCurrency: Optional[Cur3] = None
