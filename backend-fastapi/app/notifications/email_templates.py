from __future__ import annotations

from datetime import date, datetime, timezone

from app.services import runtime_settings as rs

from app.notifications import email_layout as L
from app.notifications.email_layout import esc  # noqa: F401  (client_email_templates imports esc from here)


def _layout(title: str, body_html: str, cta, *, preheader: str = "", reason: str = "") -> str:
    return L.render(title, body_html, cta, preheader=preheader, reason=reason)


def _build(subject: str, paragraphs: list[str], cta=None, steps: list[str] | None = None, *, reason: str = "", closing: str = "") -> dict:
    """`closing` is an optional last paragraph shown after the steps and before the button (the welcome email's sign-off)."""
    body = "".join(L.paragraph(esc(p)) for p in paragraphs)
    if steps:
        body += L.ordered_list([esc(x) for x in steps])
    if closing:
        body += L.paragraph(esc(closing))
    text_steps = "\n".join(f"{i}. {x}" for i, x in enumerate(steps, 1)) if steps else ""
    return {
        "subject": subject,
        "html": _layout(subject, body, cta, preheader=paragraphs[0] if paragraphs else "", reason=reason),
        "text": "\n\n".join([p for p in [*paragraphs, text_steps, f'{cta["label"]}: {cta["url"]}' if cta else ""] if p]),
    }


def link(path: str) -> str:
    return f"{rs.get('APP_URL')}{path}"


def verify_email(name, token):
    return _build("Verify your email", [f"Hi {name}, confirm your email address to finish setting up your account."],
                  {"label": "Verify email", "url": link(f"/verify-email?token={token}")},
                  reason="You received this email because this address was used to create an account. If that was not you, you can ignore it.")


def reset_password(name, token):
    return _build(
        "Reset your password",
        [f"Hi {name}, we received a request to reset your password. This link expires in 1 hour and can be used once. If you did not ask for it, ignore this email."],
        {"label": "Reset password", "url": link(f"/reset-password?token={token}")},
        reason="You received this email because a password reset was requested for this address. If that was not you, you can ignore it and your password stays the same.")


def invitation(inviter, workspace, role, token):
    return _build(f"You are invited to {workspace}",
                  [f'{inviter} invited you to join "{workspace}" as {role}. The invitation expires in 7 days.'],
                  {"label": "Accept invitation", "url": link(f"/accept-invitation?token={token}")},
                  reason="You received this email because someone invited this address to join a workspace. If you were not expecting it, you can ignore it.")


def _app_path(path: str) -> str:
    """Notification links are stored relative to the signed-in app ("/renewals/<id>"; the web app adds "/app" itself),
    so an email needs the "/app" prefix to open the right page."""
    p = path or "/"
    if p == "/app" or p.startswith("/app/"):
        return p
    return "/app" + ("" if p == "/" else p if p.startswith("/") else "/" + p)


def reminder(title, body, path, button="View renewal"):
    return _build(title, [body], {"label": button, "url": link(_app_path(path))})


# ---------------------------------------------------------------- subscriptions and payments
def _day(d) -> str:
    if isinstance(d, str):
        d = datetime.fromisoformat(d.replace("Z", "+00:00")) if "T" in d else date.fromisoformat(d[:10])
    if isinstance(d, datetime):
        d = (d if d.tzinfo else d.replace(tzinfo=timezone.utc)).astimezone(timezone.utc)
    return f"{d.day} {d.strftime('%B %Y')}"


def _plan_line(plan, amount, interval) -> str:
    return f"{plan} plan, billed {'yearly' if interval == 'year' else 'monthly'} ({amount})"


def paid_and_activated(name, *, plan, amount, interval, periodEnd, verifyToken):
    return _build("Payment received: verify your email to get started", [
        f"Hi {name}, thank you. We received your payment for the {_plan_line(plan, amount, interval)}.",
        f"Your subscription runs until {_day(periodEnd)}. Confirm your email address to finish setting up your account, then sign in.",
    ], {"label": "Verify email", "url": link(f"/verify-email?token={verifyToken}")})


