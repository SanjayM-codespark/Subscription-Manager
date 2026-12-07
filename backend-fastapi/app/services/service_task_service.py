"""Service visits and compliance tasks (scope 4.5.9 and 4.12).

A service says what work it needs; activating (or renewing) a subscription creates the tasks for its term. Only tasks
nobody has touched are ever moved or removed by the system. Task reminders are in subscription_reminder_service.
"""
from __future__ import annotations

from typing import Optional

from app.core.errors import bad_request, conflict, forbidden, not_found
from app.database.session import pool, query, with_tx
from app.services.billing_schedule_service import _shifted
from app.services.clients_common import log_activity
from app.services.own_records import assert_member, assert_own, subscription_clause
from app.utils.dates import add_days, add_months, today_in

OPEN = ("scheduled", "confirmed", "in_progress", "rescheduled")
AHEAD_MONTHS = 12   # how far an open-ended subscription is planned
MAX_REPEATS = 240
# nobody has worked on it yet
_UNTOUCHED = ("status = 'scheduled' AND notes IS NULL "
              "AND NOT jsonb_path_exists(checklist, '$.items[*] ? (@.received == true)')")


# ------------------------------------------------------------------ the schedule of a service
def _service(db, ws, service_id) -> None:
    if not db.query("SELECT 1 FROM services WHERE id = $1 AND workspace_id = $2", [service_id, ws.id]).rowcount:
        raise not_found("Service not found")


def get_schedule(ws, service_id, db=pool) -> list:
    _service(db, ws, service_id)
    return [{"id": r["id"], "name": r["name"], "kind": r["kind"], "everyMonths": r["every_months"], "offsetDays": r["offset_days"],
             "checklist": r["checklist"]}
            for r in db.query("SELECT * FROM service_task_schedules WHERE service_id = $1 ORDER BY position", [service_id]).rows]


def save_schedule(ws, user, service_id, items: list) -> list:
    """Rows are matched by name, so tasks already created stay linked to theirs."""
    names = [i["name"].lower() for i in items]
    if len(set(names)) != len(names):
        raise bad_request("Validation failed", {"items": "Each task needs a different name"})

    def run(db):
        _service(db, ws, service_id)
        gone = [r["id"] for r in db.query("SELECT id, name FROM service_task_schedules WHERE service_id = $1", [service_id]).rows
                if r["name"].lower() not in names]
        if gone:
            db.query(f"DELETE FROM service_tasks WHERE schedule_id = ANY($1::uuid[]) AND due_date >= $2::date AND {_UNTOUCHED}",
                     [gone, today_in(ws.timezone)])
            db.query("DELETE FROM service_task_schedules WHERE id = ANY($1::uuid[])", [gone])
        for position, i in enumerate(items):
            values = [ws.id, service_id, i["name"], i["kind"], i["everyMonths"], i["offsetDays"], i["checklist"], position]
            db.query("""INSERT INTO service_task_schedules(workspace_id, service_id, name, kind, every_months, offset_days, checklist, position)
                        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
                        ON CONFLICT (service_id, lower(name)) DO UPDATE SET name = EXCLUDED.name, kind = EXCLUDED.kind,
                          every_months = EXCLUDED.every_months, offset_days = EXCLUDED.offset_days, checklist = EXCLUDED.checklist,
                          position = EXCLUDED.position""", values)
        return get_schedule(ws, service_id, db)
    return with_tx(run)


# ------------------------------------------------------------------ creating the tasks
def planned(sub: dict, item: dict, today: str) -> list:
    """[(repeat number, due date)] one schedule row gives a subscription. Repeats are counted from the start date."""
    start, expiry = sub["start_date"], sub["expiry_date"]
    if expiry and sub.get("extended_days"):
        expiry = add_days(expiry, -sub["extended_days"])
    horizon = add_months(today, AHEAD_MONTHS)
    out = []
    for n in range(MAX_REPEATS):
        if n and not item["every_months"]:
            break
        begin = add_months(start, n * item["every_months"]) if n else start
        if (expiry and begin > expiry) or (not expiry and n and begin > horizon):
            break
        out.append((n + 1, add_days(begin, item["offset_days"])))
    pauses = (sub.get("pauses") or {}).get("items", [])
    return [(n, due) for (n, _), (due, _e, _m) in zip(out, _shifted([(d, None) for _, d in out], pauses))]


