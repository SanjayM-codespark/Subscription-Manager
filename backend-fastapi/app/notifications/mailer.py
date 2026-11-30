from __future__ import annotations

import smtplib
from email.message import EmailMessage
from email.utils import make_msgid
from typing import Any, Optional

from app.core.config import env
from app.core.logging import logger
from app.services import runtime_settings as rs

# In tests every message lands here instead of leaving the process.
outbox: list[dict] = []


def _connect(host: str, port: int, user, password, timeout: int):
    server: smtplib.SMTP = smtplib.SMTP_SSL(host, port, timeout=timeout) if port == 465 else smtplib.SMTP(host, port, timeout=timeout)
    try:
        if port != 465:
            try:
                server.starttls()
            except smtplib.SMTPNotSupportedError:
                pass
        if user:
            server.login(user, password or "")
    except Exception:
        try:
            server.quit()
        except Exception:
            pass
        raise
    return server


def check_smtp() -> dict:
    """Connects and authenticates with the SMTP settings in force (saved in the admin screen, else .env). Sends nothing."""
    host, port = rs.get("SMTP_HOST"), int(rs.get("SMTP_PORT") or 587)
    if not host:
        raise ValueError("SMTP host is not set")
    _connect(host, port, rs.get("SMTP_USER"), rs.get("SMTP_PASS"), 10).quit()
    return {"host": host, "port": port, "from": rs.get("MAIL_FROM")}


def send_mail(*, to: str, subject: str, html: str, text: str, attachments: Optional[list[dict]] = None) -> dict[str, Any]:
    """Returns provider info; raises on failure so callers (the worker) can retry.
    attachments: [{'filename', 'content' (bytes), 'mime' (e.g. 'application/pdf')}]."""
    if env.NODE_ENV == "test":
        outbox.append({"to": to, "subject": subject, "html": html, "text": text, "attachments": attachments or []})
        return {"provider": "test"}
    host = rs.get("SMTP_HOST")
    if not host:
        logger.warning("SMTP not configured: email NOT sent (logged only) to=%s subject=%s", to, subject)
        return {"provider": "log-only", "delivered": False}
    msg = EmailMessage()
    msg["From"] = rs.get("MAIL_FROM")
    msg["To"] = to
    msg["Subject"] = subject
    msg["Message-ID"] = make_msgid()
    msg.set_content(text)
    msg.add_alternative(html, subtype="html")
    for a in attachments or []:
        maintype, _, subtype = (a.get("mime") or "application/octet-stream").partition("/")
        msg.add_attachment(a["content"], maintype=maintype, subtype=subtype or "octet-stream", filename=a["filename"])
    server = _connect(host, int(rs.get("SMTP_PORT") or 587), rs.get("SMTP_USER"), rs.get("SMTP_PASS"), 15)
    try:
        server.send_message(msg)
    finally:
        try:
            server.quit()
        except Exception:
            pass
    return {"provider": "smtp", "messageId": msg["Message-ID"], "delivered": True}
