from __future__ import annotations

import re
from typing import Annotated, Literal, Optional

from pydantic import (AfterValidator, BaseModel, ConfigDict, Field, StringConstraints, create_model, field_validator,
                      model_validator)

from app.services.entitlements import FEATURES, LIMITS
from app.utils.money import is_supported_currency
from app.utils.validation import Email, IsoDate, Uuid, invalid, trimmed

OPERATOR_MIN_PASSWORD = 12


class OperatorLoginBody(BaseModel):
    email: Email
    password: Annotated[str, StringConstraints(min_length=1, max_length=128)]


def _min_pw(v: str) -> str:
    if len(v) < OPERATOR_MIN_PASSWORD:
        raise ValueError(f"Use at least {OPERATOR_MIN_PASSWORD} characters")
    if len(v) > 128:
        raise ValueError("Too big: expected string to have <=128 characters")
    return v


class OperatorChangePasswordBody(BaseModel):
    currentPassword: Annotated[str, StringConstraints(min_length=1, max_length=128)]
    newPassword: Annotated[str, AfterValidator(lambda v: _min_pw(v))]


class _Page(BaseModel):
    page: int = Field(1, ge=1, le=1_000_000)
    pageSize: int = Field(10, ge=1, le=100)


Q100 = Annotated[str, StringConstraints(strip_whitespace=True, max_length=100)]
Order = Literal["asc", "desc"]


def _country(v: str) -> str:
    v = v.strip().upper()
    if not re.match(r"^[A-Z]{2}$", v):
        raise ValueError("Invalid string: must match pattern /^[A-Z]{2}$/")
    return v


Country2 = Annotated[str, AfterValidator(_country)]


def _cur3(v: str) -> str:
    v = v.strip().upper()
    if not re.match(r"^[A-Z]{3}$", v):
        raise ValueError("Invalid string: must match pattern /^[A-Z]{3}$/")
    return v


Cur3 = Annotated[str, AfterValidator(_cur3)]


class UsersQ(_Page):
    sort: Optional[Literal["id", "email", "name", "status", "lastLogin", "created"]] = None
    order: Optional[Order] = None
    q: Optional[Q100] = None
    status: Optional[Literal["active", "suspended", "deactivated"]] = None


class UserStatusBody(BaseModel):
    status: Literal["active", "suspended"]


class WorkspacesQ(_Page):
    sort: Optional[Literal["id", "name", "status", "members", "renewals", "created"]] = None
    order: Optional[Order] = None
    q: Optional[Q100] = None
    type: Literal["company", "personal"] = "company"
    status: Optional[Literal["active", "suspended", "archived"]] = None


class WorkspaceStatusBody(BaseModel):
    status: Literal["active", "suspended"]
    reason: Optional[Annotated[str, StringConstraints(strip_whitespace=True, max_length=500)]] = None


class PlatformNotificationsQ(_Page):
    sort: Optional[Literal["id", "channel", "status", "attempts", "scheduled", "created"]] = None
    order: Optional[Order] = None
    status: Optional[Literal["pending", "processing", "sent", "failed", "cancelled", "skipped"]] = None
    channel: Optional[Literal["email", "push"]] = None


class PlatformAuditQ(_Page):
    sort: Optional[Literal["id", "action", "created"]] = None
    order: Optional[Order] = None
    action: Optional[Annotated[str, StringConstraints(max_length=100)]] = None


class LegalBody(BaseModel):
    title: trimmed(1, 200)
    body: Annotated[str, StringConstraints(max_length=50000)]


class NameBody(BaseModel):
    name: trimmed(1, 100)


class ActiveBody(BaseModel):
    isActive: bool


class ReminderDaysBody(BaseModel):
    days: Annotated[list[Annotated[int, Field(ge=0, le=365)]], Field(min_length=1, max_length=12)]


# ------------------------------------------------------------------ billing admin
_LimitInt = Optional[Annotated[int, Field(ge=0, le=1_000_000)]]
Limits = create_model("Limits", __config__=ConfigDict(extra="forbid"), **{k: (_LimitInt, None) for k in LIMITS})
Features = create_model("Features", __config__=ConfigDict(extra="forbid"), **{k: (Optional[bool], None) for k in FEATURES})

