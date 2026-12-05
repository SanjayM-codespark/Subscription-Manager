"""Client payments: one amount across several invoices, overpayment as credit, using credit, receipts and their email."""
from app.notifications.dispatcher import dispatch_client_due
from app.notifications.mailer import outbox
from tests.helpers import add_member, new_user, today
from tests.test_subscription_invoices import make, prepare


def two_invoices(app):
    owner, base, sub_url, schedule = prepare(app)
    first, second = [make(owner, base, row, issue=True).data for row in schedule()[:2]]
    return owner, base, schedule, first, second


def pay(owner, base, client_id, amount, **over):
    return owner.post(f"{base}/client-payments", {"clientId": client_id, "paymentDate": today(0), "amount": amount, "method": "duitnow",
                                                  "currency": over.pop("currency", "MYR"), **over})


def test_one_payment_across_invoices_and_credit_used_later(app):
    owner, base, schedule, first, second = two_invoices(app)
    client = first["clientId"]
    currency = first["currency"]
    r = pay(owner, base, client, "1500", currency=currency)
    assert r.status == 201, r.body
    assert (r.data["applied"], r.data["credit"]) == ("1500.00", "0.00")
    assert r.data["receiptNumber"].startswith("RCP-")
    get = lambda i: owner.get(f"{base}/invoices/{i['id']}").data  # noqa: E731
    assert (get(first)["status"], get(second)["status"], get(second)["amountPaid"]) == ("paid", "partially_paid", "474.00")
    assert [x["status"] for x in schedule()[:2]] == ["paid", "invoiced"]

    over = pay(owner, base, client, "800", currency=currency).data
    assert (over["applied"], over["credit"]) == ("552.00", "248.00")
    assert owner.get(f"{base}/client-payments/open?clientId={client}").data["credit"] == [{"currency": currency, "amount": "248.00"}]

    third = make(owner, base, schedule()[2], issue=True).data
    assert get(third)["clientCredit"] == "248.00"
    used = owner.post(f"{base}/invoices/{third['id']}/apply-credit")
    assert used.status == 200, used.body
    assert (used.data["amountPaid"], used.data["clientCredit"]) == ("248.00", "0.00")
    assert used.data["payments"][0]["receiptNumber"] == over["receiptNumber"]
    assert owner.post(f"{base}/invoices/{third['id']}/apply-credit").status == 409


def test_chosen_allocations_are_validated(app):
    owner, base, schedule, first, second = two_invoices(app)
    client, currency = first["clientId"], first["currency"]
    too_much = pay(owner, base, client, "2000", currency=currency, allocations=[{"invoiceId": first["id"], "amount": "1500"}])
    assert too_much.status == 400
    short = pay(owner, base, client, "100", currency=currency, allocations=[{"invoiceId": first["id"], "amount": "200"}])
    assert short.status == 400
    assert owner.get(f"{base}/client-payments").data == [], "a refused payment leaves nothing behind"
    advance = pay(owner, base, client, "300", currency=currency, allocations=[])
    assert (advance.data["applied"], advance.data["credit"]) == ("0.00", "300.00")
    chosen = pay(owner, base, client, "100", currency=currency, allocations=[{"invoiceId": second["id"], "amount": "100"}])
    assert chosen.data["invoiceNumbers"] == second["invoiceNumber"]
    assert chosen.data["receiptNumber"] != advance.data["receiptNumber"]


def test_receipt_pdf_email_slip_and_access(app):
    owner, base, schedule, first, second = two_invoices(app)
    outbox.clear()
    r = owner.post(f"{base}/invoices/{first['id']}/payments",
                   {"paymentDate": today(0), "amount": "1026", "method": "fpx", "sendReceipt": True})
    assert r.status == 201, r.body
    pid = r.data["payment"]["clientPaymentId"]
    pdf = owner.http.get(f"/api/v1{base}/client-payments/{pid}/receipt")
    assert pdf.status_code == 200 and pdf.content.startswith(b"%PDF")
    dispatch_client_due(limit=200)
    mails = [m for m in outbox if m["subject"].startswith("Receipt ")]
    assert len(mails) == 1 and mails[0]["attachments"][0]["content"].startswith(b"%PDF")

    up = owner.raw("PUT", f"{base}/client-payments/{pid}/attachment", b"%PDF-1.4 slip", "application/pdf")
    assert up.status_code == 200
    assert owner.http.get(f"/api/v1{base}/client-payments/{pid}/attachment").content == b"%PDF-1.4 slip"
    invoice = owner.get(f"{base}/invoices/{first['id']}").data
    assert invoice["payments"][0]["hasAttachment"]

    member = new_user(app)
    add_member(owner, base.split("/")[-1], member, "member")
    assert member.get(f"{base}/client-payments").status == 200
    assert pay(member, base, first["clientId"], "10", currency=first["currency"]).status == 403
    other = prepare(app)
    assert other[0].get(f"{other[1]}/client-payments/{pid}/receipt").status == 404
    assert pay(other[0], other[1], first["clientId"], "10").status == 400
