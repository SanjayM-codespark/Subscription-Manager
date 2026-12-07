"""Service task schedules, tasks created for a term, who may touch them (scope 4.5.9 and 4.12)."""
from app.database.session import pool, query
from app.services.service_task_service import planned
from app.services.subscription_reminder_service import queue_due, stop_reason
from tests.helpers import add_member, new_user, today
from tests.test_client_subscriptions import new, setup

SCHEDULE = {"items": [{"name": "Lift visit", "kind": "visit", "everyMonths": 3, "checklist": []},
                      {"name": "Annual certificate", "kind": "compliance", "offsetDays": 30, "checklist": ["Old certificate", "Site photos"]}]}


def company(app, **over):
    owner, ws, url, client, service = setup(app)
    base = f"/workspaces/{ws}"
    r = owner.put(f"{base}/catalogue-services/{service['id']}/task-schedule", SCHEDULE)
    assert r.status == 200, r.body
    sub = owner.post(url, new(client, service, activate=True, **over))
    assert sub.status == 201, sub.body
    tasks = lambda who=owner, q="": who.get(f"{base}/service-tasks?subscriptionId={sub.data['id']}{q}").data  # noqa: E731
    return owner, ws, base, url, client, service, sub.data, tasks


def dates(items, name):
    return [t["dueDate"] for t in items if t["name"] == name and t["status"] != "cancelled"]


def test_planned_dates():
    sub = {"start_date": "2027-01-31", "expiry_date": "2027-12-31"}
    assert [d for _, d in planned(sub, {"every_months": 3, "offset_days": 0}, "2027-01-01")] == ["2027-01-31", "2027-04-30", "2027-07-31", "2027-10-31"]
    assert planned(sub, {"every_months": None, "offset_days": 10}, "2027-01-01") == [(1, "2027-02-10")]
    open_ended = {"start_date": "2027-01-01", "expiry_date": None}
    assert len(planned(open_ended, {"every_months": 1, "offset_days": 0}, "2027-01-01")) == 13


def test_tasks_follow_the_subscription(app):
    owner, ws, base, url, client, service, sub, tasks = company(app)
    assert dates(tasks(), "Lift visit") == ["2027-01-01", "2027-04-01", "2027-07-01", "2027-10-01"]
    certificate = next(t for t in tasks() if t["name"] == "Annual certificate")
    assert certificate["dueDate"] == "2027-01-31" and [c["received"] for c in certificate["checklist"]] == [False, False]
    assert owner.post(f"{base}/service-tasks/generate", {"subscriptionId": sub["id"]}).data == {"added": 0}

    first = tasks()[0]
    moved = owner.patch(f"{base}/service-tasks/{first['id']}", {"dueDate": "2027-01-05"})
    assert moved.status == 200 and moved.data["status"] == "rescheduled", moved.body
    done = owner.patch(f"{base}/service-tasks/{first['id']}", {"status": "done", "notes": "All fine"}).data
    assert done["status"] == "done" and done["completedAt"] and not done["overdue"]
    assert owner.delete(f"{base}/service-tasks/{first['id']}").status == 409

    gone = owner.post(f"{url}/{sub['id']}/cancel", {"reason": "Stop", "effectiveDate": "2027-05-01"})
    assert gone.status == 200, gone.body
    assert dates(tasks(), "Lift visit") == ["2027-01-05", "2027-04-01"]


def test_roles_see_only_what_they_should(app):
    owner, ws, base, url, client, service, sub, tasks = company(app)
    technician, other, viewer = new_user(app, "tech"), new_user(app, "tech2"), new_user(app, "view")
    for who, role in ((technician, "technician"), (other, "technician"), (viewer, "viewer")):
        add_member(owner, ws, who, role)
    first, second = tasks()[0], tasks()[1]
    assert tasks(technician) == []
    assert owner.patch(f"{base}/service-tasks/{first['id']}", {"assignedUserId": technician.id}).status == 200
    assert [t["id"] for t in tasks(technician)] == [first["id"]]
    ticked = [{"name": "Old certificate", "received": True}]
    assert technician.patch(f"{base}/service-tasks/{first['id']}", {"status": "in_progress", "checklist": ticked}).status == 200
    assert technician.patch(f"{base}/service-tasks/{first['id']}", {"assignedUserId": other.id}).status == 403
    assert technician.patch(f"{base}/service-tasks/{second['id']}", {"status": "done"}).status == 404
    assert technician.post(f"{base}/service-tasks", {"subscriptionId": sub["id"], "name": "x", "dueDate": today(1)}).status == 403
    assert len(tasks(viewer)) == len(tasks()) and viewer.patch(f"{base}/service-tasks/{first['id']}", {"status": "done"}).status == 403

    assert owner.delete(f"{base}/members/{technician.id}?reassignTo={other.id}").status == 200
    assert [t["id"] for t in tasks(other)] == [first["id"]]

    report = owner.get(f"{base}/subscription-reports/tasks?from=2027-01-01&to=2027-12-31").data
    assert len(report["rows"]) == len(tasks())


