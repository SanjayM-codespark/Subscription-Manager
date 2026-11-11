"""Verifies the SMTP settings by connecting and authenticating. Sends nothing.  python -m app.cli.check_smtp
Uses the settings saved in System configuration, else the SMTP_* values in .env."""
import sys

from app.notifications.mailer import check_smtp

if __name__ == "__main__":
    try:
        r = check_smtp()
        print(f"SMTP OK: connected to {r['host']}:{r['port']} and authenticated. From: {r['from']}")
    except Exception as e:  # noqa: BLE001
        print(f"SMTP FAILED: {e}", file=sys.stderr)
        sys.exit(1)
