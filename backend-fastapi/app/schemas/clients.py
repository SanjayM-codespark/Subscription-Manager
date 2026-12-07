"""Request models for client management (zod schemas in modules/clients/routes.js)."""
from __future__ import annotations

import re
from typing import Annotated, Any, Literal, Optional
from urllib.parse import urlparse

from pydantic import AfterValidator, BaseModel, BeforeValidator, Field, StringConstraints, model_validator

from app.core.errors import bad_request
from app.utils.validation import Currency, Email, IsoDate, Money, Phone, Uuid, invalid, trimmed


def T(n: int):
    """z.string().trim().max(n).nullable().optional()"""
    return Annotated[str, StringConstraints(strip_whitespace=True, max_length=n)]


def _empty_to_none(v):
    return None if v == "" else v


def _http_url(v: str) -> str:
    p = urlparse(v)
    if not (p.scheme and p.netloc):
        raise ValueError("Invalid URL")
    if not v.lower().startswith(("http://", "https://")):
        raise ValueError("Use an http(s) link")
    return v


def _any_url(v: str) -> str:
    p = urlparse(v)
    if not (p.scheme and p.netloc):
        raise ValueError("Invalid URL")
    return v


Long = Annotated[str, StringConstraints(strip_whitespace=True, max_length=2048)]
LogoUrl = Annotated[Optional[Annotated[Long, AfterValidator(_http_url)]], BeforeValidator(_empty_to_none)]
WebsiteUrl = Annotated[Optional[Annotated[Long, AfterValidator(_any_url)]], BeforeValidator(_empty_to_none)]
OptEmail = Annotated[Optional[Email], BeforeValidator(_empty_to_none)]
OptPhone = Annotated[Optional[Phone], BeforeValidator(_empty_to_none)]


ClientType = Optional[Literal["company", "individual"]]
Tags = Optional[Annotated[list[trimmed(0, 40)], Field(max_length=20)]]


class ClientBody(BaseModel):
    companyName: trimmed(1, 200)
    logoUrl: LogoUrl = None
    contactPerson: trimmed(1, 200)
    primaryEmail: Email
    secondaryEmail: OptEmail = None
    phone: Phone
    altPhone: OptPhone = None
    address: Optional[T(500)] = None
    city: Optional[T(100)] = None
    state: Optional[T(100)] = None
    country: Optional[T(100)] = None
    gstNumber: Optional[T(30)] = None
    websiteUrl: WebsiteUrl = None
    status: Optional[Literal["active", "inactive"]] = None
    notes: Optional[T(4000)] = None
    assignedUserId: Optional[Uuid] = None
    sendWelcome: Optional[bool] = None   # empty = follow the company setting
    clientType: ClientType = None
    industry: Optional[T(100)] = None
    whatsapp: OptPhone = None
    source: Optional[T(100)] = None
    tags: Tags = None
    custom: Optional[dict[str, Any]] = None


class ClientPatch(BaseModel):
    companyName: Optional[trimmed(1, 200)] = None
    logoUrl: LogoUrl = None
    contactPerson: Optional[trimmed(1, 200)] = None
    primaryEmail: Optional[Email] = None
    secondaryEmail: OptEmail = None
    phone: Optional[Phone] = None
    altPhone: OptPhone = None
    address: Optional[T(500)] = None
    city: Optional[T(100)] = None
    state: Optional[T(100)] = None
    country: Optional[T(100)] = None
    gstNumber: Optional[T(30)] = None
    websiteUrl: WebsiteUrl = None
    status: Optional[Literal["active", "inactive"]] = None
    notes: Optional[T(4000)] = None
    assignedUserId: Optional[Uuid] = None
    clientType: ClientType = None
    industry: Optional[T(100)] = None
    whatsapp: OptPhone = None
    source: Optional[T(100)] = None
    tags: Tags = None
    custom: Optional[dict[str, Any]] = None

    @model_validator(mode="after")
    def _some(self):
        if not self.model_fields_set:
            invalid("_", "No changes supplied")
        return self


class ContactBody(BaseModel):
    name: trimmed(1, 200)
    email: Email
    phone: OptPhone = None
    jobTitle: Optional[T(100)] = None
    receivesRenewalEmails: Optional[bool] = None


class ContactPatch(BaseModel):
    name: Optional[trimmed(1, 200)] = None
    email: Optional[Email] = None
    phone: OptPhone = None
    jobTitle: Optional[T(100)] = None
    receivesRenewalEmails: Optional[bool] = None
    isActive: Optional[bool] = None

    @model_validator(mode="after")
    def _some(self):
        if not self.model_fields_set:
            invalid("_", "No changes supplied")
        return self


class PrefsBody(BaseModel):
    emailEnabled: bool
    pushEnabled: Optional[bool] = None
    consentNote: Optional[T(500)] = None


