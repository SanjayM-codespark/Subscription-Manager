"""Request models for Invoice Management."""
from __future__ import annotations

import re
from typing import Annotated, Literal, Optional

from pydantic import BaseModel, BeforeValidator, ConfigDict, Field, StringConstraints, model_validator

from app.utils.validation import Email, IsoDate, Money, Uuid, invalid
from app.utils.pagination import PageQ


def T(n: int):
    return Annotated[str, StringConstraints(strip_whitespace=True, max_length=n)]


def _empty_to_none(v):
    return None if isinstance(v, str) and not v.strip() else v


def _rate(v):
    s = str(v).strip() if not isinstance(v, bool) else ""
    if not re.fullmatch(r"\d{1,3}(\.\d{1,2})?", s) or float(s) > 100:
        raise ValueError("Enter a tax rate from 0 to 100, with up to 2 decimals")
    return s


def _qty(v):
    s = str(v).strip() if not isinstance(v, bool) else ""
    if not re.fullmatch(r"\d{1,8}(\.\d{1,2})?", s) or float(s) <= 0:
        raise ValueError("Enter a quantity greater than 0, with up to 2 decimals")
    return s


Rate = Annotated[str, BeforeValidator(_rate)]
Qty = Annotated[str, BeforeValidator(_qty)]
Opt = lambda n: Annotated[Optional[T(n)], BeforeValidator(_empty_to_none)]  # noqa: E731
OptDate = Annotated[Optional[IsoDate], BeforeValidator(_empty_to_none)]
InvoiceType = Literal["tax_invoice", "invoice", "proforma"]
PayMethod = Literal["bank_transfer", "duitnow", "fpx", "upi", "cash", "cheque", "card", "other"]


class ItemIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    termId: Optional[Uuid] = None
    billingScheduleId: Optional[Uuid] = None
    description: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=250)]
    category: Opt(100) = None
    reference: Opt(250) = None
    periodStart: OptDate = None
    periodEnd: OptDate = None
    renewalDate: OptDate = None
    quantity: Qty = "1"
    unitPrice: Money
    discount: Money = "0"
    taxRate: Rate = "0"

    @model_validator(mode="after")
    def _period(self):
        if self.periodStart and self.periodEnd and self.periodEnd < self.periodStart:
            invalid("periodEnd", "The period cannot end before it starts")
        return self


class InvoiceCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    clientId: Uuid
    termIds: Annotated[list[Uuid], Field(max_length=100)] = []
    items: Annotated[list[ItemIn], Field(max_length=200)] = []
    invoiceType: InvoiceType = "tax_invoice"
    invoiceDate: OptDate = None
    dueDate: OptDate = None
    supplyType: Optional[Literal["intra", "inter"]] = None
    placeOfSupply: Opt(100) = None
    notes: Opt(4000) = None
    paymentTerms: Opt(4000) = None
    termsConditions: Opt(8000) = None
    issue: bool = False


class InvoicePatch(BaseModel):
    model_config = ConfigDict(extra="forbid")
    items: Optional[Annotated[list[ItemIn], Field(min_length=1, max_length=200)]] = None
    invoiceType: Optional[InvoiceType] = None
    invoiceDate: Optional[IsoDate] = None
    dueDate: Optional[IsoDate] = None
    supplyType: Optional[Literal["intra", "inter"]] = None
    placeOfSupply: Opt(100) = None
    notes: Opt(4000) = None
    paymentTerms: Opt(4000) = None
    termsConditions: Opt(8000) = None


class InvoiceListQ(PageQ):
    q: Optional[T(100)] = None
    status: Optional[Literal["draft", "issued", "partially_paid", "paid", "cancelled", "overdue", "unpaid"]] = None
    clientId: Optional[Uuid] = None
    serviceId: Optional[Uuid] = None
    from_: OptDate = Field(None, alias="from")
    to: OptDate = None
    dueFrom: OptDate = None
    dueTo: OptDate = None
    sort: Literal["number", "invoiceNumber", "date", "due", "amount", "paid", "balance", "client", "created", "status"] = "number"
    order: Literal["asc", "desc"] = "desc"


class BillableQ(BaseModel):
    clientId: Uuid


class CancelBody(BaseModel):
    reason: Annotated[str, StringConstraints(strip_whitespace=True, min_length=3, max_length=500)]


class SendBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    recipients: Optional[Annotated[list[Email], Field(min_length=1, max_length=20)]] = None


class PaymentBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    paymentDate: IsoDate
    amount: Money
    method: PayMethod
    transactionRef: Opt(200) = None
    notes: Opt(2000) = None
    sendReceipt: bool = False


class AllocationIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    invoiceId: Uuid
    amount: Money


class ClientPaymentBody(PaymentBody):
    clientId: Uuid
    currency: Optional[Annotated[str, StringConstraints(pattern=r"^[A-Z]{3}$")]] = None
    allocations: Optional[Annotated[list[AllocationIn], Field(max_length=200)]] = None


class ClientPaymentListQ(PageQ):
    q: Optional[T(100)] = None
    clientId: Optional[Uuid] = None


class ClientQ(BaseModel):
    clientId: Uuid


class FromTermBody(BaseModel):
    issue: bool = False


class PdfQ(BaseModel):
    disposition: Literal["inline", "attachment"] = "inline"


_PREFIX = re.compile(r"^[A-Za-z0-9/_-]{1,12}$")


def _prefix(v):
    v = str(v).strip()
    if not _PREFIX.match(v):
        raise ValueError("Use 1 to 12 letters, digits, '-', '_' or '/'")
    return v


class SettingsBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    companyName: Opt(200) = None
    address: Opt(500) = None
    city: Opt(100) = None
    state: Opt(100) = None
    stateCode: Opt(10) = None
    postalCode: Opt(20) = None
    country: Opt(100) = None
    phone: Opt(40) = None
    email: Annotated[Optional[Email], BeforeValidator(_empty_to_none)] = None
    website: Opt(200) = None
    gstin: Annotated[Optional[Annotated[str, StringConstraints(strip_whitespace=True, to_upper=True, pattern=r"^[0-9A-Z]{15}$")]],
                     BeforeValidator(_empty_to_none)] = None
    pan: Annotated[Optional[Annotated[str, StringConstraints(strip_whitespace=True, to_upper=True, pattern=r"^[A-Z]{5}[0-9]{4}[A-Z]$")]],
                   BeforeValidator(_empty_to_none)] = None
    signatoryName: Opt(120) = None
    signatoryTitle: Opt(120) = None
    numberPrefix: Annotated[str, BeforeValidator(_prefix)] = "INV"
    numberPadding: Annotated[int, Field(ge=1, le=8)] = 4
    numberReset: Literal["yearly", "never"] = "yearly"
    defaultDueDays: Annotated[int, Field(ge=0, le=365)] = 15
    taxMode: Literal["gst", "simple", "none"] = "gst"
    taxLabel: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=30)] = "Tax"
    defaultTaxRate: Rate = "18"
    paymentTerms: Opt(4000) = None
    bankDetails: Opt(2000) = None
    termsConditions: Opt(8000) = None
    footerNote: Opt(300) = None
    autoInvoice: Literal["off", "draft", "issue"] = "off"
    autoInvoiceDays: Annotated[int, Field(ge=0, le=365)] = 30
    attachToReminders: bool = True
