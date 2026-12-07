"""Bulk actions: each subscription is handled on its own, and paused ones get no automatic reminders (scope 4.6.14)."""
from app.database.session import query
from tests.helpers import add_member, new_user
from tests.test_client_subscriptions import new, setup


def test_bulk_price_reassign_pause_renew_and_export(app):
    owner, ws, url, client, service = setup(app)
    live = owner.post(url, new(client, service, activate=True)).data
    draft = owner.post(url, new(client, service, details={"Unit": "B-2"})).data
    ids = [live["id"], draft["id"]]
    bulk = lambda **b: owner.post(f"{url}/bulk", {"ids": ids, **b})  # noqa: E731

    assert bulk(action="price").status == 400
    r = bulk(action="price", percent=10)
    assert r.status == 200 and r.data["done"] == 2, r.body
    assert owner.get(f"{url}/{live['id']}").data["totalAmount"] == "1100.00"
    assert {x["amount"] for x in owner.get(f"{url}/{live['id']}/schedule").data} == {"1100.00"}

    r = bulk(action="renew", createInvoice=False)
    assert (r.data["done"], r.data["failed"]) == (1, 1), r.body   # a draft cannot be renewed
    assert any("Activate" in x["message"] for x in r.data["results"])

    assert bulk(action="pause_reminders").data["done"] == 2
    assert owner.get(f"{url}/{live['id']}").data["remindersPaused"] is True
    assert bulk(action="resume_reminders").data["done"] == 2

    staff = new_user(app, "bulkstaff")
    add_member(owner, ws, staff, "staff")
    theirs = staff.post(f"{url}/bulk", {"ids": ids, "action": "price", "percent": 5})
    assert theirs.data["done"] == 0, "not their subscriptions"
    assert staff.post(f"{url}/bulk", {"ids": ids, "action": "reassign", "assignedUserId": staff.id}).status == 403
    assert bulk(action="reassign", assignedUserId=staff.id).data["done"] == 2
    assert owner.get(f"{url}/{draft['id']}").data["assignedUserId"] == staff.id

    sheet = owner.raw("POST", f"{url}/bulk/export", ('{"ids": ["%s"]}' % live["id"]).encode(), "application/json")
    assert sheet.status_code == 200 and sheet.content.startswith(b"PK"), sheet.text[:300]
    assert query("SELECT count(*) AS n FROM client_subscriptions WHERE workspace_id = $1", [ws]).rows[0]["n"] == 3