Period = Literal["monthly", "quarterly", "half_yearly", "yearly", "custom"]
Emails = Annotated[list[Email], Field(max_length=10)]


class _ServiceFields(BaseModel):
    name: Optional[trimmed(1, 250)] = None
    categoryId: Optional[Uuid] = None
    description: Optional[T(4000)] = None
    provider: Optional[T(250)] = None
    domainName: Optional[T(253)] = None
    reference: Optional[Annotated[str, StringConstraints(max_length=500)]] = None
    purchaseDate: Optional[IsoDate] = None
    startDate: Optional[IsoDate] = None
    expiryDate: Optional[IsoDate] = None
    renewalPeriod: Optional[Period] = None
    customIntervalMonths: Optional[int] = Field(None, ge=1, le=600)
    amount: Optional[Money] = None
    currency: Optional[Currency] = None
    taxAmount: Optional[Money] = None
    responsibleUserId: Optional[Uuid] = None
    clientContactId: Optional[Uuid] = None
    clientNotificationEmails: Optional[Emails] = None
    internalNotificationEmails: Optional[Emails] = None
    autoRenewal: Optional[bool] = None
    notes: Optional[T(4000)] = None


class ServiceCreate(BaseModel):
    clientId: Uuid
    name: trimmed(1, 250)
    categoryId: Optional[Uuid] = None
    description: Optional[T(4000)] = None
    provider: Optional[T(250)] = None
    domainName: Optional[T(253)] = None
    reference: Optional[Annotated[str, StringConstraints(max_length=500)]] = None
    purchaseDate: Optional[IsoDate] = None
    startDate: IsoDate
    expiryDate: IsoDate
    renewalPeriod: Period
    customIntervalMonths: Optional[int] = Field(None, ge=1, le=600)
    amount: Money
    currency: Optional[Currency] = None
    taxAmount: Optional[Money] = None
    responsibleUserId: Optional[Uuid] = None
    clientContactId: Optional[Uuid] = None
    clientNotificationEmails: Emails = Field(default_factory=list)
    internalNotificationEmails: Emails = Field(default_factory=list)
    autoRenewal: Optional[bool] = None
    notes: Optional[T(4000)] = None

    @model_validator(mode="after")
    def _cross(self):
        errs = {}
        if self.expiryDate < self.startDate:
            errs["expiryDate"] = "The expiry date cannot be before the start date"
        if (self.renewalPeriod == "custom") != (self.customIntervalMonths is not None):
            errs["customIntervalMonths"] = "Required only for a custom period"
        if errs:
            raise bad_request("Validation failed", errs)
        return self


class ServiceUpdate(_ServiceFields):
    """Mirrors the Node schema exactly: zod's `.partial()` keeps `.default([])` on the two notification-email lists, so a
    PATCH that omits them receives empty lists (and the "No changes supplied" check can never fire)."""

    @model_validator(mode="after")
    def _defaults(self):
        for k in ("clientNotificationEmails", "internalNotificationEmails"):
            if getattr(self, k) is None:
                object.__setattr__(self, k, [])
            self.model_fields_set.add(k)
        return self


PayMethod = Literal["bank_transfer", "upi", "cash", "cheque", "other"]
PayStatus = Literal["pending", "paid", "partially_paid", "failed", "refunded"]


class RenewalPaymentBody(BaseModel):
    paymentDate: IsoDate
    amount: Money
    method: PayMethod
    transactionRef: Optional[T(200)] = None
    invoiceNumber: Optional[T(100)] = None
    notes: Optional[T(2000)] = None
    currency: Optional[Currency] = None
    status: PayStatus = "paid"


class RenewPayment(BaseModel):
    paymentDate: IsoDate
    amount: Money
    method: PayMethod
    transactionRef: Optional[T(200)] = None
    invoiceNumber: Optional[T(100)] = None
    notes: Optional[T(2000)] = None
    status: Literal["paid", "partially_paid"] = "paid"


class RenewBody(BaseModel):
    expectedExpiryDate: Optional[IsoDate] = None
    startDate: Optional[IsoDate] = None
    newExpiryDate: Optional[IsoDate] = None
    amount: Optional[Money] = None
    taxAmount: Optional[Money] = None
    payment: RenewPayment


class PaymentPatch(BaseModel):
    status: Optional[PayStatus] = None
    notes: Optional[T(2000)] = None
    transactionRef: Optional[T(200)] = None
    invoiceNumber: Optional[T(100)] = None

    @model_validator(mode="after")
    def _some(self):
        if not self.model_fields_set:
            invalid("_", "No changes supplied")
        return self


class PendingBody(BaseModel):
    pending: bool


class ReminderBody(BaseModel):
    audience: Literal["client", "internal", "both"] = "both"


class CategoryNameBody(BaseModel):
    name: trimmed(1, 100)


