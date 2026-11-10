"""Verifies the SMTP settings by connecting and authenticating. Sends nothing.  python -m app.cli.check_smtp"""
import smtplib
import sys

from app.core.config import env

if __name__ == "__main__":
    if not env.SMTP_HOST:
        print("SMTP_HOST is not set in .env", file=sys.stderr)
        sys.exit(1)
    try:
        s = smtplib.SMTP_SSL(env.SMTP_HOST, env.SMTP_PORT, timeout=10) if env.SMTP_PORT == 465 else smtplib.SMTP(env.SMTP_HOST, env.SMTP_PORT, timeout=10)
        if env.SMTP_PORT != 465:
            s.starttls()
        if env.SMTP_USER:
            s.login(env.SMTP_USER, env.SMTP_PASS or "")
        s.quit()
        print(f"SMTP OK: connected to {env.SMTP_HOST}:{env.SMTP_PORT} and authenticated. From: {env.MAIL_FROM}")
    except Exception as e:  # noqa: BLE001
        print(f"SMTP FAILED: {e}", file=sys.stderr)
        sys.exit(1)
