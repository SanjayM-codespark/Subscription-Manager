"""Reminders move off weekends and public holidays (scope 4.2.5, 4.10.5)."""
from app.database.session import pool
from app.services import work_calendar_service as calendar
from app.services.subscription_reminder_service import _send_day
from tests.helpers import add_member, new_user
from tests.test_client_subscriptions import setup

# 2027-01-01 is a Friday
WEEK = ({0, 1, 2, 3, 4}, {"2027-01-04"})


def test_send_day_moves_off_days_off():
    assert _send_day("2027-01-01", 1, False, WEEK) == "2027-01-02", "the rule did not ask to move"
    assert _send_day("2027-01-01", 1, True, WEEK) == "2027-01-05", "Saturday, Sunday and a Monday holiday are skipped"
    # a "before" reminder never lands after the date it warns about
    assert _send_day("2027-01-03", -1, True, WEEK) == "2027-01-01"
    # a Sunday-to-Thursday week
    assert _send_day("2027-01-01", 0, True, ({6, 0, 1, 2, 3}, set())) == "2027-01-03"


def test_calendar_settings(app):
    owner, ws, *_ = setup(app)
    api = f"/workspaces/{ws}/work-calendar"
    assert owner.get(api).data == {"workingDays": [0, 1, 2, 3, 4], "holidays": []}
    assert owner.put(api, {"workingDays": []}).status == 400
    assert owner.put(api, {"workingDays": [5, 0, 1, 2, 3, 4]}).data["workingDays"] == [0, 1, 2, 3, 4, 5]
    added = owner.post(f"{api}/holidays", {"date": "2099-01-01", "name": "New Year"})
    assert added.status == 201 and added.data["holidays"][0]["name"] == "New Year", added.body
    assert owner.post(f"{api}/holidays", {"date": "2099-01-01", "name": "Again"}).status == 409
    assert calendar.load(pool, ws) == ({0, 1, 2, 3, 4, 5}, {"2099-01-01"})
    viewer = new_user(app, "calview")
    add_member(owner, ws, viewer, "viewer")
    assert viewer.post(f"{api}/holidays", {"date": "2099-02-01", "name": "x"}).status == 403
    assert owner.delete(f"{api}/holidays/{added.data['holidays'][0]['id']}").data["holidays"] == []