MinorAmount = Optional[Annotated[int, Field(ge=1, le=99_999_999_999)]]


class PriceRow(BaseModel):
    countryCode: Country2
    monthMinor: MinorAmount
    yearMinor: MinorAmount
    taxInclusive: bool = True


class PlanCreate(BaseModel):
    code: str
    name: trimmed(1, 60)
    description: Annotated[str, StringConstraints(strip_whitespace=True, max_length=300)] = ""
    audience: Literal["personal", "business"]
    limits: Limits = Field(default_factory=Limits)  # type: ignore[valid-type]
    features: Features = Field(default_factory=Features)  # type: ignore[valid-type]
    billingIntervals: Annotated[list[Literal["month", "year"]], Field(min_length=1, max_length=2)]
    isPublished: bool = False
    isRecommended: bool = False
    sortOrder: int = Field(100, ge=0, le=10000)
    prices: Optional[Annotated[list[PriceRow], Field(max_length=60)]] = None
    trialEnabled: bool = False
    trialDays: int = Field(7, ge=1, le=365)
    trialCountries: Optional[Annotated[list[Country2], Field(min_length=1, max_length=250)]] = None  # None = every priced market

    @field_validator("code")
    @classmethod
    def _code(cls, v):
        v = v.strip().lower()
        if not re.match(r"^[a-z0-9][a-z0-9_-]{1,39}$", v):
            raise ValueError("Use 2-40 lowercase letters, numbers, - or _")
        return v


