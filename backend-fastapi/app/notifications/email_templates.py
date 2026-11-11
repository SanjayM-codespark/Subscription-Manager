from __future__ import annotations

from datetime import date, datetime, timezone

from app.services import runtime_settings as rs

_ENT = {"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}


def esc(s) -> str:
    return "".join(_ENT.get(c, c) for c in str(s))


def _layout(title: str, body_html: str, cta) -> str:
    button = ""
    if cta:
        button = (
            f'<p style="margin:24px 0"><a href="{esc(cta["url"])}" style="background:#D71920;color:#fff;padding:10px 18px;'
            f'border-radius:6px;text-decoration:none">{esc(cta["label"])}</a></p>\n'
            f'<p style="color:#6b7280;font-size:12px">If the button does not work, open: {esc(cta["url"])}</p>'
        )
    return (
        '<!doctype html><html><body style="font-family:Arial,sans-serif;background:#f4f6f8;padding:24px">\n'
        '<div style="max-width:560px;margin:auto;background:#fff;border-radius:8px;padding:24px">\n'
        f'<h2 style="margin-top:0;color:#1f2937">{esc(title)}</h2>{body_html}{button}\n'
        "</div></body></html>"
    )


def _build(subject: str, paragraphs: list[str], cta=None, steps: list[str] | None = None) -> dict:
    html_steps = ('<ol style="color:#374151;padding-left:20px">' + "".join(f"<li style=\"margin:0 0 6px\">{esc(x)}</li>" for x in steps) + "</ol>") if steps else ""
    text_steps = "\n".join(f"{i}. {x}" for i, x in enumerate(steps, 1)) if steps else ""
    return {
        "subject": subject,
        "html": _layout(subject, "".join(f'<p style="color:#374151">{esc(p)}</p>' for p in paragraphs) + html_steps, cta),
        "text": "\n\n".join([p for p in [*paragraphs, text_steps, f'{cta["label"]}: {cta["url"]}' if cta else ""] if p]),
    }


def link(path: str) -> str:
    return f"{rs.get('APP_URL')}{path}"


def verify_email(name, token):
    return _build("Verify your email", [f"Hi {name}, confirm your email address to finish setting up your account."],
                  {"label": "Verify email", "url": link(f"/verify-email?token={token}")})


def reset_password(name, token):
    return _build(
        "Reset your password",
        [f"Hi {name}, we received a request to reset your password. This link expires in 1 hour and can be used once. If you did not ask for it, ignore this email."],
        {"label": "Reset password", "url": link(f"/reset-password?token={token}")})


def invitation(inviter, workspace, role, token):
    return _build(f"You are invited to {workspace}",
                  [f'{inviter} invited you to join "{workspace}" as {role}. The invitation expires in 7 days.'],
                  {"label": "Accept invitation", "url": link(f"/accept-invitation?token={token}")})


def reminder(title, body, path, button="View renewal"):
    return _build(title, [body], {"label": button, "url": link(path)})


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
    msg = _build(fill(w["subject"], name=name, plan=plan), paragraphs, {"label": "Open Getting started", "url": link("/app/getting-started")}, steps=steps)
    if w.get("closing", "").strip():
        closing = fill(w["closing"], name=name, plan=plan)
        msg["html"] = msg["html"].replace("<p style=\"margin:24px 0\"><a href", f'<p style="color:#374151">{esc(closing)}</p><p style="margin:24px 0"><a href', 1)
        msg["text"] = msg["text"].replace("\n\nOpen Getting started:", f"\n\n{closing}\n\nOpen Getting started:", 1)
    return msg
