"""Dependents under a client, and which one a subscription is for (scope 4.4.12)."""
from app.database.session import query
from tests.helpers import add_member, new_user, uniq
from tests.test_client_subscriptions import new, setup


def test_dependents_and_their_subscriptions(app):
    owner, ws, url, client, service = setup(app)
    base = f"/workspaces/{ws}"
    api = f"{base}/clients/{client['id']}/dependents"
    made = owner.post(api, {"name": "Asha", "kind": "Student"})
    assert made.status == 201, made.body
    asha = made.data[0]
    assert owner.post(api, {"name": "asha"}).status == 409
    assert owner.put(f"{api}/{asha['id']}", {"name": "Asha K", "kind": "Student"}).data[0]["name"] == "Asha K"

    other = owner.post(f"{base}/clients", {"companyName": f"Other {uniq()}", "contactPerson": "O", "primaryEmail": f"o-{uniq()}@x.test",
                                           "phone": "+60 12 222 2222"}).data
    assert owner.post(url, new(other, service, dependentId=asha["id"])).status == 400, "another client's dependent"

    s = owner.post(url, new(client, service, dependentId=asha["id"], activate=True))
    assert s.status == 201 and s.data["dependentName"] == "Asha K", s.body
    assert owner.get(api).data[0]["subscriptions"] == 1
    assert owner.delete(f"{api}/{asha['id']}").status == 409
    renewed = owner.post(f"{url}/{s.data['id']}/renew", {"createInvoice": False, "sendConfirmation": False})
    assert renewed.status in (200, 201), renewed.body
    assert {x["dependentName"] for x in owner.get(url).data} == {"Asha K"}, "a renewal is for the same person"

    staff, viewer = new_user(app, "depstaff"), new_user(app, "depview")
    add_member(owner, ws, staff, "staff")
    add_member(owner, ws, viewer, "viewer")
    assert staff.get(api).status == 404
    assert viewer.get(api).status == 200 and viewer.post(api, {"name": "x"}).status == 403


def test_invoices_and_emails_name_the_dependent(app):
    owner, ws, url, client, service = setup(app)
    base = f"/workspaces/{ws}"
    asha = owner.post(f"{base}/clients/{client['id']}/dependents", {"name": "Asha"}).data[0]
    assert owner.put(f"{base}/client-messages", {"welcome": False, "activation": True, "cancellation": False}).status == 200
    s = owner.post(url, new(client, service, dependentId=asha["id"], activate=True)).data
    plain = owner.post(url, new(client, service, activate=True)).data
    label = f"{service['name']} (Asha)"

    mails = {r["subscription_id"]: r["subject"] for r in query(
        "SELECT subscription_id, subject FROM client_notification_logs WHERE workspace_id = $1 AND template = 'client_message'", [ws]).rows}
    assert mails[s["id"]] == f"Your {label} is active" and mails[plain["id"]] == f"Your {service['name']} is active"

    row = owner.get(f"{url}/{s['id']}/schedule").data[0]
    invoice = owner.post(f"{base}/billing-schedules/{row['id']}/invoice", {"issue": True})
    assert invoice.status in (200, 201), invoice.body
    assert invoice.data["items"][0]["description"] == label
