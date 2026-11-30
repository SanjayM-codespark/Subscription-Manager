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
    """Wraps stored plain text in the branded email shell. Lines starting with '- ' become a list; when every line reads
    "Label: value" (the service details) they become a details panel instead."""
    from app.notifications import email_layout as L
    blocks = re.split(r"\n{2,}", str(text).strip())
    parts, first = [], ""
    for b in blocks:
        lines = b.split("\n")
        if lines and all(l.startswith("- ") for l in lines):
            items = [l[2:] for l in lines]
            pairs = [i.split(": ", 1) for i in items]
            if all(len(x) == 2 and x[0].strip() for x in pairs):
                parts.append(L.details_table([(k.strip(), v.strip()) for k, v in pairs]))
            else:
                parts.append(L.bullet_list([esc(i) for i in items]))
        else:
            parts.append(L.paragraph("<br>".join(esc(l) for l in lines)))
            first = first or b
    # staff (who get a button into the app) are told why; a client's mail is a reminder sent on the company's behalf
    reason = (f"You are receiving this email because you are a member of the {L.brand_name()} team." if cta
              else f"This is a renewal reminder sent to you by {L.brand_name()}. If it reached you by mistake, please let us know.")
    return L.render(subject, "".join(parts), cta, preheader=first or subject, reason=reason)


def app_link(path: str) -> str:
    return f"{rs.get('APP_URL')}{path}"
