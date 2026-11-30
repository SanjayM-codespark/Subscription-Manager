"""The shared look of every email: a centred 600px card (header, content, button, footer) built from tables with inline CSS so it
renders the same in Gmail, Outlook (desktop and web), Apple Mail and Yahoo. Only the media queries (mobile, dark mode) live in a
<style> block. No scripts, no web fonts, no external CSS.

Branding (logo, company name, address or contact line) comes from System configuration > Server & email > Email branding.
"""
from __future__ import annotations

import re

from app.services import runtime_settings as rs

BRAND = "#D71920"          # buttons and links only
TEXT = "#1f2937"
MUTED = "#6b7280"
BORDER = "#e5e7eb"
PAGE_BG = "#f4f5f7"
FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif"
DEFAULT_NAME = "Subscription Manager"

_ENT = {"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}


def esc(s) -> str:
    return "".join(_ENT.get(c, c) for c in str(s))


# ---------------------------------------------------------------- branding
def brand_name() -> str:
    return (rs.get("EMAIL_COMPANY_NAME") or "").strip() or DEFAULT_NAME


def _logo_url() -> str:
    from app.services import email_logo
    return email_logo.public_url()


def _address_lines() -> list[str]:
    return [x.strip() for x in str(rs.get("EMAIL_ADDRESS") or "").replace("\r", "").split("\n") if x.strip()]


# ---------------------------------------------------------------- content blocks (all return HTML; callers escape their text first)
def paragraph(text_html: str) -> str:
    return f'<p class="t" style="margin:0 0 16px;font-size:16px;line-height:1.6;color:{TEXT}">{text_html}</p>'


def ordered_list(items_html: list[str]) -> str:
    lis = "".join(f'<li class="t" style="margin:0 0 8px;padding-left:4px;font-size:15px;line-height:1.6;color:{TEXT}">{x}</li>' for x in items_html)
    return f'<ol style="margin:0 0 24px;padding-left:22px">{lis}</ol>'


def bullet_list(items_html: list[str]) -> str:
    lis = "".join(f'<li class="t" style="margin:0 0 6px;font-size:15px;line-height:1.6;color:{TEXT}">{x}</li>' for x in items_html)
    return f'<ul style="margin:0 0 24px;padding-left:22px">{lis}</ul>'


def details_table(rows: list[tuple[str, str]]) -> str:
    """Label / value rows in a light panel (service details, plan summary)."""
    trs = "".join(
        f'<tr><td class="m" valign="top" style="padding:8px 16px 8px 0;font-size:14px;line-height:1.5;color:{MUTED};white-space:nowrap">{esc(k)}</td>'
        f'<td class="t" valign="top" style="padding:8px 0;font-size:14px;line-height:1.5;color:{TEXT};font-weight:600">{esc(v)}</td></tr>'
        for k, v in rows)
    return (f'<table role="presentation" class="panel" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f9fafb" '
            f'style="margin:0 0 24px;background:#f9fafb;border:1px solid {BORDER};border-radius:8px"><tr><td style="padding:8px 20px">'
            f'<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">{trs}</table></td></tr></table>')


def button(url: str, label: str) -> str:
    """Table-based button; Outlook gets a VML rounded rectangle because it ignores padding on links."""
    u, lab = esc(url), esc(label)
    width = max(200, min(360, len(label) * 9 + 64))
    return (
        '<table role="presentation" class="btn-table" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 24px"><tr>'
        f'<td class="btn-td" align="center" bgcolor="{BRAND}" style="border-radius:8px;background:{BRAND}">'
        '<!--[if mso]>'
        f'<v:roundrect xmlns:v="urn:schemas-microsoft-com:vml" xmlns:w="urn:schemas-microsoft-com:office:word" href="{u}" '
        f'style="height:48px;v-text-anchor:middle;width:{width}px" arcsize="17%" stroke="f" fillcolor="{BRAND}">'
        f'<w:anchorlock/><center style="color:#ffffff;font-family:Arial,sans-serif;font-size:15px;font-weight:bold">{lab}</center></v:roundrect>'
        '<![endif]-->'
        '<!--[if !mso]><!-->'
        f'<a class="btn-a" href="{u}" target="_blank" style="display:inline-block;padding:14px 28px;font-family:{FONT};font-size:15px;'
        f'font-weight:600;line-height:20px;color:#ffffff;text-decoration:none;border-radius:8px;background:{BRAND};border:1px solid {BRAND}">{lab}</a>'
        '<!--<![endif]-->'
        '</td></tr></table>')


def fallback_link(url: str) -> str:
    return (f'<p class="m" style="margin:0 0 8px;font-size:13px;line-height:1.6;color:{MUTED}">If the button does not work, copy this link into your browser:<br>'
            f'<a class="lnk" href="{esc(url)}" target="_blank" style="color:{BRAND};word-break:break-all">{esc(url)}</a></p>')


# ---------------------------------------------------------------- the shell
_STYLE = f"""
  body,table,td,a {{ -webkit-text-size-adjust:100%; -ms-text-size-adjust:100%; }}
  table,td {{ mso-table-lspace:0pt; mso-table-rspace:0pt; }}
  img {{ -ms-interpolation-mode:bicubic; border:0; outline:none; text-decoration:none; }}
  a {{ color:{BRAND}; }}
  @media only screen and (max-width:620px) {{
    .container {{ width:100% !important; max-width:100% !important; }}
    .outer {{ padding:16px 8px !important; }}
    .px {{ padding-left:20px !important; padding-right:20px !important; }}
    .card-pad {{ padding:28px 20px !important; }}
    .title {{ font-size:20px !important; }}
    .btn-table {{ width:100% !important; }}
    .btn-td, .btn-a {{ display:block !important; width:100% !important; box-sizing:border-box; }}
  }}
  @media (prefers-color-scheme:dark) {{
    .bg {{ background:#0f141b !important; }}
    .card {{ background:#1a2230 !important; border-color:#2a3441 !important; }}
    .panel {{ background:#222c3b !important; border-color:#2a3441 !important; }}
    .t, .title {{ color:#e6ebf2 !important; }}
    .m {{ color:#9aa7ba !important; }}
    .hr {{ border-color:#2a3441 !important; }}
    .lnk {{ color:#ff8a8f !important; }}
  }}
"""


def _preheader(text: str) -> str:
    plain = re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", text or "")).strip()[:110]
    if not plain:
        return ""
    # the trailing run of invisible characters stops the inbox from pulling body text into the preview line
    return (f'<div style="display:none;max-height:0;max-width:0;overflow:hidden;opacity:0;mso-hide:all;font-size:1px;line-height:1px;color:{PAGE_BG}">'
            f'{esc(plain)}{"&#8199;&#65279;&#847;" * 20}</div>')


def _header() -> str:
    logo, name = _logo_url(), brand_name()
    if logo.startswith(("https://", "http://localhost")):
        mark = (f'<img src="{esc(logo)}" alt="{esc(name)}" width="160" style="display:block;border:0;height:auto;max-width:160px;'
                f'font-family:{FONT};font-size:18px;font-weight:700;color:{TEXT}">')
    else:
        mark = f'<span class="t" style="font-family:{FONT};font-size:20px;font-weight:700;letter-spacing:-.2px;color:{TEXT}">{esc(name)}</span>'
    return f'<tr><td class="px" align="left" style="padding:0 8px 24px">{mark}</td></tr>'


def _footer(reason: str) -> str:
    name = esc(brand_name())
    addr = "<br>".join(esc(x) for x in _address_lines())
    addr_html = f'<br>{addr}' if addr else ""
    return (f'<tr><td class="px" style="padding:24px 8px 0"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">'
            f'<tr><td class="m hr" style="border-top:1px solid {BORDER};padding-top:20px;font-family:{FONT};font-size:12px;line-height:1.6;color:{MUTED}">'
            f'<strong class="t" style="color:{TEXT}">{name}</strong>{addr_html}'
            f'<br><br>{esc(reason)}</td></tr></table></td></tr>')


def render(title: str, body_html: str, cta: dict | None = None, *, preheader: str = "", reason: str = "") -> str:
    """The whole email. `body_html` is already-escaped HTML built from the block helpers above."""
    name = brand_name()
    reason = reason or f"You are receiving this email because you have an account with {name}."
    button_html = (button(cta["url"], cta["label"]) + fallback_link(cta["url"])) if cta else ""
    return (
        '<!doctype html>\n<html lang="en" xmlns="http://www.w3.org/1999/xhtml" xmlns:v="urn:schemas-microsoft-com:vml" '
        'xmlns:o="urn:schemas-microsoft-com:office:office">\n<head>\n'
        '<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n'
        '<meta http-equiv="X-UA-Compatible" content="IE=edge">\n'
        '<meta name="x-apple-disable-message-reformatting">\n'
        '<meta name="format-detection" content="telephone=no, date=no, address=no, email=no">\n'
        '<meta name="color-scheme" content="light dark">\n<meta name="supported-color-schemes" content="light dark">\n'
        f'<title>{esc(title)}</title>\n'
        '<!--[if mso]><noscript><xml><o:OfficeDocumentSettings><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml></noscript><![endif]-->\n'
        f'<style>{_STYLE}</style>\n</head>\n'
        f'<body class="bg" style="margin:0;padding:0;width:100%;background:{PAGE_BG};font-family:{FONT}">\n'
        f'{_preheader(preheader)}\n'
        f'<table role="presentation" class="bg" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="{PAGE_BG}" style="background:{PAGE_BG}">'
        '<tr><td class="outer" align="center" style="padding:32px 16px">\n'
        '<!--[if mso]><table role="presentation" width="600" align="center" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->\n'
        '<table role="presentation" class="container" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px">\n'
        f'{_header()}\n'
        '<tr><td>'
        f'<table role="presentation" class="card" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#ffffff" '
        f'style="background:#ffffff;border:1px solid {BORDER};border-radius:12px">'
        f'<tr><td class="card-pad" style="padding:40px;font-family:{FONT};color:{TEXT}">\n'
        f'<h1 class="title t" style="margin:0 0 24px;font-size:24px;line-height:1.3;font-weight:700;color:{TEXT}">{esc(title)}</h1>\n'
        f'{body_html}\n{button_html}\n'
        '</td></tr></table></td></tr>\n'
        f'{_footer(reason)}\n'
        '</table>\n<!--[if mso]></td></tr></table><![endif]-->\n'
        '</td></tr></table>\n</body>\n</html>'
    )
