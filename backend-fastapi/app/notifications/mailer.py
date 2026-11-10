from __future__ import annotations

import smtplib
from email.message import EmailMessage
from email.utils import make_msgid
from typing import Any

from app.core.config import env
from app.core.logging import logger

# In tests every message lands here instead of leaving the process.
outbox: list[dict] = []


def send_mail(*, to: str, subject: str, html: str, text: str) -> dict[str, Any]:
    """Returns provider info; raises on failure so callers (the worker) can retry."""
    if env.NODE_ENV == "test":
        outbox.append({"to": to, "subject": subject, "html": html, "text": text})
        return {"provider": "test"}
    if not env.SMTP_HOST:
        logger.warning("SMTP not configured: email NOT sent (logged only) to=%s subject=%s", to, subject)
        return {"provider": "log-only", "delivered": False}
    msg = EmailMessage()
    msg["From"] = env.MAIL_FROM
    msg["To"] = to
    msg["Subject"] = subject
    msg["Message-ID"] = make_msgid()
    msg.set_content(text)
    msg.add_alternative(html, subtype="html")
    if env.SMTP_PORT == 465:
        server: smtplib.SMTP = smtplib.SMTP_SSL(env.SMTP_HOST, env.SMTP_PORT, timeout=15)
    else:
        server = smtplib.SMTP(env.SMTP_HOST, env.SMTP_PORT, timeout=15)
    try:
        if env.SMTP_PORT != 465:
            try:
                server.starttls()
            except smtplib.SMTPNotSupportedError:
                pass
        if env.SMTP_USER:
            server.login(env.SMTP_USER, env.SMTP_PASS or "")
        server.send_message(msg)
    finally:
        try:
            server.quit()
        except Exception:
            pass
    return {"provider": "smtp", "messageId": msg["Message-ID"], "delivered": True}
