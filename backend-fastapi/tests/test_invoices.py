"""Invoice Management: creation, numbering, tax, PDF, payments, emails, the reminder integration and its duplicate guard."""
import hashlib
import re
import threading
from decimal import Decimal

from app.database.session import query
from app.notifications.dispatcher import dispatch_client_due
from app.notifications.mailer import outbox
from app.services import invoice_calc as calc
from app.services import invoice_service
from tests.helpers import add_member, new_company, new_user, today, uniq

SETTINGS = {"companyName": "Northwind Digital", "address": "12 MG Road", "city": "Chennai", "state": "Tamil Nadu", "country": "India",
            "phone": "+91 98765 43210", "email": "accounts@northwind.test", "website": "northwind.test", "gstin": "33ABCDE1234F1Z5", "pan": "ABCDE1234F",
            "taxMode": "gst", "defaultTaxRate": "18", "numberPrefix": "INV", "numberPadding": 4, "numberReset": "yearly", "defaultDueDays": 15,
            "paymentTerms": "Payable within 15 days.", "bankDetails": "HDFC Bank\nA/c 000123", "termsConditions": "Services renew on payment.",
            "signatoryName": "Asha", "signatoryTitle": "Director", "autoInvoice": "off", "attachToReminders": True}


def setup(app, state="Tamil Nadu", **settings):
    owner = new_user(app, "inv")
    ws = new_company(owner)
    r = owner.put(f"/workspaces/{ws}/invoice-settings", {**SETTINGS, **settings})
    assert r.status == 200, r.body
    cl = owner.post(f"/workspaces/{ws}/clients", {"companyName": f"Globex {uniq()}", "contactPerson": "Hank", "primaryEmail": f"hank-{uniq()}@globex.test",
                                                  "phone": "+91 98765 11111", "state": state, "address": "5 Anna Salai", "gstNumber": "33AAAAA0000A1Z5"})
    assert cl.status == 201, cl.body
    return owner, ws, cl.data


def service(owner, ws, client_id, **over):
    body = {"clientId": client_id, "name": f"site-{uniq()}.in", "domainName": f"{uniq()}.in", "startDate": today(-340), "expiryDate": today(25),
            "renewalPeriod": "yearly", "amount": "1000.00", "taxAmount": "0", "currency": "INR", **over}
    r = owner.post(f"/workspaces/{ws}/client-services", body)
    assert r.status == 201, r.body
    return r.data


def make_invoice(owner, ws, client, terms, **over):
    r = owner.post(f"/workspaces/{ws}/invoices", {"clientId": client["id"], "termIds": terms, **over})
    assert r.status == 201, r.body
    return r.data


# ------------------------------------------------------------------ arithmetic
def test_tax_calculations_and_amount_in_words():
    ln = calc.line_amounts("2", "500.00", "100.00", "18", "gst")
    assert (ln["gross"], ln["taxable"], ln["tax"], ln["total"]) == (Decimal("1000.00"), Decimal("900.00"), Decimal("162.00"), Decimal("1062.00"))
    odd = calc.line_amounts("1", "100.05", "0", "18", "gst")   # 18.009 -> 18.01, split 9.01 / 9.00
    t = calc.totals([odd], "gst", "intra")
    assert (t["cgst"], t["sgst"], t["igst"], t["tax"]) == (Decimal("9.01"), Decimal("9.00"), Decimal("0"), Decimal("18.01"))
    assert calc.totals([odd], "gst", "inter")["igst"] == Decimal("18.01")
    assert calc.line_amounts("1", "100", "0", "18", "none")["tax"] == Decimal("0.00"), "tax mode 'none' ignores rates"
    assert calc.supply_type_for("Tamil Nadu", "karnataka") == "inter" and calc.supply_type_for("Tamil Nadu", " tamil nadu ") == "intra"
    assert calc.supply_type_for("Tamil Nadu", None) == "intra"
    assert calc.amount_in_words("118000.50", "INR") == "Indian Rupees One Lakh Eighteen Thousand and Fifty Paise Only"
    assert calc.amount_in_words("12500000", "INR") == "Indian Rupees One Crore Twenty Five Lakh Only"
    assert calc.amount_in_words("1250000.05", "USD") == "US Dollars One Million Two Hundred Fifty Thousand and Five Cents Only"
    try:
        calc.line_amounts("1", "10", "11", "0", "gst")
        assert False, "a discount larger than the line is refused"
    except ValueError:
        pass


