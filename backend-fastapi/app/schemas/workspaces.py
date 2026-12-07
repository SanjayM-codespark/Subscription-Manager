from __future__ import annotations

from typing import Annotated, Literal, Optional
from urllib.parse import urlparse

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, StringConstraints

from app.utils.dates import canonical_timezone, is_valid_timezone
from app.utils.validation import Currency, Email, Uuid, trimmed
from app.utils.validation import _email  # noqa: F401  (shared email rule)


def _tz(v: str) -> str:
    v = canonical_timezone(v)
    if not is_valid_timezone(v):
        raise ValueError("Unknown timezone")
    return v


def _url(v: str) -> str:
    p = urlparse(v)
    if not (p.scheme and (p.netloc or p.scheme in ("mailto", "tel"))):
        raise ValueError("Invalid URL")
    return v


Timezone = Annotated[str, AfterValidator(_tz)]


class Profile(BaseModel):
    model_config = ConfigDict(extra="forbid")
    website: Optional[Annotated[str, StringConstraints(max_length=300), AfterValidator(_url)]] = None
    address: Optional[Annotated[str, StringConstraints(max_length=500)]] = None
    phone: Optional[Annotated[str, StringConstraints(max_length=40)]] = None
    contactEmail: Optional[Annotated[str, StringConstraints(max_length=254), AfterValidator(_email)]] = None


class CreateWorkspaceBody(BaseModel):
    name: trimmed(1, 200)
    timezone: Timezone = "UTC"
    currency: Currency = "USD"
    profile: Optional[Profile] = None


class UpdateWorkspaceBody(BaseModel):
    name: Optional[trimmed(1, 200)] = None
    timezone: Optional[Timezone] = None
    currency: Optional[Currency] = None
    profile: Optional[Profile] = None


class TokenBody(BaseModel):
    token: Annotated[str, StringConstraints(min_length=10, max_length=200)]


class TransferBody(BaseModel):
    userId: Uuid


Role = Literal["admin", "manager", "staff", "accounts", "technician", "viewer", "member"]


class RoleBody(BaseModel):
    role: Role


class InviteBody(BaseModel):
    email: Email
    role: Role = "viewer"