class CategoryUpdate(BaseModel):
    name: Optional[trimmed(1, 100)] = None
    isActive: Optional[bool] = None

    @model_validator(mode="after")
    def _some(self):
        if not self.model_fields_set:
            invalid("_", "No changes supplied")
        return self


Day = Annotated[int, Field(ge=-365, le=365)]
def _at_least_one(v: list) -> list:
    if len(v) < 1:
        raise ValueError("Add at least one reminder")
    return v


Days = Annotated[list[Day], AfterValidator(_at_least_one), Field(max_length=20)]


class SettingsBody(BaseModel):
    clientReminderDays: Days
    internalReminderDays: Days
    internalEmails: Annotated[list[Email], Field(max_length=20)] = Field(default_factory=list)
    notifyClients: bool
    notifyInternal: bool
    expiringSoonDays: int = Field(30, ge=1, le=365)
    senderName: Optional[T(120)] = None
    emailSignature: Optional[T(500)] = None


# ------------------------------------------------------------------ queries
def _month(v: str) -> str:
    if not re.match(r"^\d{4}-(0[1-9]|1[0-2])$", v):
        raise ValueError("Use YYYY-MM")
    return v


class _Page(BaseModel):
    page: int = Field(1, ge=1, le=1_000_000)
    pageSize: int = Field(10, ge=1, le=100)


Q = Annotated[str, StringConstraints(strip_whitespace=True, max_length=100)]
Order = Literal["asc", "desc"]
ServiceStatus = Literal["active", "expiring_soon", "expired", "renewal_pending", "renewed", "cancelled"]


class ClientListQ(_Page):
    q: Optional[Q] = None
    status: Optional[Literal["active", "inactive"]] = None
    sort: Literal["name", "created", "number", "services", "expiry"] = "name"
    order: Order = "asc"


class ServiceListQ(_Page):
    q: Optional[Q] = None
    clientId: Optional[Uuid] = None
    categoryId: Optional[Uuid] = None
    assignedUserId: Optional[Uuid] = None
    status: Optional[ServiceStatus] = None
    window: Optional[Literal["overdue", "today", "7", "30"]] = None
    expiryFrom: Optional[IsoDate] = None
    expiryTo: Optional[IsoDate] = None
    startFrom: Optional[IsoDate] = None
    startTo: Optional[IsoDate] = None
    startMonth: Optional[Annotated[str, AfterValidator(lambda v: _month(v))]] = None
    expiryMonth: Optional[Annotated[str, AfterValidator(lambda v: _month(v))]] = None
    sort: Literal["expiry", "start", "name", "client", "amount", "created", "number"] = "expiry"
    order: Order = "asc"


class CalendarQ(BaseModel):
    month: Annotated[str, AfterValidator(_month)]


class TermListQ(_Page):
    q: Optional[Q] = None
    clientId: Optional[Uuid] = None
    serviceId: Optional[Uuid] = None
    status: Optional[Literal["current", "renewed", "cancelled"]] = None
    sort: Literal["start", "end", "amount", "client", "number"] = "end"
    order: Order = "desc"


class RenewalPaymentListQ(_Page):
    q: Optional[Q] = None
    clientId: Optional[Uuid] = None
    serviceId: Optional[Uuid] = None
    status: Optional[PayStatus] = None
    method: Optional[PayMethod] = None
    from_: Optional[IsoDate] = Field(None, alias="from")
    to: Optional[IsoDate] = None
    sort: Literal["date", "amount", "created", "client", "number"] = "date"
    order: Order = "desc"


class ServiceCategoriesQ(BaseModel):
    includeInactive: Literal["true", "false"] = "false"


class ClientNotificationsQ(_Page):
    q: Optional[Q] = None
    channel: Literal["email", "push", "in_app"] = "email"
    audience: Optional[Literal["client", "internal"]] = None
    clientId: Optional[Uuid] = None
    serviceId: Optional[Uuid] = None
    status: Optional[Literal["pending", "processing", "sent", "failed", "cancelled", "skipped"]] = None
    sort: Literal["created", "status", "client", "number"] = "created"
    order: Order = "desc"


class DashboardQ(BaseModel):
    clientId: Optional[Uuid] = None
    categoryId: Optional[Uuid] = None
    assignedUserId: Optional[Uuid] = None
    status: Optional[ServiceStatus] = None
    from_: Optional[IsoDate] = Field(None, alias="from")
    to: Optional[IsoDate] = None


class ClientReportQ(BaseModel):
    format: Literal["json", "csv"] = "json"
    from_: Optional[IsoDate] = Field(None, alias="from")
    to: Optional[IsoDate] = None
    clientId: Optional[Uuid] = None
    categoryId: Optional[Uuid] = None
    assignedUserId: Optional[Uuid] = None
    currency: Optional[Currency] = None