# ------------------------------------------------------------------ creation and numbering
def test_multi_item_invoice_gst_and_sequential_numbers(app):
    owner, ws, client = setup(app)
    s1 = service(owner, ws, client["id"])
    s2 = service(owner, ws, client["id"], amount="250.50", expiryDate=today(40))
    billable = owner.get(f"/workspaces/{ws}/invoices/billable-terms?clientId={client['id']}").data
    assert {b["termId"] for b in billable} == {s1["currentTermId"], s2["currentTermId"]}

    inv = make_invoice(owner, ws, client, [s1["currentTermId"], s2["currentTermId"]],
                       items=[{"description": "Setup fee", "quantity": "2", "unitPrice": "100", "discount": "20", "taxRate": "18"}])
    assert inv["status"] == "draft" and inv["invoiceNumber"] is None and len(inv["items"]) == 3
    assert inv["supplyType"] == "intra" and inv["currency"] == "INR"
    # 1000 + 250.50 + (200 - 20) = 1430.50 taxable; 18% = 257.49 (180 + 45.09 + 32.40)
    assert inv["subtotal"] == "1450.50" and inv["discountTotal"] == "20.00" and inv["taxableAmount"] == "1430.50"
    assert inv["taxTotal"] == "257.49" and Decimal(inv["cgstAmount"]) + Decimal(inv["sgstAmount"]) == Decimal("257.49") and inv["igstAmount"] == "0.00"
    assert inv["grandTotal"] == "1687.99" and inv["balanceDue"] == "1687.99"
    assert inv["items"][0]["renewalDate"] == s1["expiryDate"] and inv["items"][0]["periodStart"] == s1["expiryDate"]
    assert inv["renewalReference"].startswith(s1["code"])
    assert inv["dueDate"] == s1["expiryDate"], "due by the earliest renewal date"
    assert owner.get(f"/workspaces/{ws}/invoices/billable-terms?clientId={client['id']}").data == [], "invoiced cycles are no longer billable"

    a = owner.post(f"/workspaces/{ws}/invoices/{inv['id']}/issue").data
    year = a["invoiceDate"][:4]
    assert a["status"] == "issued" and a["invoiceNumber"] == f"INV-{year}-0001" and a["hasPdf"]
    s3 = service(owner, ws, client["id"])
    b = make_invoice(owner, ws, client, [s3["currentTermId"]], issue=True)
    assert b["invoiceNumber"] == f"INV-{year}-0002"
    # drafts take no number, so a discarded draft leaves no gap
    s4 = service(owner, ws, client["id"])
    d = make_invoice(owner, ws, client, [s4["currentTermId"]])
    assert owner.post(f"/workspaces/{ws}/invoices/{d['id']}/cancel", {"reason": "not needed"}).status == 200
    s5 = service(owner, ws, client["id"])
    c = make_invoice(owner, ws, client, [s5["currentTermId"]], issue=True)
    assert c["invoiceNumber"] == f"INV-{year}-0003"
    # search by service name or invoice number, sort by amount, filter by client
    found = owner.get(f"/workspaces/{ws}/invoices?q={s2['name']}")
    assert found.status == 200 and [i["id"] for i in found.data["items"]] == [a["id"]]
    assert owner.get(f"/workspaces/{ws}/invoices?q={b['invoiceNumber']}").data["items"][0]["id"] == b["id"]
    by_amount = owner.get(f"/workspaces/{ws}/invoices?sort=amount&order=desc&clientId={client['id']}").data["items"]
    assert [i["grandTotal"] for i in by_amount] == sorted((i["grandTotal"] for i in by_amount), key=Decimal, reverse=True)
    assert owner.get(f"/workspaces/{ws}/invoices?status=issued").meta["total"] == 3
    assert owner.get(f"/workspaces/{ws}/invoices?sort=bogus").status == 400
    # another workspace has its own sequence
    owner2, ws2, client2 = setup(app)
    x = make_invoice(owner2, ws2, client2, [service(owner2, ws2, client2["id"])["currentTermId"]], issue=True)
    assert x["invoiceNumber"] == f"INV-{year}-0001"


