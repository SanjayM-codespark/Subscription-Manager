"""Client subscriptions: term, amounts, detail fields, statuses and access."""
from app.services.client_subscription_service import amounts, term_expiry
from tests.helpers import add_member, new_company, new_user, today, uniq


def test_expiry_handles_normal_and_month_end_terms():
    assert term_expiry("2027-01-01", 12) == "2027-12-31"
    assert term_expiry("2027-01-15", 1) == "2027-02-14"
    assert term_expiry("2027-01-31", 1) == "2027-02-28"
    assert term_expiry("2028-02-29", 12) == "2029-02-28"
    assert term_expiry("2027-11-30", 3) == "2028-02-29"
    assert term_expiry("2027-01-01", None) is None


def test_amounts():
    assert amounts("2", "100.00", "percent", "10", "8") == {"discount": "20.00", "tax": "14.40", "total": "194.40"}
    assert amounts("1", "1000", "amount", "0", "0")["total"] == "1000.00"


def setup(app, **service):
    owner = new_user(app, "sub")
    ws = new_company(owner)
    base = f"/workspaces/{ws}"
    client = owner.post(f"{base}/clients", {"companyName": f"Kumar {uniq()}", "contactPerson": "Kumar", "primaryEmail": f"k-{uniq()}@x.test",
                                            "phone": "+60 12 345 6789"}).data
    s = owner.post(f"{base}/catalogue-services", {
        "name": f"Rental {uniq()}", "code": f"r{uniq()}", "defaultPrice": "1000.00", "billingCycle": "monthly", "termMonths": 12, "graceDays": 5,
        "fields": [{"label": "Unit", "required": True}, {"label": "Deposit", "type": "number"}], **service}).data
    return owner, ws, f"{base}/client-subscriptions", client, s


def new(client, service, **over):
    return {"clientId": client["id"], "serviceId": service["id"], "startDate": "2027-01-01", "details": {"Unit": "A-12", "Deposit": "2000"}, **over}


def test_create_activate_edit_and_cancel(app):
    owner, ws, url, client, service = setup(app)
    r = owner.post(url, new(client, service))
    assert r.status == 201, r.body
    s = r.data
    assert (s["status"], s["expiryDate"], s["firstInvoiceDate"], s["totalAmount"]) == ("draft", "2027-12-31", "2026-12-25", "1000.00")
    assert s["details"] == {"Unit": "A-12", "Deposit": "2000"} and s["billingCycle"] == "monthly"
    assert owner.post(f"{url}/{s['id']}/activate").data["status"] == "active"
    assert owner.post(f"{url}/{s['id']}/activate").status == 409
    body = {"startDate": "2027-01-01", "details": {"Unit": "B-1"}, "unitPrice": "1100"}
    edited = owner.put(f"{url}/{s['id']}", body)
    assert edited.status == 200, edited.body
    assert edited.data["totalAmount"] == "1100.00" and edited.data["details"] == {"Unit": "B-1"}
    gone = owner.post(f"{url}/{s['id']}/cancel", {"reason": "Moved out"})
    assert gone.data["status"] == "cancelled" and gone.data["cancelReason"] == "Moved out"
    assert owner.put(f"{url}/{s['id']}", body).status == 409


def test_validation_and_expiry_override(app):
    owner, ws, url, client, service = setup(app)
    assert "details.Unit" in owner.post(url, new(client, service, details={})).error["details"]
    assert owner.post(url, new(client, service, details={"Unit": "1", "Deposit": "lots"})).status == 400
    assert "expiryReason" in owner.post(url, new(client, service, expiryDate="2028-01-31")).error["details"]
    kept = owner.post(url, new(client, service, expiryDate="2028-01-31", expiryReason="One free month"))
    assert kept.status == 201 and kept.data["expiryDate"] == "2028-01-31"
    assert owner.post(url, new(client, service, discountValue="5000")).status == 400
    owner.patch(f"/workspaces/{ws}/catalogue-services/{service['id']}/status", {"isActive": False})
    assert owner.post(url, new(client, service)).status == 400


def test_statuses_follow_the_dates_and_catalogue_edits_do_not_change_agreements(app):
    owner, ws, url, client, service = setup(app, termMonths=1)

    def status(start):
        return owner.post(url, new(client, service, startDate=start, activate=True)).data["status"]

    assert status(today(-5)) == "due_soon"
    assert status(today(-33)) == "grace"
    assert status(today(-90)) == "expired"
    assert [x["status"] for x in owner.get(f"{url}?status=grace").data] == ["grace"]
    kept = owner.get(f"{url}?status=expired").data[0]
    owner.put(f"/workspaces/{ws}/catalogue-services/{service['id']}", {
        "name": service["name"], "code": service["code"], "defaultPrice": "9999", "billingCycle": "yearly", "termMonths": 24})
    after = owner.get(f"{url}/{kept['id']}").data
    assert (after["unitPrice"], after["billingCycle"], after["termMonths"]) == ("1000.00", "monthly", 1)


def test_access_rules(app):
    owner, ws, url, client, service = setup(app)
    sub = owner.post(url, new(client, service)).data
    member = new_user(app)
    add_member(owner, ws, member, "member")
    assert member.get(url).status == 200 and member.post(url, new(client, service)).status == 403
    assert new_user(app).get(url).status == 404
    other = new_company(owner)
    assert owner.get(f"/workspaces/{other}/client-subscriptions/{sub['id']}").status == 404
    assert owner.post(f"/workspaces/{other}/client-subscriptions", new(client, service)).status == 400
    assert owner.post(url, new(client, service, assignedUserId=new_user(app).id)).status == 400
