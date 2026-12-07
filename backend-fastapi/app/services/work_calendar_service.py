"""Working days and public holidays. A reminder rule with "move off days off" uses this calendar.

No holidays are filled in: they differ by country and state and change every year, so the company enters its own.
"""
from __future__ import annotations

from datetime import date

from app.core.errors import bad_request, conflict, not_found
from app.database.session import pool, query, sqlstate
from app.services.audit import audit
from app.utils.dates import add_days, today_in

DEFAULT_DAYS = (0, 1, 2, 3, 4)
_LONGEST_BREAK = 60


def load(db, workspace_id) -> tuple[set, set]:
    """(working weekdays, holiday dates)."""
    week = db.query("SELECT working_days FROM work_weeks WHERE workspace_id = $1", [workspace_id]).rows
    holidays = db.query("SELECT day FROM public_holidays WHERE workspace_id = $1", [workspace_id]).rows
    return set(week[0]["working_days"] if week else DEFAULT_DAYS), {str(r["day"]) for r in holidays}


def is_working(day: str, calendar: tuple) -> bool:
    return date.fromisoformat(day).weekday() in calendar[0] and day not in calendar[1]


def move_to_working(day: str, calendar: tuple, step: int = 1) -> str:
    """The first working day from `day`, going forward (step 1) or back (step -1)."""
    for _ in range(_LONGEST_BREAK):
        if is_working(day, calendar):
            return day
        day = add_days(day, step)
    return day


def get(ws) -> dict:
    working, _ = load(pool, ws.id)
    since = today_in(ws.timezone)[:4] + "-01-01"
    rows = query("SELECT id, day, name FROM public_holidays WHERE workspace_id = $1 AND day >= $2 ORDER BY day", [ws.id, since]).rows
    return {"workingDays": sorted(working), "holidays": [{"id": r["id"], "date": r["day"], "name": r["name"]} for r in rows]}


def save_week(ws, user, days: list) -> dict:
    days = sorted(set(days))
    if not days:
        raise bad_request("Validation failed", {"workingDays": "Choose at least one working day"})
    query("""INSERT INTO work_weeks(workspace_id, working_days) VALUES ($1,$2)
             ON CONFLICT (workspace_id) DO UPDATE SET working_days = EXCLUDED.working_days, updated_at = now()""", [ws.id, days])
    audit(None, workspace_id=ws.id, actor_id=user.id, action="work_calendar.week", entity_type="workspace", entity_id=ws.id,
          metadata={"days": days})
    return get(ws)


def add_holiday(ws, user, day: str, name: str) -> dict:
    try:
        query("INSERT INTO public_holidays(workspace_id, day, name) VALUES ($1,$2,$3)", [ws.id, day, name])
    except Exception as e:  # noqa: BLE001
        if sqlstate(e) == "23505":
            raise conflict("There is already a holiday on this date")
        raise
    audit(None, workspace_id=ws.id, actor_id=user.id, action="work_calendar.holiday_added", entity_type="workspace", entity_id=ws.id,
          metadata={"day": day, "name": name})
    return get(ws)


def remove_holiday(ws, user, holiday_id) -> dict:
    if not query("DELETE FROM public_holidays WHERE id = $1 AND workspace_id = $2", [holiday_id, ws.id]).rowcount:
        raise not_found("Holiday not found")
    audit(None, workspace_id=ws.id, actor_id=user.id, action="work_calendar.holiday_removed", entity_type="workspace", entity_id=ws.id,
          metadata={})
    return get(ws)
