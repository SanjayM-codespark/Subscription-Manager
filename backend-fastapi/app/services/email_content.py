"""Renewal-due reminder emails whose wording platform admins edit (system_settings key 'reminder_emails').

Four emails:
  reminder  - to the workspace's own people about their own renewals (email channel of the reminder schedule)
  client    - to a client's contacts about a service we sold them
  internal  - to our own team about a client's service
  invoice   - to a client's contacts with the invoice PDF attached (renewal reminders that carry the invoice, and
              invoices staff email from Invoice Management)
Placeholders such as {renewal} are replaced when the mail is built; unknown {words} are left as written.
"""
from __future__ import annotations

import re
from copy import deepcopy
from typing import Optional

from app.database.session import pool

KEY = "reminder_emails"

PLACEHOLDERS = {
    "reminder": {
        "{renewal}": "name of the renewal", "{vendor}": "vendor (empty if none)", "{vendor_part}": "' (Vendor)' or nothing",
        "{expiry_date}": "expiry date, e.g. 2026-11-30", "{days}": "days left (0 = today)", "{when}": "'expires today' / 'expires in 7 days'",
        "{expiry_phrase}": "'expires today (date)' / 'expires on date'", "{workspace}": "workspace name", "{name}": "recipient's name",
    },
    "client": {
        "{client}": "client company", "{service}": "service name", "{domain}": "domain (empty if none)", "{expiry_date}": "expiry date, e.g. 30 November 2026",
        "{amount}": "renewal amount with currency", "{days}": "days left (negative = overdue)", "{timing_phrase}": "'is approaching its renewal date' / 'is due for renewal today' / 'has passed its renewal date and is now overdue'",
        "{tag}": "'Renewal Reminder' / 'Renewal due today' / 'Renewal overdue'", "{details}": "bullet list: client, service, domain, expiry, amount", "{signature}": "sender signature from Settings",
    },
    "internal": {
        "{client}": "client company", "{service}": "service name", "{domain}": "domain (empty if none)", "{expiry_date}": "expiry date, e.g. 30 November 2026",
        "{amount}": "renewal amount with currency", "{days}": "days left (negative = overdue)", "{assigned}": "assigned employee", "{client_email}": "client's primary email",
        "{headline}": "'A client renewal is approaching.' / '... is due today.' / '... is overdue.'", "{internal_tag}": "'Upcoming Client Renewal' / 'Client Renewal Due Today' / 'Overdue Client Renewal'",
        "{details}": "bullet list: client, service, expiry, amount, domain, assigned employee, client email",
    },
    "invoice": {
        "{customer}": "client company", "{contact_person}": "client's contact person", "{company}": "our company name (invoice settings)",
        "{service}": "service on the invoice ('... and 2 more' for several)", "{renewal_date}": "renewal date, e.g. 30 November 2026",
        "{invoice_number}": "invoice number, e.g. INV-2026-0001", "{invoice_date}": "invoice date", "{due_date}": "due date",
        "{amount}": "invoice total with currency", "{balance}": "balance due with currency", "{payment_status}": "'Unpaid' / 'Partially paid' / 'Paid' / 'Overdue'",
        "{timing_phrase}": "'is approaching its renewal date' / 'is due for renewal today' / 'has passed its renewal date and is now overdue'",
        "{details}": "bullet list: customer, service, renewal date, invoice number, dates, amount, balance, payment status",
        "{payment_instructions}": "payment terms and bank details from the invoice settings", "{company_contact}": "our phone | email | website",
        "{signature}": "sender signature from Settings",
    },
}

DEFAULTS = {
    "reminder": {
        "subject": "{renewal} {when}",
        "body": "{renewal}{vendor_part} {expiry_phrase}.",
        "button": "View renewal",
    },
    "client": {
        "subject": "{tag} - {client} - {service}",
        "body": ("Dear {client} Team,\n\nThis is a friendly reminder that your {service} service {timing_phrase}.\n\nService Details:\n\n{details}\n\n"
                 "Please contact our team to proceed with the renewal.\n\nThank you for choosing our services.\n\nRegards,\n{signature}"),
    },
    "internal": {
        "subject": "{internal_tag} - {client} - {service}",
        "body": "{headline}\n\n{details}\n\nPlease follow up with the client regarding the renewal.",
    },
    "invoice": {
        "subject": "Renewal Reminder – {service} – Invoice {invoice_number}",
        "body": ("Dear {customer} Team,\n\nThis is a reminder that your {service} service {timing_phrase}. Please find invoice {invoice_number} "
                 "attached to this email.\n\nInvoice Details:\n\n{details}\n\nPayment Instructions:\n{payment_instructions}\n\n"
                 "If you have already paid, please ignore this reminder.\n\nRegards,\n{signature}\n{company}\n{company_contact}"),
    },
}