def payment_receipt(name, *, plan, amount, interval, periodEnd, renewal=False):
    return _build("Subscription renewed" if renewal else "Payment receipt", [
        f"Hi {name}, we received your payment for the {_plan_line(plan, amount, interval)}.",
        f"Your subscription now runs until {_day(periodEnd)}.",
    ], {"label": "View subscription", "url": link("/app/subscription")})


def payment_failed(name, *, plan, amount, reason=None):
    return _build("Your payment did not go through", [
        f"Hi {name}, the payment for the {plan} plan ({amount}) was not completed{': ' + reason if reason else ''}.",
        "Nothing has been charged for a failed payment. You can try again whenever you like; use the same email address and your details will be refreshed rather than duplicated.",
    ], {"label": "Try again", "url": link("/#pricing")})


def subscription_expiring(name, *, plan, periodEnd, days):
    return _build(f"Your {plan} subscription ends in {days} day{'' if days == 1 else 's'}", [
        f"Hi {name}, your {plan} subscription ends on {_day(periodEnd)}. Renew before then to keep adding and changing renewals and to keep your reminders running.",
    ], {"label": "Renew now", "url": link("/app/subscription")})


def subscription_expired(name, *, plan):
    return _build("Your subscription has ended", [
        f"Hi {name}, your {plan} subscription has ended. Your data is safe and you can still view it, but you cannot add or change anything and reminders are paused until you renew.",
    ], {"label": "Renew subscription", "url": link("/app/subscription")})


def subscription_cancelled(name, *, plan, periodEnd):
    return _build("Your subscription was cancelled", [
        f"Hi {name}, your {plan} subscription will not renew. You keep full access until {_day(periodEnd)}.",
        "Changed your mind? You can resume it from the Subscription page before that date.",
    ], {"label": "Open subscription", "url": link("/app/subscription")})


# ---------------------------------------------------------------- welcome / getting started
def welcome(name, *, plan, company_workspaces=False, content=None):
    """The welcome mail. Wording and steps come from the platform admin's Welcome & getting started page."""
    from app.services.onboarding import fill, get_content
    c = content or get_content()
    w = c["welcome"]
    steps = [f"{fill(s['title'], name=name, plan=plan)}: {fill(s['text'], name=name, plan=plan)}" if s.get("text") else fill(s["title"], name=name, plan=plan)
             for s in c["steps"]["company" if company_workspaces else "personal"]]
    paragraphs = [fill(w["intro"], name=name, plan=plan)]
    closing = fill(w["closing"], name=name, plan=plan) if w.get("closing", "").strip() else ""
    msg = _build(fill(w["subject"], name=name, plan=plan), paragraphs, {"label": "Open Getting started", "url": link("/app/getting-started")}, steps=steps, closing=closing)
    if closing:
        msg["text"] = msg["text"].replace("\n\nOpen Getting started:", f"\n\n{closing}\n\nOpen Getting started:", 1)
    return msg


# ---------------------------------------------------------------- two-step sign-in
def login_code(name, *, code, minutes):
    return _build(f"Your sign-in code: {code}", [
        f"Hi {name}, use this code to finish signing in: {code}",
        f"It is valid for {minutes} minutes and can be used once. If you did not try to sign in, ignore this email and consider changing your password.",
    ], reason="You received this email because someone entered your password on the sign-in page.")


# ---------------------------------------------------------------- free trial
def trial_reminder(name, *, plan, days, endsAt):
    when = "today" if days == 0 else f"in {days} day{'' if days == 1 else 's'}"
    return _build(f"Your {plan} free trial ends {when}", [
        f"Hi {name}, your {plan} free trial ends {when} ({_day(endsAt)}).",
        "Upgrade to a paid plan before then to keep adding and changing renewals and to keep your reminders running. Nothing is charged automatically: you only pay if you choose to upgrade.",
    ], {"label": "Upgrade now", "url": link("/app/subscription")})


def trial_ended(name, *, plan, endedAt):
    return _build("Your free trial has ended", [
        f"Hi {name}, your {plan} free trial ended on {_day(endedAt)}. Your data is safe and you can still view it, but you cannot add or change anything and reminders are paused.",
        "Upgrade whenever you are ready and everything works again straight away.",
    ], {"label": "Upgrade now", "url": link("/app/subscription")})
