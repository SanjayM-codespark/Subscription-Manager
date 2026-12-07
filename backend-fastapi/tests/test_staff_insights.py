"""Staff see the dashboard and reports for their own records only (scope section 3)."""
from app.services import flow_reports_service as reports
from tests.helpers import add_member, new_user, today
from tests.test_subscription_invoices import prepare

PRIVATE = ("receivable-forecast", "receivable-month", "aging", "collections", "renewals-due", "renewal-rate", "lapsed", "mrr",
           "contract-value", "revenue", "tasks", "reminder-delivery", "missing-documents")


def test_staff_figures_cover_only_their_own_clients(app):
    owner, base, sub_url, _ = prepare(app)
    ws = base.split("/")[-1]
    client_id = owner.get(sub_url).data["clientId"]
    made = owner.post(f"{base}/invoices", {"clientId": client_id, "items": [{"description": "Repair", "unitPrice": "150.00"}], "issue": True})
    assert made.status == 201, made.body
    paid = owner.post(f"{base}/client-payments", {"clientId": client_id, "paymentDate": today(0), "amount": "40.00", "method": "cash"})
    assert paid.status == 201, paid.body
    staff = new_user(app, "figures")
    add_member(owner, ws, staff, "staff")
    api = f"{base}/subscription-reports"

    def figures(who):
        d = who.get(f"{base}/subscription-dashboard")
        assert d.status == 200, d.body
        return d.data

    theirs = figures(owner)
    assert theirs["collections"][-1]["amount"] == "40.00" and owner.get(f"{base}/subscription-reports/collections").data["rows"]
    mine = figures(staff)
    assert theirs["figures"]["activeSubscriptions"] + theirs["figures"]["startingLater"] == 1
    assert mine["figures"]["activeSubscriptions"] + mine["figures"]["startingLater"] == 0
    assert all(r["amount"] == "0.00" for r in mine["forecast"] + mine["collections"])
    assert mine["emailsToday"]["count"] == 0 and mine["overdueInvoices"]["count"] == 0

    assert len(reports.catalog()) == len(PRIVATE) + 1, "a new report must be added to this test"
    money = {"receivable-forecast"}   # always twelve month rows
    for key in PRIVATE:
        r = staff.get(f"{api}/{key}?from=2020-01-01&to=2030-12-31")
        assert r.status == 200, (key, r.body)
        if key in money:
            assert all(row[1] == "0.00" for row in r.data["rows"]), key
        else:
            assert r.data["rows"] == [], key
        assert owner.get(f"{api}/{key}?from=2020-01-01&to=2030-12-31").status == 200, key
    assert staff.get(f"{api}/statement?clientId={client_id}").status == 404

    # once the client is theirs, it shows
    assert owner.patch(f"{base}/clients/{client_id}", {"assignedUserId": staff.id}).status == 200
    now = figures(staff)["figures"]
    assert now["activeSubscriptions"] + now["startingLater"] == 1
    assert staff.get(f"{api}/statement?clientId={client_id}").status == 200
    assert staff.get(f"{api}/contract-value").data["rows"] and staff.get(f"{api}/collections").data["rows"]
    assert figures(staff)["collections"][-1]["amount"] == "40.00"
