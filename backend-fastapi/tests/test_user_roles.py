"""Roles of scope section 3, and the Staff limit to their own records (4.3)."""
from tests.helpers import add_member, new_user, uniq
from tests.test_client_subscriptions import new, setup


def company(app, *roles):
    owner, ws, url, theirs, service = setup(app)
    people = {}
    for role in roles:
        people[role] = new_user(app, role)
        add_member(owner, ws, people[role], role)
    return owner, f"/workspaces/{ws}", url, theirs, service, people


def client_body(**over):
    return {"companyName": f"Own {uniq()}", "contactPerson": "A", "primaryEmail": f"a-{uniq()}@x.test", "phone": "+60 12 000 0000", **over}


def names(who, base):
    return [c["companyName"] for c in who.get(f"{base}/clients").data]


def test_staff_see_and_change_only_their_own_records(app):
    owner, base, url, other, service, people = company(app, "staff")
    staff = people["staff"]
    other_sub = owner.post(url, new(other, service, activate=True)).data
    assert names(staff, base) == [] and staff.get(url).data == []
    for path in (f"{base}/clients/{other['id']}", f"{base}/clients/{other['id']}/contacts", f"{url}/{other_sub['id']}",
                 f"{url}/{other_sub['id']}/schedule", f"{base}/client-documents?clientId={other['id']}",
                 f"{base}/subscription-reminders/subscriptions/{other_sub['id']}"):
        assert staff.get(path).status == 404, path
    assert staff.post(url, new(other, service)).status == 404
    assert staff.post(f"{url}/{other_sub['id']}/cancel", {"reason": "x"}).status == 404
    assert staff.post(f"{base}/subscription-reminders/send", {"template": "upcoming_renewal", "subscriptionId": other_sub["id"]}).status == 404

    mine = staff.post(f"{base}/clients", client_body())
    assert mine.status == 201, mine.body
    assert mine.data["assignedUserId"] == staff.id
    sub = staff.post(url, new(mine.data, service, assignedUserId=owner.id))
    assert sub.status == 201 and sub.data["assignedUserId"] == staff.id, sub.body
    assert names(staff, base) == [mine.data["companyName"]]
    assert [c["name"] for c in staff.get(f"{base}/clients/options").data] == [mine.data["companyName"]]
    assert [s["id"] for s in staff.get(url).data] == [sub.data["id"]]
    assert staff.patch(f"{base}/clients/{mine.data['id']}", {"assignedUserId": owner.id}).status == 403

    # assigning the client hands it over
    assert owner.patch(f"{base}/clients/{other['id']}", {"assignedUserId": staff.id}).status == 200
    assert staff.get(f"{url}/{other_sub['id']}").status == 200 and len(names(staff, base)) == 2


def test_what_each_role_may_open(app):
    owner, base, url, client, service, people = company(app, "staff", "accounts", "technician", "viewer", "manager")
    expected = {  # path: roles that may read it
        f"{base}/clients": {"staff", "accounts", "technician", "viewer", "manager"},
        f"{base}/catalogue-services": {"staff", "accounts", "viewer", "manager"},
        f"{base}/invoices": {"staff", "accounts", "viewer", "manager"},
        f"{base}/subscription-dashboard": {"staff", "accounts", "viewer", "manager"},
        f"{base}/subscription-reports": {"staff", "accounts", "viewer", "manager"},
        f"{base}/client-services": {"accounts", "viewer", "manager"},
        f"{base}/dashboard": {"accounts", "viewer", "manager"},
        f"{base}/subscription-reminders": {"manager"},
        f"{base}/audit-logs": {"manager"},
        f"{base}/client-import/export": {"manager"},
        f"{base}": {"staff", "accounts", "technician", "viewer", "manager"},
        f"{base}/members": {"staff", "accounts", "technician", "viewer", "manager"},
    }
    for path, allowed in expected.items():
        for role, who in people.items():
            got = who.get(path).status
            assert got == (200 if role in allowed else 403), f"{role} {path} {got}"
    for role in ("accounts", "technician", "viewer"):
        assert people[role].post(f"{base}/clients", client_body()).status == 403, role
        assert people[role].post(url, new(client, service)).status == 403, role
    assert people["staff"].post(f"{base}/catalogue-services", {}).status in (400, 403)
    assert people["accounts"].post(f"{base}/client-payments", {}).status == 400, "may record payments"
    assert people["viewer"].post(f"{base}/client-payments", {}).status == 403


def test_removing_a_person_hands_their_work_over(app):
    owner, base, url, client, service, people = company(app, "staff", "manager")
    staff, manager = people["staff"], people["manager"]
    mine = staff.post(f"{base}/clients", client_body()).data
    sub = staff.post(url, new(mine, service)).data
    assert owner.delete(f"{base}/members/{staff.id}?reassignTo={staff.id}").status == 400
    assert owner.delete(f"{base}/members/{staff.id}?reassignTo={new_user(app).id}").status == 400
    r = owner.delete(f"{base}/members/{staff.id}?reassignTo={manager.id}")
    assert r.status == 200, r.body
    assert owner.get(f"{base}/clients/{mine['id']}").data["assignedUserId"] == manager.id
    assert owner.get(f"{url}/{sub['id']}").data["assignedUserId"] == manager.id
    assert staff.get(f"{base}/clients").status == 404
    assert owner.patch(f"{base}/clients/{mine['id']}", {"assignedUserId": staff.id}).status == 400
