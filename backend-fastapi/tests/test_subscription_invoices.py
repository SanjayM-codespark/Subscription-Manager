"""Invoices made from billing schedule rows: amounts, duplicates, row statuses, edits, cancellation and automation."""
from app.services.invoice_service import generate_due_invoices
from tests.helpers import add_member, new_user, today
from tests.test_client_subscriptions import new, setup


def prepare(app, tax_mode="simple", auto="off", **over):
    owner, ws, url, client, service = setup(app, taxApplicable=True)
    base = f"/workspaces/{ws}"
    r = owner.put(f"{base}/invoice-settings", {
        "companyName": "Landlord Sdn Bhd", "taxMode": tax_mode, "taxLabel": "SST", "defaultTaxRate": "8", "numberPrefix": "INV",
        "numberPadding": 4, "numberReset": "yearly", "defaultDueDays": 7, "autoInvoice": auto, "autoInvoiceDays": 7, "attachToReminders": True})
    assert r.status == 200, r.body
    sub = owner.post(url, new(client, service, activate=True, taxRate="8", discountValue="50", **over))
    assert sub.status == 201, sub.body
    schedule = lambda: owner.get(f"{url}/{sub.data['id']}/schedule").data  # noqa: E731
    return owner, base, f"{url}/{sub.data['id']}", schedule


def make(owner, base, row, **body):
    return owner.post(f"{base}/billing-schedules/{row['id']}/invoice", body)


def test_invoice_matches_the_row_and_statuses_follow_payment(app):
    owner, base, sub_url, schedule = prepare(app)
    row = schedule()[0]
    r = make(owner, base, row, issue=True)
    assert r.status == 200, r.body
    invoice = r.data
    assert invoice["grandTotal"] == row["amount"] == "1026.00"
    assert invoice["status"] == "issued" and invoice["items"][0]["billingScheduleId"] == row["id"]
    assert (schedule()[0]["status"], schedule()[0]["invoiceNumber"]) == ("invoiced", invoice["invoiceNumber"])
    assert make(owner, base, row).data["id"] == invoice["id"], "asking again opens the same invoice"

    paid = owner.post(f"{base}/invoices/{invoice['id']}/payments", {"paymentDate": today(0), "amount": "1026.00", "method": "bank_transfer"})
    assert paid.status == 201 or paid.status == 200, paid.body
    assert schedule()[0]["status"] == "paid"


def test_cancelling_releases_the_row_and_billed_periods_are_protected(app):
    owner, base, sub_url, schedule = prepare(app)
    invoice = make(owner, base, schedule()[0], issue=True).data
    moved = owner.put(sub_url, {"startDate": "2027-02-01", "details": {"Unit": "A-12"}})
    assert moved.status == 409 and "already invoiced" in moved.error["message"]
    owner.put(sub_url, {"startDate": "2027-01-01", "details": {"Unit": "A-12"}, "unitPrice": "2000", "discountValue": "50", "taxRate": "8"})
    assert [r["amount"] for r in schedule()[:2]] == ["1026.00", "2106.00"]
    assert owner.post(f"{base}/invoices/{invoice['id']}/cancel", {"reason": "Wrong"}).status == 200
    first = schedule()[0]
    assert (first["status"], first["invoiceId"], first["amount"]) == ("scheduled", None, "2106.00")


def test_editing_a_draft_keeps_the_link_and_removing_the_line_releases_it(app):
    owner, base, sub_url, schedule = prepare(app)
    draft = make(owner, base, schedule()[0]).data
    assert draft["status"] == "draft" and schedule()[0]["status"] == "invoiced"
    assert owner.patch(f"{base}/invoices/{draft['id']}", {"notes": "Thank you"}).status == 200
    assert schedule()[0]["status"] == "invoiced"
    r = owner.patch(f"{base}/invoices/{draft['id']}", {"items": [{"description": "Something else", "unitPrice": "5"}]})
    assert r.status == 200, r.body
    assert schedule()[0]["status"] == "scheduled"


def test_cancelling_the_subscription_withdraws_future_drafts(app):
    owner, base, sub_url, schedule = prepare(app)
    june, july = schedule()[5], schedule()[6]
    kept, dropped = make(owner, base, june).data, make(owner, base, july).data
    r = owner.post(f"{sub_url}/cancel", {"reason": "Moved out", "effectiveDate": "2027-07-01"})
    assert r.status == 200, r.body
    assert owner.get(f"{base}/invoices/{dropped['id']}").data["status"] == "cancelled"
    assert owner.get(f"{base}/invoices/{kept['id']}").data["status"] == "draft"
    assert [x["status"] for x in schedule()[5:7]] == ["invoiced", "void"]
    assert make(owner, base, july).status == 409


def test_automatic_invoices_and_access(app):
    owner, base, sub_url, schedule = prepare(app, auto="issue", startDate=today(5))
    assert schedule()[0]["invoiceDate"] == today(-2)
    generate_due_invoices()
    generate_due_invoices()
    rows = schedule()
    assert rows[0]["status"] == "invoiced" and rows[0]["invoiceNumber"] and rows[1]["status"] == "scheduled"
    member = new_user(app)
    add_member(owner, base.split("/")[-1], member, "member")
    assert make(member, base, rows[1]).status == 403
    other = prepare(app)
    assert make(other[0], other[1], rows[1]).status == 404


def test_tax_off_in_settings_refuses_a_taxed_subscription(app):
    owner, base, sub_url, schedule = prepare(app, tax_mode="none")
    r = make(owner, base, schedule()[0])
    assert r.status == 409 and "tax is switched off" in r.error["message"]
