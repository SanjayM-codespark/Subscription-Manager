"""Email branding set in System configuration: logo upload, company name and address in the email footer."""
import base64

from app.notifications import email_templates as tpl
from app.notifications.client_email_templates import text_to_html
from app.services import email_logo, runtime_settings as rs
from tests.helpers import Client, new_operator

CFG = "/platform-admin/config/app"
# a real 1x1 PNG
PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==")


def b64(raw: bytes) -> str:
    return base64.b64encode(raw).decode()


def test_logo_upload_is_validated_served_publicly_and_used_in_emails(app):
    op = new_operator(app)
    assert Client(app).put(f"{CFG}/logo", {"contentType": "image/png", "data": b64(PNG)}).status == 401, "only operators can upload"
    op.delete(f"{CFG}/logo")

    assert op.put(f"{CFG}/logo", {"contentType": "image/gif", "data": b64(PNG)}).status in (400, 422)
    assert op.put(f"{CFG}/logo", {"contentType": "image/png", "data": b64(b"<svg><script>alert(1)</script></svg>")}).status == 400, "not a real PNG"
    assert op.put(f"{CFG}/logo", {"contentType": "image/jpeg", "data": b64(PNG)}).status == 400, "type must match the file"
    assert op.put(f"{CFG}/logo", {"contentType": "image/png", "data": b64(PNG + b"\0" * (email_logo.MAX_BYTES + 1))}).status in (400, 422), "too big"
    assert op.get(CFG).data["logo"]["hasLogo"] is False

    r = op.put(f"{CFG}/logo", {"contentType": "image/png", "data": b64(PNG)})
    assert r.status == 200 and r.data["logo"]["hasLogo"] is True and r.data["logo"]["version"]

    img = Client(app).http.get("/api/v1/public/email-logo")  # no sign-in: a mail client has to be able to load it
    assert img.status_code == 200 and img.content == PNG and img.headers["content-type"] == "image/png"
    assert "public" in img.headers["cache-control"]

    html = tpl.verify_email("Asha", "tok")["html"]
    assert "/api/v1/public/email-logo?v=" in html and '<img src="' in html and 'alt="' in html

    assert op.delete(f"{CFG}/logo").data["logo"]["hasLogo"] is False
    assert Client(app).http.get("/api/v1/public/email-logo").status_code == 404
    assert "email-logo" not in tpl.verify_email("Asha", "tok")["html"], "back to the company name as text"


def test_company_name_and_address_appear_in_every_email_footer(app):
    op = new_operator(app)
    try:
        r = op.put(CFG, {"values": {"EMAIL_COMPANY_NAME": "Acme Test Co", "EMAIL_ADDRESS": "1 Test Road, Chennai\nsupport@acme.test | +91 90000 00000"}})
        assert r.status == 200
        for html in (tpl.verify_email("Asha", "tok")["html"], tpl.payment_receipt("Asha", plan="Pro", amount="₹1", interval="year", periodEnd="2027-01-01")["html"],
                     text_to_html("Hello", "Dear client\n\n- Service: x.in\n- Amount: ₹1")):
            assert "Acme Test Co" in html and "1 Test Road, Chennai<br>support@acme.test | +91 90000 00000" in html
        assert "<ol" not in tpl.verify_email("Asha", "tok")["html"]
    finally:
        op.put(CFG, {"values": {"EMAIL_COMPANY_NAME": "", "EMAIL_ADDRESS": ""}})
        rs.invalidate()
    assert "Subscription Manager" in tpl.verify_email("Asha", "tok")["html"]


def test_email_html_is_escaped_and_outlook_safe(app):
    html = tpl.reset_password('<b>Asha</b>"', "tok")["html"]
    assert "<b>Asha</b>" not in html and "&lt;b&gt;Asha&lt;/b&gt;" in html, "names are escaped"
    for needle in ("<!--[if mso]>", "v:roundrect", 'role="presentation"', "prefers-color-scheme:dark", 'name="viewport"', "max-width:600px"):
        assert needle in html, needle
    assert "display:none" in html, "hidden preheader"
