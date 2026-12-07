"""The daily digest: off until switched on, once a day, own records for Staff (scope 4.10.13)."""
from datetime import datetime, timezone

from app.database.session import query
from app.notifications.mailer import outbox
from app.services.digest_service import send_due
from tests.helpers import add_member, new_user, today
from tests.test_client_subscriptions import new, setup


def test_digest(app):
    owner, ws, url, client, service = setup(app)
    base = f"/workspaces/{ws}"
    api = f"{base}/daily-digest"
    sub = owner.post(url, new(client, service, activate=True)).data
    owner.post(f"{base}/service-tasks", {"subscriptionId": sub["id"], "name": "Inspect lift", "dueDate": today(0)})
    staff, viewer = new_user(app, "dstaff"), new_user(app, "dview")
    add_member(owner, ws, staff, "staff")
    add_member(owner, ws, viewer, "viewer")
    late = datetime.now(timezone.utc).replace(hour=23, minute=59)
    mine = lambda who: [m for m in outbox if m["to"] == who.email and m["subject"].startswith("Daily summary")]  # noqa: E731

    assert owner.get(api).data == {"enabled": False, "sendTime": "08:30"}
    send_due(late, ws)
    assert mine(owner) == []
    assert owner.put(api, {"enabled": True, "sendTime": "00:00"}).status == 200
    assert owner.put(api, {"enabled": True, "sendTime": "25:00"}).status == 400
    assert viewer.put(api, {"enabled": False}).status == 403 and staff.post(f"{api}/send-to-me").status == 403

    assert send_due(workspace_id=ws) == 1, "the staff member has nothing of their own yet"
    assert "Inspect lift" in mine(owner)[0]["text"] and mine(staff) == [] and mine(viewer) == []
    assert send_due(workspace_id=ws) == 0, "once a day"

    query("DELETE FROM digest_sends WHERE workspace_id = $1", [ws])
    assert owner.patch(f"{base}/clients/{client['id']}", {"assignedUserId": staff.id}).status == 200
    assert send_due(workspace_id=ws) == 2 and "Inspect lift" in mine(staff)[0]["text"]

    asked = owner.post(f"{api}/send-to-me")
    assert asked.status == 200 and asked.data["sent"] is True, asked.body