def sync(db, subscription_id, today: str) -> int:
    """Brings the untouched tasks of an ACTIVE subscription in line with it. Returns how many were added."""
    found = db.query("SELECT * FROM client_subscriptions WHERE id = $1 AND status = 'active' FOR UPDATE", [subscription_id]).rows
    if not found:
        return 0
    sub = found[0]
    added = 0
    for item in db.query("SELECT * FROM service_task_schedules WHERE service_id = $1 ORDER BY position", [sub["service_id"]]).rows:
        wanted = planned(sub, item, today)
        checklist = {"items": [{"name": c, "received": False} for c in item["checklist"]]}
        for n, due in wanted:
            new = db.query(
                """INSERT INTO service_tasks(workspace_id, subscription_id, schedule_id, period_no, name, kind, due_date, assigned_user_id, checklist)
                   VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
                   ON CONFLICT (subscription_id, schedule_id, period_no) WHERE schedule_id IS NOT NULL DO NOTHING""",
                [sub["workspace_id"], sub["id"], item["id"], n, item["name"], item["kind"], due, sub["assigned_user_id"], checklist]).rowcount
            added += new
            if not new:
                db.query(f"UPDATE service_tasks SET due_date = $4 WHERE subscription_id = $1 AND schedule_id = $2 AND period_no = $3 "
                         f"AND due_date <> $4::date AND {_UNTOUCHED}", [sub["id"], item["id"], n, due])
        db.query(f"DELETE FROM service_tasks WHERE subscription_id = $1 AND schedule_id = $2 AND period_no > $3 AND {_UNTOUCHED}",
                 [sub["id"], item["id"], len(wanted)])
    return added


def cancel_between(db, subscription_id, start: str, end: Optional[str] = None) -> None:
    """Work that is no longer owed (cancellation, or a suspension that did not extend the term). Kept, marked cancelled."""
    db.query("UPDATE service_tasks SET status = 'cancelled' WHERE subscription_id = $1 AND status = ANY($2::text[]) "
             "AND status <> 'in_progress' AND due_date >= $3::date AND ($4::date IS NULL OR due_date < $4::date)",
             [subscription_id, list(OPEN), start, end])


def sync_all() -> int:
    """Worker job: keeps open-ended subscriptions planned a year ahead."""
    rows = query("""SELECT s.id, w.timezone FROM client_subscriptions s JOIN workspaces w ON w.id = s.workspace_id
                     WHERE s.status = 'active' AND s.expiry_date IS NULL
                       AND EXISTS (SELECT 1 FROM service_task_schedules t WHERE t.service_id = s.service_id)""").rows
    return sum(with_tx(lambda db, r=r: sync(db, r["id"], today_in(r["timezone"]))) for r in rows)


# ------------------------------------------------------------------ working with tasks
_SELECT = """SELECT t.*, s.seq_no AS subscription_no, s.status AS subscription_status, s.client_id, s.service_id,
       c.company_name, v.name AS service_name, u.full_name AS assigned_name
  FROM service_tasks t
  JOIN client_subscriptions s ON s.id = t.subscription_id
  JOIN clients c ON c.id = s.client_id
  JOIN services v ON v.id = s.service_id
  LEFT JOIN users u ON u.id = t.assigned_user_id
 WHERE t.workspace_id = $1"""


def _limit(ws, user_id, params: list) -> str:
    """Technicians see the tasks given to them; Staff also those of their own subscriptions."""
    if ws.role not in ("staff", "technician"):
        return ""
    params.append(user_id)
    n = len(params)
    return f" AND (t.assigned_user_id = ${n}" + (f" OR {subscription_clause('s', n)})" if ws.role == "staff" else ")")


def _dto(r, today: str) -> dict:
    return {"id": r["id"], "subscriptionId": r["subscription_id"], "subscriptionNumber": r["subscription_no"],
            "subscriptionSuspended": r["subscription_status"] == "suspended", "clientId": r["client_id"], "clientName": r["company_name"],
            "serviceId": r["service_id"], "serviceName": r["service_name"], "name": r["name"], "kind": r["kind"], "dueDate": r["due_date"],
            "status": r["status"], "overdue": r["status"] in OPEN and r["due_date"] < today, "assignedUserId": r["assigned_user_id"],
            "assignedName": r["assigned_name"], "notes": r["notes"], "checklist": r["checklist"]["items"], "completedAt": r["completed_at"]}


def list_tasks(ws, user_id, f: dict) -> list:
    params: list = [ws.id]
    sql = _SELECT + _limit(ws, user_id, params)
    for value, clause in ((f.get("dateFrom"), "t.due_date >= ${}::date"), (f.get("to"), "t.due_date <= ${}::date"),
                          (f.get("assignedUserId"), "t.assigned_user_id = ${}"), (f.get("serviceId"), "s.service_id = ${}"),
                          (f.get("subscriptionId"), "t.subscription_id = ${}")):
        if value:
            params.append(value)
            sql += " AND " + clause.format(len(params))
    if f.get("status"):
        params.append(list(OPEN) if f["status"] == "open" else [f["status"]])
        sql += f" AND t.status = ANY(${len(params)}::text[])"
    today = today_in(ws.timezone)
    return [_dto(r, today) for r in query(f"{sql} ORDER BY t.due_date, lower(c.company_name), t.name LIMIT 1000", params).rows]