def test_inter_state_uses_igst_and_other_tax_modes(app):
    owner, ws, client = setup(app, state="Karnataka")
    inv = make_invoice(owner, ws, client, [service(owner, ws, client["id"])["currentTermId"]])
    assert inv["supplyType"] == "inter" and inv["igstAmount"] == "180.00" and inv["cgstAmount"] == "0.00"
    owner2, ws2, client2 = setup(app, taxMode="simple", taxLabel="VAT", defaultTaxRate="5")
    v = make_invoice(owner2, ws2, client2, [service(owner2, ws2, client2["id"])["currentTermId"]])
    assert v["taxLabel"] == "VAT" and v["taxTotal"] == "50.00" and v["cgstAmount"] == v["igstAmount"] == "0.00" and v["grandTotal"] == "1050.00"


def test_draft_edits_and_issued_invoices_are_final(app):
    owner, ws, client = setup(app)
    s = service(owner, ws, client["id"])
    inv = make_invoice(owner, ws, client, [s["currentTermId"]])
    line = {**{k: inv["items"][0][k] for k in ("termId", "description", "category", "reference", "periodStart", "periodEnd", "renewalDate")},
            "quantity": "1", "unitPrice": "1200", "discount": "200", "taxRate": "12"}
    r = owner.patch(f"/workspaces/{ws}/invoices/{inv['id']}", {"items": [line], "notes": "Thank you", "dueDate": today(30)})
    assert r.status == 200, r.body
    assert r.data["taxableAmount"] == "1000.00" and r.data["taxTotal"] == "120.00" and r.data["grandTotal"] == "1120.00" and r.data["notes"] == "Thank you"
    bad = owner.patch(f"/workspaces/{ws}/invoices/{inv['id']}", {"dueDate": "2000-01-01"})
    assert bad.status == 400
    other = setup(app)
    foreign = other[0].post(f"/workspaces/{other[1]}/client-services", {"clientId": other[2]["id"], "name": "x.in", "startDate": today(-10), "expiryDate": today(10),
                                                                         "renewalPeriod": "yearly", "amount": "1"}).data
    smuggle = owner.patch(f"/workspaces/{ws}/invoices/{inv['id']}", {"items": [{**line, "termId": foreign["currentTermId"]}]})
    assert smuggle.status == 400, "a term from another workspace cannot be put on an invoice"

    owner.post(f"/workspaces/{ws}/invoices/{inv['id']}/issue")
    locked = owner.patch(f"/workspaces/{ws}/invoices/{inv['id']}", {"notes": "changed"})
    assert locked.status == 409
    # the database itself refuses a silent change to an issued invoice
    try:
        query("UPDATE invoices SET grand_total = 1 WHERE id = $1", [inv["id"]])
        assert False, "trigger should refuse"
    except Exception as e:  # noqa: BLE001
        assert "cannot be modified" in str(e)
    try:
        query("UPDATE invoice_items SET unit_price = 1 WHERE invoice_id = $1", [inv["id"]])
        assert False, "trigger should refuse"
    except Exception as e:  # noqa: BLE001
        assert "cannot be modified" in str(e)
    hist = owner.get(f"/workspaces/{ws}/invoices/{inv['id']}").data["history"]
    assert [h["action"] for h in hist][:3] == ["invoice.issued", "invoice.draft_updated", "invoice.created"]


# ------------------------------------------------------------------ PDF
def test_pdf_generation_storage_and_download(app):
    owner, ws, client = setup(app)
    # a long invoice flows onto several pages
    items = [{"description": f"Support hours block {i}", "quantity": "1", "unitPrice": "10", "taxRate": "18"} for i in range(60)]
    inv = make_invoice(owner, ws, client, [], items=items)
    draft = owner.http.get(f"/api/v1/workspaces/{ws}/invoices/{inv['id']}/pdf")
    assert draft.status_code == 200 and draft.content.startswith(b"%PDF") and draft.headers["cache-control"] == "private, no-store"
    pages = int(re.search(rb"/Count (\d+)", draft.content).group(1))
    assert pages >= 2, "60 lines do not fit on one page"
    issued = owner.post(f"/workspaces/{ws}/invoices/{inv['id']}/issue").data
    row = query("SELECT pdf_path, pdf_sha256 FROM invoices WHERE id = $1", [inv["id"]]).rows[0]
    from app.core.config import env
    stored = (env.upload_dir / row["pdf_path"]).read_bytes()
    dl = owner.http.get(f"/api/v1/workspaces/{ws}/invoices/{inv['id']}/pdf?disposition=attachment")
    assert dl.content == stored and f'filename="{issued["invoiceNumber"]}.pdf"' in dl.headers["content-disposition"]
    # a lost file is rebuilt from the frozen invoice
    (env.upload_dir / row["pdf_path"]).unlink()
    again = owner.http.get(f"/api/v1/workspaces/{ws}/invoices/{inv['id']}/pdf")
    assert again.status_code == 200 and again.content.startswith(b"%PDF")
    assert hashlib.sha256(again.content).hexdigest() == query("SELECT pdf_sha256 FROM invoices WHERE id = $1", [inv["id"]]).rows[0]["pdf_sha256"]
    # outsiders cannot read it
    stranger = new_user(app)
    assert stranger.http.get(f"/api/v1/workspaces/{ws}/invoices/{inv['id']}/pdf").status_code == 404