class PlanPatch(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: Optional[trimmed(1, 60)] = None
    description: Optional[Annotated[str, StringConstraints(strip_whitespace=True, max_length=300)]] = None
    audience: Optional[Literal["personal", "business"]] = None
    limits: Optional[Limits] = None  # type: ignore[valid-type]
    features: Optional[Features] = None  # type: ignore[valid-type]
    billingIntervals: Optional[Annotated[list[Literal["month", "year"]], Field(min_length=1, max_length=2)]] = None
    isPublished: Optional[bool] = None
    isRecommended: Optional[bool] = None
    sortOrder: Optional[int] = Field(None, ge=0, le=10000)
    prices: Optional[Annotated[list[PriceRow], Field(max_length=60)]] = None
    trialEnabled: Optional[bool] = None
    trialDays: Optional[int] = Field(None, ge=1, le=365)
    trialCountries: Optional[Annotated[list[Country2], Field(min_length=1, max_length=250)]] = None  # sent as null = every priced market


def _currency_supported(v: str) -> str:
    v = _cur3(v)
    if not is_supported_currency(v):
        raise ValueError("This currency is not supported yet")
    return v


CurrencySupported = Annotated[str, AfterValidator(_currency_supported)]
def _calling(v: str) -> str:
    v = v.strip()
    if not re.match(r"^\+[0-9]{1,4}$", v):
        raise ValueError("Use a calling code such as +91")
    return v


CallingCode = Optional[Annotated[str, AfterValidator(_calling)]]


def _country_iso(v: str) -> str:
    v = v.strip().upper()
    if not re.match(r"^[A-Z]{2}$", v):
        raise ValueError("Use a 2-letter ISO country code")
    return v


class MarketCreate(BaseModel):
    countryCode: Annotated[str, AfterValidator(_country_iso)]
    name: trimmed(1, 100)
    currencyCode: CurrencySupported
    callingCode: CallingCode = None
    taxLabel: Optional[Annotated[str, StringConstraints(strip_whitespace=True, max_length=40)]] = None
    taxRatePercent: Optional[float] = Field(None, ge=0, le=99.99)
    taxNote: Optional[Annotated[str, StringConstraints(strip_whitespace=True, max_length=200)]] = None
    isActive: bool = True
    isDefault: bool = False
    sortOrder: int = Field(100, ge=0, le=10000)


class MarketPatch(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: Optional[trimmed(1, 100)] = None
    currencyCode: Optional[CurrencySupported] = None
    callingCode: CallingCode = None
    taxLabel: Optional[Annotated[str, StringConstraints(strip_whitespace=True, max_length=40)]] = None
    taxRatePercent: Optional[float] = Field(None, ge=0, le=99.99)
    taxNote: Optional[Annotated[str, StringConstraints(strip_whitespace=True, max_length=200)]] = None
    isActive: Optional[bool] = None
    isDefault: Optional[bool] = None
    sortOrder: Optional[int] = Field(None, ge=0, le=10000)


class MarketsQ(_Page):
    sort: Optional[Literal["country", "name", "currency", "order", "updated"]] = None
    order: Optional[Order] = None
    q: Optional[Q100] = None
    active: Optional[Literal["true", "false"]] = None


class PlansQ(_Page):
    sort: Optional[Literal["id", "name", "order", "created"]] = None
    order: Optional[Order] = None
    q: Optional[Q100] = None


class PricesQ(_Page):
    sort: Optional[Literal["id", "plan", "country", "interval", "amount", "updated"]] = None
    order: Optional[Order] = None
    q: Optional[Q100] = None
    planId: Optional[Uuid] = None
    country: Optional[Country2] = None
    interval: Optional[Literal["month", "year"]] = None
    active: Optional[Literal["true", "false"]] = None


AmountMinor = Annotated[int, Field(ge=1, le=99_999_999_999)]


class PriceCreate(BaseModel):
    planId: Uuid
    countryCode: Country2
    interval: Literal["month", "year"]
    amountMinor: AmountMinor
    taxInclusive: bool = True


class PricePatch(BaseModel):
    model_config = ConfigDict(extra="forbid")
    amountMinor: Optional[AmountMinor] = None
    taxInclusive: Optional[bool] = None
    isActive: Optional[bool] = None


SUB_STATUS = Literal["pending", "trialing", "active", "past_due", "grace_period", "cancelled", "expired", "suspended", "payment_failed"]


class SubsQ(_Page):
    sort: Optional[Literal["id", "customer", "plan", "status", "end", "started"]] = None
    order: Optional[Order] = None
    q: Optional[Q100] = None
    status: Optional[SUB_STATUS] = None
    planId: Optional[Uuid] = None
    country: Optional[Country2] = None
    model: Optional[Literal["fixed_term", "recurring", "complimentary", "trial"]] = None


TX_STATUS = Literal["created", "pending", "authorized", "paid", "failed", "cancelled", "refunded", "partially_refunded"]


class TxFilters(BaseModel):
    q: Optional[Q100] = None
    status: Optional[TX_STATUS] = None
    planId: Optional[Uuid] = None
    country: Optional[Country2] = None
    currency: Optional[Cur3] = None
    userId: Optional[Uuid] = None
    type: Optional[Literal["initial", "renewal", "plan_change", "trial_conversion"]] = None
    from_: Optional[IsoDate] = Field(None, alias="from")
    to: Optional[IsoDate] = None
    sort: Optional[Literal["id", "created", "paid", "customer", "amount", "status", "plan"]] = None
    order: Optional[Order] = None


class TxQ(TxFilters, _Page):
    pass


class WebhooksQ(_Page):
    sort: Optional[Literal["id", "type", "status", "received"]] = None
    order: Optional[Order] = None
    q: Optional[Q100] = None
    status: Optional[Literal["received", "processed", "ignored", "failed"]] = None


class BillingSettingsBody(BaseModel):
    graceDays: int = Field(ge=0, le=30)
    expiryReminderDays: Annotated[list[Annotated[int, Field(ge=1, le=60)]], Field(min_length=0, max_length=5)]
    pendingRegistrationHours: int = Field(ge=1, le=168)
    unsupportedCountryBehavior: Literal["fallback", "unavailable"]
    trialGraceDays: int = Field(0, ge=0, le=30)
    trialAfterGrace: Literal["expired", "suspended"] = "expired"
    trialReminderDays: Annotated[list[Annotated[int, Field(ge=1, le=60)]], Field(min_length=0, max_length=5)] = [7, 3, 1]
    trialPostExpiryDays: Annotated[list[Annotated[int, Field(ge=1, le=60)]], Field(min_length=0, max_length=3)] = [3]


class TrialsQ(_Page):
    sort: Optional[Literal["id", "customer", "plan", "status", "started", "ends", "registered"]] = None
    order: Optional[Order] = None
    q: Optional[Q100] = None
    status: Optional[Literal["pending", "trialing", "grace_period", "expired", "suspended", "cancelled", "converted"]] = None
    planId: Optional[Uuid] = None
    country: Optional[Country2] = None
    registeredFrom: Optional[IsoDate] = None
    registeredTo: Optional[IsoDate] = None
    expiresFrom: Optional[IsoDate] = None
    expiresTo: Optional[IsoDate] = None


class TrialExtendBody(BaseModel):
    days: int = Field(ge=1, le=90)
    reason: trimmed(5, 500)


class TrialHoldBody(BaseModel):
    action: Literal["suspend", "cancel", "resume", "allow_upgrade"]
    reason: trimmed(5, 500)


def _key_id(v: str) -> str:
    if not re.match(r"^rzp_(test|live)_[A-Za-z0-9]{6,}$", v):
        raise ValueError("A Razorpay Key ID looks like rzp_test_xxxxxxxx or rzp_live_xxxxxxxx")
    return v


class AppConfigBody(BaseModel):
    """name -> new value. An empty string (or null) forgets the saved value so the server environment applies again.
    A secret left out of `values` is kept as it is."""
    values: dict[Annotated[str, StringConstraints(max_length=40)], Optional[Annotated[str, StringConstraints(max_length=500)]]]


class EmailLogoBody(BaseModel):
    contentType: Literal["image/png", "image/jpeg"]
    data: Annotated[str, StringConstraints(min_length=16, max_length=800_000)]  # base64 of an image of at most 500 KB


class RazorpayBody(BaseModel):
    keyId: Annotated[str, StringConstraints(strip_whitespace=True), AfterValidator(lambda v: _key_id(v))]
    keySecret: Optional[Annotated[str, StringConstraints(strip_whitespace=True, max_length=200)]] = None
    webhookSecret: Optional[Annotated[str, StringConstraints(strip_whitespace=True, max_length=200)]] = None
    clearWebhookSecret: Optional[bool] = None

    @field_validator("keySecret")
    @classmethod
    def _ks(cls, v):
        if v and len(v) < 10:
            raise ValueError("The Key Secret looks too short")
        return v

    @field_validator("webhookSecret")
    @classmethod
    def _ws(cls, v):
        if v and len(v) < 8:
            raise ValueError("The webhook secret needs at least 8 characters")
        return v


# ------------------------------------------------------------------ onboarding content
def _path(v: Optional[str]) -> str:
    v = (v or "").strip()
    if v and not (v.startswith("/app") and " " not in v and "//" not in v):
        raise ValueError("Use a page inside the app, such as /app/renewals (or leave empty)")
    return v


class OnboardingStep(BaseModel):
    title: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=120)]
    text: Annotated[str, StringConstraints(strip_whitespace=True, max_length=600)] = ""
    path: Annotated[Optional[str], AfterValidator(_path)] = ""


Steps = Annotated[list[OnboardingStep], Field(min_length=1, max_length=12)]


class OnboardingSteps(BaseModel):
    personal: Steps
    company: Steps


class OnboardingWelcome(BaseModel):
    subject: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]
    intro: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=2000)]
    closing: Annotated[str, StringConstraints(strip_whitespace=True, max_length=1000)] = ""


class OnboardingBody(BaseModel):
    welcome: OnboardingWelcome
    steps: OnboardingSteps


# ------------------------------------------------------------------ reminder email wording
Subject = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]
LongText = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=4000)]


class ReminderMail(BaseModel):
    subject: Subject
    body: LongText
    button: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=60)]


class ClientMail(BaseModel):
    subject: Subject
    body: LongText


class ReminderEmailsBody(BaseModel):
    reminder: ReminderMail
    client: ClientMail
    internal: ClientMail
    invoice: Optional[ClientMail] = None   # older admin screens send only the first three; the default wording applies


class ReminderEmailPreview(BaseModel):
    kind: Literal["reminder", "client", "internal", "invoice"]
    subject: Annotated[str, StringConstraints(max_length=200)]
    body: Annotated[str, StringConstraints(max_length=4000)]
    button: Optional[Annotated[str, StringConstraints(max_length=60)]] = None