def _one(db, ws, user_id, task_id) -> dict:
    params: list = [ws.id, task_id]
    rows = db.query(f"{_SELECT} AND t.id = $2{_limit(ws, user_id, params)}", params).rows
    if not rows:
        raise not_found("Task not found")
    return rows[0]


def create(ws, user, d: dict) -> dict:
    def run(db):
        assert_own(ws, subscription_id=d["subscriptionId"], db=db)
        rows = db.query("SELECT * FROM client_subscriptions WHERE id = $1 AND workspace_id = $2", [d["subscriptionId"], ws.id]).rows
        if not rows:
            raise not_found("Subscription not found")
        if rows[0]["status"] == "cancelled":
            raise conflict("This subscription is cancelled")
        assignee = d.get("assignedUserId") or rows[0]["assigned_user_id"]
        assert_member(db, ws.id, d.get("assignedUserId"))
        new = db.query("""INSERT INTO service_tasks(workspace_id, subscription_id, name, kind, due_date, assigned_user_id, checklist)
                          VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id""",
                       [ws.id, d["subscriptionId"], d["name"], d["kind"], d["dueDate"], assignee,
                        {"items": [{"name": c, "received": False} for c in d["checklist"]]}]).rows[0]
        log_activity(db, workspace_id=ws.id, client_id=rows[0]["client_id"], actor_id=user.id, action="task.created",
                     details={"id": new["id"], "name": d["name"]})
        return _dto(_one(db, ws, user.id, new["id"]), today_in(ws.timezone))
    return with_tx(run)


def update(ws, user, task_id, patch: dict) -> dict:
    """Only the fields sent are changed. Moving the date marks the task rescheduled unless a status is sent too."""
    def run(db):
        db.query("SELECT 1 FROM service_tasks WHERE id = $1 AND workspace_id = $2 FOR UPDATE", [task_id, ws.id])
        old = _one(db, ws, user.id, task_id)
        changes: dict = {}
        if "notes" in patch:
            changes["notes"] = patch["notes"] or None
        if patch.get("checklist") is not None:
            changes["checklist"] = {"items": patch["checklist"]}
        if patch.get("status"):
            changes["status"] = patch["status"]
        if patch.get("dueDate") and patch["dueDate"] != old["due_date"]:
            changes["due_date"] = patch["dueDate"]
            if changes.get("status", old["status"]) in ("scheduled", "confirmed", "missed"):
                changes["status"] = "rescheduled"
        if "assignedUserId" in patch and patch["assignedUserId"] != old["assigned_user_id"]:
            if ws.role == "technician":
                raise forbidden("Ask a manager to give this task to someone else")
            assert_member(db, ws.id, patch["assignedUserId"])
            changes["assigned_user_id"] = patch["assignedUserId"]
        if not changes:
            return _dto(old, today_in(ws.timezone))
        values = [task_id, *changes.values()]
        sets = [f"{column} = ${i + 2}" for i, column in enumerate(changes)]
        if changes.get("status") == "done" and old["status"] != "done":
            values.append(user.id)
            sets.append(f"completed_at = now(), completed_by = ${len(values)}")
        elif changes.get("status") and changes["status"] != "done":
            sets.append("completed_at = NULL, completed_by = NULL")
        db.query(f"UPDATE service_tasks SET {', '.join(sets)} WHERE id = $1", values)
        if changes.get("status") and changes["status"] != old["status"]:
            from app.services.subscription_reminder_service import queue_visit_update   # it imports modules that import this one
            queue_visit_update(db, ws.id, task_id, changes["status"])
        log_activity(db, workspace_id=ws.id, client_id=old["client_id"], actor_id=user.id, action="task.updated",
                     details={"id": task_id, "name": old["name"], "status": changes.get("status", old["status"])})
        return _dto(_one(db, ws, user.id, task_id), today_in(ws.timezone))
    return with_tx(run)


def remove(ws, user, task_id) -> None:
    def run(db):
        old = _one(db, ws, user.id, task_id)
        if old["schedule_id"]:
            raise conflict("This task comes from the service schedule. Set its status to Cancelled instead.")
        db.query("DELETE FROM service_tasks WHERE id = $1", [task_id])
    with_tx(run)


def generate(ws, subscription_id) -> dict:
    """For subscriptions that were active before their service had a task schedule."""
    def run(db):
        assert_own(ws, subscription_id=subscription_id, db=db)
        rows = db.query("SELECT status, service_id FROM client_subscriptions WHERE id = $1 AND workspace_id = $2", [subscription_id, ws.id]).rows
        if not rows:
            raise not_found("Subscription not found")
        if rows[0]["status"] != "active":
            raise conflict("Tasks are created for active subscriptions only")
        if not db.query("SELECT 1 FROM service_task_schedules WHERE service_id = $1", [rows[0]["service_id"]]).rowcount:
            raise conflict("This service has no task schedule yet. Add one in the Service Catalogue.")
        return {"added": sync(db, subscription_id, today_in(ws.timezone))}
    return with_tx(run)