def test_pdf_text_is_searchable():
    """With compression off, the invoice number, customer and amounts appear as real text in the PDF (selectable, searchable)."""
    from app.services.invoice_pdf import render
    doc = {"number": "INV-2026-0042", "invoiceType": "tax_invoice", "invoiceDate": "2026-11-16", "dueDate": "2026-11-30", "currency": "INR", "taxMode": "gst",
           "taxLabel": "Tax", "supplyType": "intra", "placeOfSupply": "Tamil Nadu", "company": {"name": "Northwind Digital", "phone": "1"},
           "customer": {"companyName": "Globex Traders", "code": "CLT-0001"}, "renewalReference": "SVC-0001 · Term 1",
           "items": [{"description": "example.in", "quantity": "1", "unitPrice": "1000.00", "discount": "0", "taxRate": "18", "taxableAmount": "1000.00",
                      "taxAmount": "180.00", "total": "1180.00"}],
           "totals": {"subtotal": "1000.00", "discount": "0", "taxable": "1000.00", "cgst": "90.00", "sgst": "90.00", "igst": "0", "tax": "180.00", "grand": "1180.00",
                      "breakdown": [{"rate": Decimal("18"), "taxable": Decimal("1000"), "tax": Decimal("180")}]},
           "amountPaid": "0", "balanceDue": "1180.00", "amountInWords": "Indian Rupees One Thousand One Hundred Eighty Only", "stamp": None}
    import reportlab.rl_config as cfg
    old = cfg.pageCompression
    cfg.pageCompression = 0
    try:
        data = render(doc)
    finally:
        cfg.pageCompression = old
    assert data.startswith(b"%PDF") and b"INV-2026-0042" in data and b"Globex Traders" in data and b"1,180.00" in data


# ------------------------------------------------------------------ payments
def test_partial_and_full_payments_and_overdue(app):
    owner, ws, client = setup(app)
    s = service(owner, ws, client["id"])
    inv = make_invoice(owner, ws, client, [s["currentTermId"]], invoiceDate=today(-40), dueDate=today(-10))
    url = f"/workspaces/{ws}/invoices/{inv['id']}"
    assert owner.post(f"{url}/payments", {"paymentDate": today(0), "amount": "10", "method": "upi"}).status == 409, "no payments on drafts"
    owner.post(f"{url}/issue")
    assert owner.get(url).data["displayStatus"] == "overdue"
    assert owner.get(f"/workspaces/{ws}/invoices?status=overdue").meta["total"] == 1
    over = owner.post(f"{url}/payments", {"paymentDate": today(0), "amount": "5000", "method": "upi"})
    assert over.status == 400 and "more than the balance" in over.error["message"]
    p1 = owner.post(f"{url}/payments", {"paymentDate": today(0), "amount": "500", "method": "bank_transfer", "transactionRef": "NEFT-1"})
    assert p1.status == 201 and p1.data["invoice"]["status"] == "partially_paid" and p1.data["invoice"]["balanceDue"] == "680.00"
    # proof of payment, private to the workspace
    pid = p1.data["payment"]["id"]
    up = owner.raw("PUT", f"{url}/payments/{pid}/attachment", b"%PDF-1.4 proof", "application/pdf")
    assert up.status_code == 200
    assert owner.http.get(f"/api/v1{url}/payments/{pid}/attachment").content == b"%PDF-1.4 proof"
    assert owner.raw("PUT", f"{url}/payments/{pid}/attachment", b"GIF89a", "application/pdf").status_code == 400
    p2 = owner.post(f"{url}/payments", {"paymentDate": today(0), "amount": "680", "method": "cash"})
    assert p2.data["invoice"]["status"] == "paid" and p2.data["invoice"]["displayStatus"] == "paid" and p2.data["invoice"]["balanceDue"] == "0.00"
    assert len(owner.get(url).data["payments"]) == 2
    assert owner.post(f"{url}/payments", {"paymentDate": today(0), "amount": "1", "method": "cash"}).status == 409
    assert owner.post(f"{url}/cancel", {"reason": "mistake"}).status == 409, "an invoice with payments cannot be cancelled"


