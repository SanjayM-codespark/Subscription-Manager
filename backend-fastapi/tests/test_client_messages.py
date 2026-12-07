"""Welcome, activation and cancellation emails: off by default, only for the events asked for."""
from app.database.session import query
from tests.helpers import add_member, new_user, uniq
from tests.test_client_subscriptions import new, setup


def test_client_event_emails(app):
    owner, ws, url, client, service = setup(app)
    base = f"/workspaces/{ws}"
    api = f"{base}/client-messages"
    codes = lambda: sorted(r["message_code"] for r in query(  # noqa: E731
        "SELECT message_code FROM client_notification_logs WHERE workspace_id = $1 AND template = 'client_message'", [ws]).rows)
    body = lambda **over: {"companyName": f"New {uniq()}", "contactPerson": "N", "primaryEmail": f"n-{uniq()}@x.test",  # noqa: E731
                           "phone": "+60 12 111 1111", **over}

    assert owner.get(api).data == {"welcome": False, "activation": False, "cancellation": False}
    owner.post(f"{base}/clients", body())
    first = owner.post(url, new(client, service, activate=True)).data
    assert codes() == [], "nothing is sent until switched on"
    assert owner.post(f"{base}/clients", body(sendWelcome=True)).status == 201
    assert codes() == ["client_welcome"], "asked for this client only"

    assert owner.put(api, {"welcome": True, "activation": True, "cancellation": True}).status == 200
    owner.post(f"{base}/clients", body(sendWelcome=False))
    assert codes() == ["client_welcome"]
    owner.post(f"{base}/clients", body())
    draft = owner.post(url, new(client, service)).data
    assert owner.post(f"{url}/{draft['id']}/cancel", {"reason": "typo"}).status == 200
    assert codes() == ["client_welcome", "client_welcome"], "a draft that never started says nothing"
    assert owner.post(url, new(client, service, activate=True)).status == 201
    assert owner.post(f"{url}/{first['id']}/cancel", {"reason": "left"}).status == 200
    assert codes() == ["client_welcome", "client_welcome", "subscription_activated", "subscription_cancelled"]

    viewer = new_user(app, "msgview")
    add_member(owner, ws, viewer, "viewer")
    assert viewer.put(api, {"welcome": False, "activation": False, "cancellation": False}).status == 403
    names = [t["code"] for t in owner.get(f"{base}/subscription-reminders/templates").data]
    assert {"client_welcome", "subscription_activated", "subscription_cancelled"} <= set(names)
