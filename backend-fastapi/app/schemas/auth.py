from __future__ import annotations

from typing import Annotated, Optional

from pydantic import BaseModel, StringConstraints

from app.schemas.workspaces import Timezone
from app.utils.validation import Currency, Email, Password, Phone, Uuid, trimmed

Tok = Annotated[str, StringConstraints(min_length=10, max_length=200)]
Pw = Annotated[str, StringConstraints(min_length=1, max_length=128)]


class RegisterBody(BaseModel):
    email: Email
    password: Password
    fullName: trimmed(1, 200)
    phone: Phone
    inviteToken: Optional[Annotated[str, StringConstraints(min_length=10, max_length=200)]] = None
    timezone: Timezone = "UTC"
    currency: Currency = "USD"


class TokenBody(BaseModel):
    token: Tok


class EmailBody(BaseModel):
    email: Email


class LoginBody(BaseModel):
    email: Email
    password: Pw


class OtpBody(BaseModel):
    challenge: Tok
    code: Annotated[str, StringConstraints(strip_whitespace=True, pattern=r"^\d{6}$")]


class OtpResendBody(BaseModel):
    challenge: Tok


class ResetBody(BaseModel):
    token: Tok
    password: Password


class ChangePasswordBody(BaseModel):
    currentPassword: Pw
    newPassword: Password


class ProfileBody(BaseModel):
    fullName: Optional[trimmed(1, 200)] = None
    phone: Optional[Phone] = None
    whatsapp: Optional[trimmed(0, 20)] = None
    signature: Optional[trimmed(0, 1000)] = None


class DeactivateBody(BaseModel):
    password: Pw
