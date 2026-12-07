"""Renewal quotations: no invoice, the same amounts as the renewal, emailed as a PDF (scope 4.6.13)."""
from app.database.session import pool, query
from app.services import invoice_service
from tests.helpers import add_member, new_user, today
from tests.test_subscription_invoices import prepare


def test_quote_send_answer_and_renew_at_that_price(app):
    owner, base, sub_url, _ = prepare(app)
    sub = owner.get(sub_url).data
    api = f"{sub_url}/quotations"
    invoices = len(owner.get(f"{base}/invoices").data)
    made = owner.post(api, {"unitPrice": "1234.00", "validDays": 30, "note": "Price from next term"})
    assert made.status == 201, made.body
    q = made.data[0]
    assert q["number"] == "QT-0001" and q["status"] == "open" and q["startDate"] > sub["expiryDate"]
    assert len(owner.get(f"{base}/invoices").data) == invoices, "a quotation is not an invoice"

    pdf = owner.http.get(f"/api/v1{api}/{q['id']}/pdf")
    assert pdf.status_code == 200 and pdf.content.startswith(b"%PDF"), pdf.text[:300]
    assert owner.post(f"{api}/{q['id']}/send", {}).status == 200
    row = query("SELECT * FROM client_notification_logs WHERE template = 'quotation' AND subscription_id = $1", [sub["id"]]).rows[0]
    assert invoice_service.reminder_attachment(pool, row)["attachment"]["content"].startswith(b"%PDF")

    assert owner.post(f"{api}/{q['id']}/decision", {"status": "approved"}).data[0]["status"] == "approved"
    assert owner.post(f"{api}/{q['id']}/decision", {"status": "declined"}).status == 409
    assert owner.post(f"{api}/{q['id']}/send", {}).status == 409
    renewed = owner.post(f"{sub_url}/renew", {"unitPrice": q["unitPrice"], "termMonths": q["termMonths"], "createInvoice": False,
                                             "sendConfirmation": False})
    assert renewed.status in (200, 201), renewed.body
    new = renewed.data["subscription"]
    assert (new["startDate"], new["expiryDate"], new["totalAmount"]) == (q["startDate"], q["expiryDate"], q["totalPerBill"])
    assert owner.post(api, {}).status == 409, "already renewed"

    staff = new_user(app, "quotestaff")
    add_member(owner, base.split("/")[-1], staff, "staff")
    assert staff.get(api).status == 404 and today(0)