def test_permissions_cancellation_and_tenant_isolation(app):
    owner, ws, client = setup(app)
    s = service(owner, ws, client["id"])
    inv = make_invoice(owner, ws, client, [s["currentTermId"]], issue=True)
    manager, member = new_user(app, "mgr"), new_user(app, "mem")
    add_member(owner, ws, manager, "manager")
    add_member(owner, ws, member, "member")
    url = f"/workspaces/{ws}/invoices/{inv['id']}"
    assert member.get(url).status == 200
    assert member.post(f"/workspaces/{ws}/invoices", {"clientId": client["id"], "termIds": []}).status == 403
    assert member.put(f"/workspaces/{ws}/invoice-settings", SETTINGS).status == 403
    assert manager.put(f"/workspaces/{ws}/invoice-settings", SETTINGS).status == 403
    assert manager.post(f"{url}/cancel", {"reason": "client left"}).status == 403, "only owners/admins cancel issued invoices"
    stranger = new_user(app)
    assert stranger.get(url).status == 404
    assert stranger.get(f"/workspaces/{ws}/invoices").status == 404
    # a personal workspace has no invoicing
    assert owner.get(f"/workspaces/{owner.personal_id}/invoices").status == 403
    c = owner.post(f"{url}/cancel", {"reason": "client left"})
    assert c.status == 200 and c.data["status"] == "cancelled" and c.data["invoiceNumber"] == inv["invoiceNumber"], "the number stays on record"
    # cancelling freed the billing cycle for a new invoice
    again = make_invoice(owner, ws, client, [s["currentTermId"]])
    assert again["id"] != inv["id"]
    assert owner.get(f"/workspaces/{ws}/invoices?status=cancelled").meta["total"] == 1


# ------------------------------------------------------------------ duplicates
def test_one_invoice_per_billing_cycle_even_concurrently(app):
    owner, ws, client = setup(app, autoInvoice="issue")
    s = service(owner, ws, client["id"])
    term = s["currentTermId"]
    dup = owner.post(f"/workspaces/{ws}/invoices", {"clientId": client["id"], "termIds": [term, term]})
    assert dup.status == 400
    results, errors = [], []

    def worker():
        try:
            results.append(invoice_service.ensure_for_term(term))
        except Exception as e:  # noqa: BLE001
            errors.append(e)
    threads = [threading.Thread(target=worker) for _ in range(6)]
    [t.start() for t in threads]
    [t.join() for t in threads]
    assert not errors, errors
    assert len({r["id"] for r in results}) == 1, "every caller got the same invoice"
    n = query("SELECT count(*) AS n FROM invoice_items WHERE service_renewal_id = $1 AND NOT is_void", [term]).rows[0]["n"]
    assert n == 1
    assert results[0]["status"] == "issued"
    # staff asking for it again open the same invoice
    same = owner.post(f"/workspaces/{ws}/service-renewals/{term}/invoice", {"issue": True})
    assert same.status == 201 and same.data["id"] == results[0]["id"]
    clash = owner.post(f"/workspaces/{ws}/invoices", {"clientId": client["id"], "termIds": [term]})
    assert clash.status == 409