SAMPLES = {
    "reminder": {"renewal": "Company domain", "vendor": "Namecheap", "vendor_part": " (Namecheap)", "expiry_date": "2026-11-30", "days": "7", "when": "expires in 7 days",
                 "expiry_phrase": "expires on 2026-11-30", "workspace": "Northwind Digital", "name": "Asha"},
    "client": {"client": "Globex Traders", "service": "globextraders.in", "domain": "globextraders.in", "expiry_date": "30 November 2026", "amount": "₹1,060.82", "days": "7",
               "timing_phrase": "is approaching its renewal date", "tag": "Renewal Reminder", "signature": "Northwind Digital",
               "details": "- Client: Globex Traders\n- Service: globextraders.in\n- Domain: globextraders.in\n- Expiry Date: 30 November 2026\n- Renewal Amount: ₹1,060.82"},
    "internal": {"client": "Globex Traders", "service": "globextraders.in", "domain": "globextraders.in", "expiry_date": "30 November 2026", "amount": "₹1,060.82", "days": "7",
                 "assigned": "Asha", "client_email": "hank@globextraders.example", "headline": "A client renewal is approaching.", "internal_tag": "Upcoming Client Renewal",
                 "details": "- Client: Globex Traders\n- Service: globextraders.in\n- Expiry Date: 30 November 2026\n- Renewal Amount: ₹1,060.82\n- Domain: globextraders.in\n- Assigned Employee: Asha\n- Client Email: hank@globextraders.example"},
    "invoice": {"customer": "Globex Traders", "contact_person": "Hank", "company": "Northwind Digital", "service": "globextraders.in",
                "renewal_date": "30 November 2026", "invoice_number": "INV-2026-0001", "invoice_date": "16 November 2026", "due_date": "30 November 2026",
                "amount": "₹1,180.00", "balance": "₹1,180.00", "payment_status": "Unpaid", "timing_phrase": "is approaching its renewal date",
                "details": "- Customer: Globex Traders\n- Service: globextraders.in\n- Renewal Date: 30 November 2026\n- Invoice Number: INV-2026-0001\n- Invoice Date: 16 November 2026\n- Due Date: 30 November 2026\n- Invoice Amount: ₹1,180.00\n- Balance Due: ₹1,180.00\n- Payment Status: Unpaid",
                "payment_instructions": "Payment due within 15 days.\nBank details:\nHDFC Bank, A/c 0000000000, IFSC HDFC0000000",
                "company_contact": "+91 98765 43210 | accounts@northwind.example | northwind.example", "signature": "Northwind Digital"},
}


def get_content(db=None) -> dict:
    """Saved wording over the defaults (a missing or damaged part falls back to the default)."""
    db = db or pool
    rows = db.query("SELECT value FROM system_settings WHERE key = $1", [KEY]).rows
    saved = (rows[0]["value"] if rows else None) or {}
    out = deepcopy(DEFAULTS)
    for kind, fields in out.items():
        for k in fields:
            v = (saved.get(kind) or {}).get(k)
            if isinstance(v, str) and v.strip():
                fields[k] = v
    return out


def fill(text: str, values: dict) -> str:
    """Replaces {key} for known keys only, so stray braces in admin text stay as typed."""
    def repl(m):
        k = m.group(1)
        if k not in values:
            return m.group(0)
        return "" if values[k] is None else str(values[k])
    return re.sub(r"\{(\w+)\}", repl, text or "")


def preview(kind: str, content: dict) -> dict:
    v = SAMPLES[kind]
    out = {"subject": fill(content["subject"], v), "body": fill(content["body"], v)}
    if kind == "reminder":
        out["button"] = content.get("button", "")
    return out
