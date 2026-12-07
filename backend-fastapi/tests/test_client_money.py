"""One-off invoices, statements and deposits (scope 4.8.6 to 4.8.8)."""
from app.database.session import pool, query
from app.services import invoice_service
from tests.helpers import add_member, new_user, today
from tests.test_subscription_invoices import prepare


def test_one_off_invoice_statement_and_email(app):
    owner, base, sub_url, schedule = prepare(app)
    client_id = owner.get(sub_url).data["clientId"]
    made = owner.post(f"{base}/invoices", {"clientId": client_id, "items": [{"description": "Lift repair", "unitPrice": "150.00"}], "issue": True})
    assert made.status == 201, made.body
    assert made.data["grandTotal"] == "150.00" and made.data["status"] == "issued"

    api = f"{base}/client-statements/{client_id}"
    report = owner.get(api).data
    assert report["rows"][-1][-1] == "150.00" and report["rows"][-1][2] == made.data["invoiceNumber"]
    pdf = owner.http.get(f"/api/v1{api}?format=pdf")
    assert pdf.status_code == 200 and pdf.content.startswith(b"%PDF")
    assert owner.get(f"{api}?from=2027-02-01&to=2027-01-01").status == 400

    sent = owner.post(f"{api}/send", {})
    assert sent.status == 200, sent.body
    row = query("SELECT * FROM client_notification_logs WHERE template = 'statement' AND client_id = $1", [client_id]).rows[0]
    attached = invoice_service.reminder_attachment(pool, row)
    assert attached["attachment"]["content"].startswith(b"%PDF")


def test_deposits_are_not_revenue_and_cannot_be_overdrawn(app):
    owner, base, sub_url, schedule = prepare(app)
    sub = owner.get(sub_url).data
    api = f"{base}/client-deposits"
    before = owner.get(f"{base}/subscription-dashboard").data["figures"]["collectedThisMonth"]
    body = {"clientId": sub["clientId"], "subscriptionId": sub["id"], "receivedOn": today(0), "amount": "2000.00", "method": "cash"}
    r = owner.post(api, body)
    assert r.status == 201, r.body
    deposit = r.data[0]
    assert deposit["held"] == "2000.00" and deposit["number"].startswith("DEP-")
    assert owner.get(f"{base}/subscription-dashboard").data["figures"]["collectedThisMonth"] == before
    assert owner.post(api, {**body, "receivedOn": today(2)}).status == 400

    move = f"{api}/{deposit['id']}/movements"
    assert owner.post(move, {"kind": "refund", "amount": "2500", "date": today(0), "reason": "x"}).status == 400
    kept = owner.post(move, {"kind": "deduction", "amount": "300", "date": today(0), "reason": "Broken door"})
    assert kept.status == 201 and kept.data[0]["held"] == "1700.00", kept.body
    assert owner.post(move, {"kind": "refund", "amount": "1700", "date": today(0), "reason": "Moved out"}).data[0]["held"] == "0.00"
    assert owner.delete(f"{api}/{deposit['id']}").status == 409

    staff, viewer = new_user(app, "mstaff"), new_user(app, "mview")
    ws = base.split("/")[-1]
    add_member(owner, ws, staff, "staff")
    add_member(owner, ws, viewer, "viewer")
    assert staff.get(f"{api}?clientId={sub['clientId']}").status == 404, "not their client"
    assert staff.get(f"{base}/client-statements/{sub['clientId']}").status == 404
    assert viewer.get(f"{api}?clientId={sub['clientId']}").status == 200 and viewer.post(api, body).status == 403