def test_automatic_generation_job_respects_settings(app):
    owner, ws, client = setup(app, autoInvoice="draft", autoInvoiceDays=30)
    near = service(owner, ws, client["id"], expiryDate=today(10))
    far = service(owner, ws, client["id"], expiryDate=today(200))
    invoice_service.generate_due_invoices()
    invoice_service.generate_due_invoices()   # running twice changes nothing
    rows = query("SELECT x.service_renewal_id, i.status, i.origin FROM invoice_items x JOIN invoices i ON i.id = x.invoice_id WHERE i.workspace_id = $1", [ws]).rows
    assert [(r["service_renewal_id"], r["status"], r["origin"]) for r in rows] == [(near["currentTermId"], "draft", "auto")]
    assert far["currentTermId"] not in {r["service_renewal_id"] for r in rows}


# ------------------------------------------------------------------ reminder emails
def _due_reminders(term_id):
    query("UPDATE client_notification_logs SET scheduled_for = now() - interval '1 minute', next_attempt_at = now() - interval '1 minute' "
          "WHERE service_renewal_id = $1 AND audience = 'client' AND status = 'pending'", [term_id])


def test_reminders_attach_the_same_invoice_every_time(app):
    owner, ws, client = setup(app, autoInvoice="issue")
    s = service(owner, ws, client["id"])
    term = s["currentTermId"]
    planned = query("SELECT count(*) AS n FROM client_notification_logs WHERE service_renewal_id = $1 AND audience = 'client'", [term]).rows[0]["n"]
    assert planned >= 2, "several reminder offsets are planned for the cycle"
    _due_reminders(term)
    before = len(outbox)
    out = dispatch_client_due(limit=500)
    assert out["sent"] >= 2 and out["retry"] == 0, out
    mails = [m for m in outbox[before:] if m["to"] == client["primaryEmail"].lower()]
    assert len(mails) >= 2
    invs = query("SELECT DISTINCT i.id, i.invoice_number FROM invoices i JOIN invoice_items x ON x.invoice_id = i.id WHERE x.service_renewal_id = $1", [term]).rows
    assert len(invs) == 1, "one invoice for the cycle, reused by every reminder"
    number = invs[0]["invoice_number"]
    for m in mails:
        assert m["subject"] == f"Renewal Reminder – {s['name']} – Invoice {number}"
        assert len(m["attachments"]) == 1 and m["attachments"][0]["filename"] == f"{number}.pdf" and m["attachments"][0]["content"].startswith(b"%PDF")
        assert "Invoice Number" in m["html"] and "Payment Status" in m["text"]
    logs = query("SELECT status, kind, attachment_name FROM invoice_email_logs WHERE invoice_id = $1", [invs[0]["id"]]).rows
    assert len(logs) == len(mails) and all(r["status"] == "sent" and r["kind"] == "reminder" for r in logs)
    # the queue row records what the client actually received
    q = query("SELECT subject, invoice_id FROM client_notification_logs WHERE service_renewal_id = $1 AND status = 'sent' AND audience = 'client'", [term]).rows
    assert all(r["invoice_id"] == invs[0]["id"] and number in r["subject"] for r in q)
    # planning and dispatching again sends nothing new: reminders are not duplicated
    from app.database.session import pool
    from app.services.client_schedule import schedule_for_term
    assert schedule_for_term(pool, term) == 0
    mid = len(outbox)
    dispatch_client_due(limit=500)
    assert not [m for m in outbox[mid:] if m["to"] == client["primaryEmail"].lower()]


def test_reminder_without_invoice_settings_or_with_draft_mode_is_plain(app):
    owner, ws, client = setup(app, autoInvoice="draft")
    s = service(owner, ws, client["id"])
    _due_reminders(s["currentTermId"])
    before = len(outbox)
    dispatch_client_due(limit=500)
    mails = [m for m in outbox[before:] if m["to"] == client["primaryEmail"].lower()]
    assert mails and all(not m["attachments"] and "Invoice" not in m["subject"] for m in mails), "a draft is never sent; the reminder never claims an invoice"
    st = query("SELECT i.status FROM invoices i JOIN invoice_items x ON x.invoice_id = i.id WHERE x.service_renewal_id = $1", [s["currentTermId"]]).rows
    assert [r["status"] for r in st] == ["draft"], "the draft waits for review"