def test_extra_task_and_schedule_changes(app):
    owner, ws, base, url, client, service, sub, tasks = company(app)
    extra = owner.post(f"{base}/service-tasks", {"subscriptionId": sub["id"], "name": "Emergency call", "dueDate": today(2)})
    assert extra.status == 201, extra.body
    schedule = f"{base}/catalogue-services/{service['id']}/task-schedule"
    assert owner.put(schedule, {"items": [SCHEDULE["items"][0], SCHEDULE["items"][0]]}).status == 400
    assert owner.put(schedule, {"items": [SCHEDULE["items"][0]]}).status == 200
    assert {t["name"] for t in tasks()} == {"Lift visit", "Emergency call"}
    assert len(dates(tasks(), "Lift visit")) == 4, "saving the schedule again keeps the tasks"
    assert owner.delete(f"{base}/service-tasks/{extra.data['id']}").status == 200


def test_reminders_before_a_task_and_visit_messages(app):
    owner, ws, base, url, client, service, sub, tasks = company(app)
    api = f"{base}/subscription-reminders"
    rule = next(r for r in owner.get(api).data["rules"] if r["type"] == "task")
    assert [(s["offsetDays"], s["recipients"]) for s in rule["steps"]] == [(-3, "both"), (-1, "both")]
    saved = owner.put(f"{api}/rules/{rule['id']}", {"name": rule["name"], "type": "task", "sendTime": "00:00", "skipWeekends": False, "steps": rule["steps"]})
    assert saved.status == 200, saved.body
    assert owner.put(f"{api}/settings", {"enabled": True, "minGapHours": 0}).status == 200

    task = owner.post(f"{base}/service-tasks", {"subscriptionId": sub["id"], "name": "Boiler check", "dueDate": today(3),
                                                "assignedUserId": owner.id, "checklist": ["Key"]}).data
    mails = lambda: query("SELECT message_code, audience, recipient_email, body_text, status, id FROM client_notification_logs "  # noqa: E731
                          "WHERE task_id = $1 ORDER BY message_code", [task["id"]]).rows
    assert queue_due(workspace_id=ws) >= 2
    assert [(m["message_code"], m["audience"]) for m in mails()] == [("task_due", "client"), ("task_due_staff", "internal")]
    assert "Still needed: Key." in mails()[0]["body_text"] and mails()[1]["recipient_email"] == owner.email.lower()
    queue_due(workspace_id=ws)
    assert len(mails()) == 2, "queued once only"
    assert [u["type"] for u in owner.get(f"{api}/subscriptions/{sub['id']}").data["upcoming"] if u["type"] == "task"], "listed"

    row = query("SELECT * FROM client_notification_logs WHERE task_id = $1 LIMIT 1", [task["id"]]).rows[0]
    assert stop_reason(pool, row) is None
    assert owner.patch(f"{base}/service-tasks/{task['id']}", {"status": "confirmed"}).status == 200
    assert "visit_scheduled" in [m["message_code"] for m in mails()]
    assert owner.patch(f"{base}/service-tasks/{task['id']}", {"status": "done"}).status == 200
    assert "visit_done" in [m["message_code"] for m in mails()]
    assert stop_reason(pool, row) == "task changed"


def test_no_visit_message_while_automatic_reminders_are_off(app):
    owner, ws, base, url, client, service, sub, tasks = company(app)
    first = tasks()[0]
    assert owner.patch(f"{base}/service-tasks/{first['id']}", {"status": "done"}).status == 200
    assert query("SELECT count(*) AS n FROM client_notification_logs WHERE task_id = $1", [first["id"]]).rows[0]["n"] in (0, "0")
