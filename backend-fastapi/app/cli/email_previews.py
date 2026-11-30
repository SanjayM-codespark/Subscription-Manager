"""Renders every email with sample data into ../email-previews so they can be opened in a browser.

    python -m app.cli.email_previews                       # text wordmark in the header
    python -m app.cli.email_previews --logo https://example.com/logo.png

Open email-previews/index.html: each email is shown at desktop (620 px) and phone (375 px) width, and the script
reports any {placeholder} that was left unrendered. Branding values below are samples, not your real ones.
"""
import re
import sys
import time
from pathlib import Path

from app.services import runtime_settings as rs

OUT = Path(__file__).resolve().parents[3] / "email-previews"
PLACEHOLDER = re.compile(r"\{\{|\}\}|\{[A-Za-z_]+\}")


def _sample_branding(logo: str) -> None:
    # fill the settings cache instead of the database, and never let it expire during this run
    rs._cache = {"EMAIL_COMPANY_NAME": "Spider India (sample)", "EMAIL_ADDRESS": "123 Sample Street, Chennai 600001, India\nsupport@example.com | +91 98765 43210",
                 "APP_URL": "https://spidercrm.in/subscriptionmanagement", }
    from app.services import email_logo
    email_logo._preview_url = logo or None
    rs._cache_at = time.monotonic() + 10 ** 9


def build() -> dict[str, dict]:
    from app.notifications import email_templates as t
    from app.notifications.client_email_templates import client_reminder, internal_reminder, text_to_html
    from app.services import email_content, onboarding

    out = {
        "verify-email": t.verify_email("Asha", "tok_sample"),
        "reset-password": t.reset_password("Asha", "tok_sample"),
        "invitation": t.invitation("Ravi Kumar", "Northwind Digital", "manager", "tok_sample"),
        "renewal-reminder": t.reminder("Company domain expires in 7 days", "Company domain (Namecheap) expires on 2026-11-30.", "/renewals/3f2a9c1e"),
        "paid-and-activated": t.paid_and_activated("Asha", plan="Business", amount="₹1,499.00", interval="year", periodEnd="2027-11-30", verifyToken="tok_sample"),
        "payment-receipt": t.payment_receipt("Asha", plan="Business", amount="₹1,499.00", interval="year", periodEnd="2027-11-30"),
        "subscription-renewed": t.payment_receipt("Asha", plan="Business", amount="₹1,499.00", interval="year", periodEnd="2028-11-30", renewal=True),
        "payment-failed": t.payment_failed("Asha", plan="Business", amount="₹1,499.00", reason="the card was declined"),
        "subscription-expiring": t.subscription_expiring("Asha", plan="Business", periodEnd="2026-11-30", days=7),
        "subscription-expired": t.subscription_expired("Asha", plan="Business"),
        "subscription-cancelled": t.subscription_cancelled("Asha", plan="Business", periodEnd="2026-11-30"),
    }
    content = onboarding.get_content.__globals__["deepcopy"](onboarding.DEFAULTS)
    content["welcome"]["closing"] = "Questions? Just reply to this email."
    out["welcome"] = t.welcome("Asha", plan="Business", company_workspaces=True, content=content)

    c = {"clientName": "Globex Traders", "serviceName": "globextraders.in", "domain": "globextraders.in", "expiry": "2026-11-30", "amount": "1060.82",
         "currency": "INR", "days": 7, "signature": "Northwind Digital", "assignedName": "Asha", "clientEmail": "hank@globextraders.example", "path": "/app/business/clients/1"}
    for key, build_one, cta in (("client-renewal", client_reminder, None), ("internal-renewal", internal_reminder, {"label": "Open client", "url": t.link("/app/business/clients/1")})):
        m = build_one(c, content=email_content.DEFAULTS)
        out[key] = {"subject": m["subject"], "text": m["text"], "html": text_to_html(m["subject"], m["text"], cta)}
    return out


def main() -> int:
    logo = sys.argv[sys.argv.index("--logo") + 1] if "--logo" in sys.argv else ""
    _sample_branding(logo)
    OUT.mkdir(exist_ok=True)
    mails, problems = build(), []
    for name, m in mails.items():
        (OUT / f"{name}.html").write_text(m["html"], encoding="utf-8")
        for part in ("subject", "html", "text"):
            left = PLACEHOLDER.findall(m[part])
            if left:
                problems.append(f"{name} ({part}): unrendered {sorted(set(left))}")
    cards = "".join(
        f'<section><h2>{n} <small>{mails[n]["subject"]}</small></h2><div class="row">'
        f'<iframe src="{n}.html" width="620" height="900" title="{n} desktop"></iframe>'
        f'<iframe src="{n}.html" width="375" height="900" title="{n} mobile"></iframe></div></section>' for n in mails)
    (OUT / "index.html").write_text(
        '<!doctype html><meta charset="utf-8"><title>Email previews</title><style>body{font:14px system-ui;margin:24px;background:#e5e7eb}'
        'h2{margin:32px 0 8px}small{color:#6b7280;font-weight:400}.row{display:flex;gap:24px;align-items:flex-start;flex-wrap:wrap}'
        'iframe{border:1px solid #cbd5e1;background:#fff}</style><h1>Email previews</h1>' + cards, encoding="utf-8")
    print(f"{len(mails)} emails written to {OUT}")
    for p in problems:
        print("PROBLEM:", p, file=sys.stderr)
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