def test_pdf_failure_retries_and_never_claims_an_attachment(app, monkeypatch):
    owner, ws, client = setup(app, autoInvoice="issue")
    s = service(owner, ws, client["id"])
    _due_reminders(s["currentTermId"])

    def boom(_doc):
        raise RuntimeError("renderer down")
    monkeypatch.setattr(invoice_service.invoice_pdf, "render", boom)
    before = len(outbox)
    out = dispatch_client_due(limit=500)
    assert out["retry"] >= 1, out
    assert not [m for m in outbox[before:] if m["to"] == client["primaryEmail"].lower()], "nothing is sent while the invoice is not ready"
    assert query("SELECT count(*) AS n FROM invoices WHERE workspace_id = $1", [ws]).rows[0]["n"] == 0, "the failed issue rolled back (no number used)"
    rows = query("SELECT last_error FROM client_notification_logs WHERE service_renewal_id = $1 AND audience = 'client' AND last_error IS NOT NULL", [s["currentTermId"]]).rows
    assert rows and "invoice not ready" in rows[0]["last_error"]
    # on the last attempt the client still gets a plain reminder, which says nothing about an invoice
    query("UPDATE client_notification_logs SET attempts = 4, next_attempt_at = now() - interval '1 minute' WHERE service_renewal_id = $1 AND status = 'pending' AND audience = 'client'",
          [s["currentTermId"]])
    dispatch_client_due(limit=500)
    mails = [m for m in outbox[before:] if m["to"] == client["primaryEmail"].lower()]
    assert mails and all(not m["attachments"] and "Invoice" not in m["subject"] for m in mails)
    # once the renderer is back, the next cycle's email carries the invoice
    monkeypatch.undo()
    inv = invoice_service.ensure_for_term(s["currentTermId"])
    assert inv["status"] == "issued" and inv["invoice_number"].endswith("-0001")


def test_manual_invoice_email_and_resend(app):
    owner, ws, client = setup(app)
    s = service(owner, ws, client["id"])
    inv = make_invoice(owner, ws, client, [s["currentTermId"]])
    url = f"/workspaces/{ws}/invoices/{inv['id']}"
    assert owner.post(f"{url}/send", {}).status == 409, "drafts are not emailed"
    owner.post(f"{url}/issue")
    q = owner.post(f"{url}/send", {})
    assert q.status == 200 and q.data["recipients"] == [client["primaryEmail"].lower()]
    before = len(outbox)
    dispatch_client_due(limit=500)
    m = next(m for m in outbox[before:] if m["to"] == client["primaryEmail"].lower())
    assert m["attachments"][0]["content"].startswith(b"%PDF") and "Invoice INV-" in m["subject"]
    # resend queues a new email (the earlier one is not touched)
    owner.post(f"{url}/send", {"recipients": ["accounts@globex.test"]})
    dispatch_client_due(limit=500)
    assert any(x["to"] == "accounts@globex.test" and x["attachments"] for x in outbox[before:])
    detail = owner.get(url).data
    assert [e["status"] for e in detail["emails"]] == ["sent", "sent"] and all(e["kind"] == "invoice" for e in detail["emails"])
    # cancelling withdraws emails not yet sent
    owner.post(f"{url}/send", {})
    owner.post(f"{url}/cancel", {"reason": "replaced"})
    assert query("SELECT count(*) AS n FROM client_notification_logs WHERE invoice_id = $1 AND status = 'pending'", [inv["id"]]).rows[0]["n"] == 0


def test_settings_validation_and_images(app):
    owner, ws, _client = setup(app)
    bad = owner.put(f"/workspaces/{ws}/invoice-settings", {**SETTINGS, "gstin": "123", "defaultTaxRate": "150", "numberPrefix": "IN V"})
    assert bad.status == 400 and {"gstin", "defaultTaxRate", "numberPrefix"} <= set(bad.error["details"])
    png = b"\x89PNG\r\n\x1a\n" + b"\x00" * 64
    assert owner.raw("PUT", f"/workspaces/{ws}/invoice-settings/logo", png, "image/png").status_code == 200
    assert owner.get(f"/workspaces/{ws}/invoice-settings").data["hasLogo"] is True
    assert owner.raw("PUT", f"/workspaces/{ws}/invoice-settings/logo", b"<svg/>", "image/png").status_code == 400
    # a damaged logo never breaks the PDF
    s = service(owner, ws, _client["id"])
    inv = make_invoice(owner, ws, _client, [s["currentTermId"]], issue=True)
    assert inv["hasPdf"]
    assert owner.delete(f"/workspaces/{ws}/invoice-settings/logo").data["hasLogo"] is False
