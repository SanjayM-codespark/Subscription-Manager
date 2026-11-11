"""Wording for reminders about the services sold to clients (services/client-email-templates.js)."""
from __future__ import annotations

import re
from datetime import date
from decimal import Decimal

from app.services import runtime_settings as rs
from app.notifications.email_templates import esc


def long_date(d) -> str:
    x = date.fromisoformat(str(d)[:10])
    return f"{x.day} {x.strftime('%B %Y')}"


_SYMBOLS = {"USD": "$", "EUR": "€", "GBP": "£", "JPY": "¥", "INR": "₹", "AUD": "A$", "CAD": "CA$", "NZD": "NZ$", "HKD": "HK$",
            "KRW": "₩", "VND": "₫", "PHP": "₱"}


def _indian_group(int_part: str) -> str:
    if len(int_part) <= 3:
        return int_part
    head, tail = int_part[:-3], int_part[-3:]
    head = re.sub(r"(\d)(?=(\d\d)+$)", r"\1,", head)
    return f"{head},{tail}"


def format_amount(amount, currency) -> str:
    try:
        val = Decimal(str(amount)).quantize(Decimal("0.01"))
        neg = val < 0
        whole, frac = f"{abs(val):.2f}".split(".")
        grouped = _indian_group(whole) if currency == "INR" else f"{int(whole):,}"
        sym = _SYMBOLS.get(currency)
        body = f"{grouped}.{frac}"
        text = f"{sym}{body}" if sym else f"{currency} {body}"
        return f"-{text}" if neg else text
    except Exception:
        return f"{amount} {currency}"


def offset_label(days: int) -> str:
    """'30 days before expiry' / 'On the expiry date' / '3 days after expiry'."""
    if days == 0:
        return "On the expiry date"
    if days > 0:
        return f"{days} day{'' if days == 1 else 's'} before expiry"
    return f"{-days} day{'' if days == -1 else 's'} after expiry"


def _timing(days: int):
    if days == 0:
        return {"phrase": "is due for renewal today", "tag": "Renewal due today"}
    if days < 0:
        return {"phrase": "has passed its renewal date and is now overdue", "tag": "Renewal overdue"}
    return {"phrase": "is approaching its renewal date", "tag": "Renewal Reminder"}


def _detail_lines(c: dict) -> list[str]:
    return [f"Client: {c['clientName']}", f"Service: {c['serviceName']}",
            *([f"Domain: {c['domain']}"] if c.get("domain") else []),
            f"Expiry Date: {long_date(c['expiry'])}", f"Renewal Amount: {format_amount(c['amount'], c['currency'])}"]


def _values(c: dict) -> dict:
    t = _timing(c["days"])
    return {
        "client": c["clientName"], "service": c["serviceName"], "domain": c.get("domain") or "", "expiry_date": long_date(c["expiry"]),
        "amount": format_amount(c["amount"], c["currency"]), "days": str(c["days"]), "timing_phrase": t["phrase"], "tag": t["tag"],
        "signature": c.get("signature") or "Our Software Solutions Team", "assigned": c.get("assignedName") or "Not assigned",
        "client_email": c.get("clientEmail") or "",
    }


def client_reminder(c: dict, content=None) -> dict:
    """Email to the client's own contacts (wording: System configuration > Reminder emails)."""
    from app.services import email_content
    k = (content or email_content.get_content())["client"]
    v = {**_values(c), "details": "\n".join(f"- {l}" for l in _detail_lines(c))}
    return {"subject": email_content.fill(k["subject"], v), "text": email_content.fill(k["body"], v)}


def internal_reminder(c: dict, content=None) -> dict:
    """Email to our own team: who to follow up with, and how."""
    from app.services import email_content
    k = (content or email_content.get_content())["internal"]
    d = c["days"]
    lines = [*[f"- {l}" for l in _detail_lines(c) if not l.startswith("Domain")],
             *([f"- Domain: {c['domain']}"] if c.get("domain") else []),
             f"- Assigned Employee: {c.get('assignedName') or 'Not assigned'}", f"- Client Email: {c['clientEmail']}"]
    v = {**_values(c), "details": "\n".join(lines),
         "headline": "A client renewal is overdue." if d < 0 else "A client renewal is due today." if d == 0 else "A client renewal is approaching.",
         "internal_tag": "Overdue Client Renewal" if d < 0 else "Client Renewal Due Today" if d == 0 else "Upcoming Client Renewal"}
    return {"subject": email_content.fill(k["subject"], v), "text": email_content.fill(k["body"], v), "tag": _timing(d)["tag"], "path": c.get("path")}


def text_to_html(subject: str, text: str, cta=None) -> str:
    """Wraps stored plain text in the branded email shell. Lines starting with '- ' become a list."""
    blocks = re.split(r"\n{2,}", str(text))
    parts = []
    for b in blocks:
        lines = b.split("\n")
        if lines and all(l.startswith("- ") for l in lines):
            parts.append('<ul style="color:#374151;padding-left:18px">' + "".join(f"<li>{esc(l[2:])}</li>" for l in lines) + "</ul>")
        else:
            parts.append('<p style="color:#374151;margin:0 0 12px">' + "<br>".join(esc(l) for l in lines) + "</p>")
    button = (f'<p style="margin:24px 0"><a href="{esc(cta["url"])}" style="background:#D71920;color:#fff;padding:10px 18px;'
              f'border-radius:6px;text-decoration:none">{esc(cta["label"])}</a></p>') if cta else ""
    return (
        '<!doctype html><html><body style="font-family:Montserrat,Arial,sans-serif;background:#f4f6f8;padding:24px">\n'
        '<div style="max-width:560px;margin:auto;background:#fff;border-radius:8px;padding:24px">\n'
        f'<h2 style="margin-top:0;color:#1f2937;font-size:18px">{esc(subject)}</h2>{"".join(parts)}{button}\n'
        "</div></body></html>"
    )


def app_link(path: str) -> str:
    return f"{rs.get('APP_URL')}{path}"
