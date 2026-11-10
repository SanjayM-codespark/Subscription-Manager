"""Renewals and their periods (modules/renewals/service.js)."""
from __future__ import annotations

from typing import Optional

from app.core.errors import bad_request, conflict, forbidden, not_found
from app.database.session import pool, query, with_tx
from app.services.audit import audit
from app.services.entitlements import assert_within_limit, usage, workspace_entitlements
from app.services.payment_service import insert_payment
from app.services.reminders import (cancel_pending, dismiss_reminders, enqueue, recipients_for,
                                    schedule_for_period)
from app.utils.dates import next_period, today_in
from app.utils.pagination import page_rows

# Derived, date-based condition (kept separate from the persisted lifecycle status).
_COND = """CASE
  WHEN r.status <> 'active' THEN NULL
  WHEN cp.id IS NULL OR cp.period_start > $TODAY THEN 'renewed'
  WHEN r.expiry_date < $TODAY THEN 'expired'
  WHEN r.expiry_date = $TODAY THEN 'due_today'
  ELSE 'upcoming' END"""


def renewal_dto(r) -> dict:
    return {
        "id": r["id"], "number": r["seq_no"], "workspaceId": r["workspace_id"], "categoryId": r["category_id"],
        "categoryName": r.get("category_name"), "name": r["name"], "vendor": r["vendor"], "description": r["description"],
        "referenceNumber": r["reference_number"], "startDate": r["start_date"], "expiryDate": r["expiry_date"],
        "frequency": r["frequency"], "customIntervalMonths": r["custom_interval_months"], "expectedCost": r["expected_cost"],
        "currency": r["currency"], "autoRenew": r["auto_renew"], "assignedUserId": r["assigned_user_id"],
        "assignedUserName": r.get("assigned_name"), "ownerUserId": r["owner_user_id"], "contactName": r["contact_name"],
        "contactEmail": r["contact_email"], "contactPhone": r["contact_phone"], "notes": r["notes"], "status": r["status"],
        "condition": r.get("condition"), "currentPeriodId": r.get("current_period_id"), "createdBy": r["created_by"],
        "createdAt": r["created_at"], "updatedAt": r["updated_at"],
    }


_SELECT = f"""
  SELECT r.*, c.name AS category_name, u.full_name AS assigned_name, cp.id AS current_period_id,
         {_COND.replace('$TODAY', '$2::date')} AS condition
    FROM renewals r
    LEFT JOIN categories c ON c.id = r.category_id
    LEFT JOIN users u ON u.id = r.assigned_user_id
    LEFT JOIN renewal_periods cp ON cp.renewal_id = r.id AND cp.status = 'current'"""


def _assert_member(db, workspace_id, user_id, label) -> None:
    if not user_id:
        return
    if not db.query("SELECT 1 FROM workspace_members WHERE workspace_id = $1 AND user_id = $2 AND status = 'active'", [workspace_id, user_id]).rowcount:
        raise bad_request(f"{label} must be an active member of this workspace")


def _assert_category(db, workspace_id, category_id) -> None:
    if not category_id:
        return
    if not db.query("SELECT 1 FROM categories WHERE id = $1 AND is_active AND (workspace_id = $2 OR workspace_id IS NULL)", [category_id, workspace_id]).rowcount:
        raise bad_request("Unknown category")


def create(ws, user, d: dict, ip) -> dict:
    def run(db):
        # serialise creates per workspace so parallel requests cannot pass the plan limit together
        db.query("SELECT 1 FROM workspaces WHERE id = $1 FOR UPDATE", [ws.id])
        assert_within_limit(workspace_entitlements(db, ws.id), "maxActiveRenewals", usage.active_renewals(db, ws.id))
        _assert_category(db, ws.id, d.get("categoryId"))
        _assert_member(db, ws.id, d.get("assignedUserId"), "Assigned employee")
        _assert_member(db, ws.id, d.get("ownerUserId"), "Responsible user")
        currency = d.get("currency") or ws.currency
        r = db.query(
            """INSERT INTO renewals(workspace_id, category_id, name, vendor, description, reference_number, start_date, expiry_date,
         frequency, custom_interval_months, expected_cost, currency, auto_renew, assigned_user_id, owner_user_id,
         contact_name, contact_email, contact_phone, notes, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) RETURNING *""",
            [ws.id, d.get("categoryId"), d["name"], d.get("vendor"), d.get("description"), d.get("referenceNumber"), d["startDate"],
             d["expiryDate"], d["frequency"], d.get("customIntervalMonths"), d.get("expectedCost") or "0", currency,
             d.get("autoRenew") if d.get("autoRenew") is not None else False, d.get("assignedUserId"), d.get("ownerUserId"),
             d.get("contactName"), d.get("contactEmail"), d.get("contactPhone"), d.get("notes"), user.id],
        ).rows[0]
        p = db.query(
            """INSERT INTO renewal_periods(renewal_id, workspace_id, period_start, period_end, cost, currency)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING id""",
            [r["id"], ws.id, r["start_date"], r["expiry_date"], r["expected_cost"], r["currency"]],
        ).rows[0]
        schedule_for_period(db, p["id"])
        audit(db, workspace_id=ws.id, actor_id=user.id, action="renewal.created", entity_type="renewal", entity_id=r["id"], ip=ip)
        return get_one(ws, r["id"], db)
    return with_tx(run)


def get_one(ws, id_, db=None) -> dict:
    db = db or pool
    today = today_in(ws.timezone)
    rows = db.query(f"{_SELECT} WHERE r.workspace_id = $1 AND r.id = $3", [ws.id, today, id_]).rows
    if not rows:
        raise not_found("Renewal not found")
    return renewal_dto(rows[0])


_SORTS = {"expiry": "expiry_date", "name": "lower(name)", "cost": "expected_cost", "created": "created_at"}


def list_renewals(ws, f: dict):
    today = today_in(ws.timezone)
    params: list = [ws.id, today]
    where: list[str] = []

    def add(sql, v):
        params.append(v)
        where.append(sql.replace("?", f"${len(params)}"))

    if f.get("q"):
        params.append("%" + __import__("re").sub(r"([%_\\])", r"\\\1", f["q"]) + "%")
        n = len(params)
        where.append(f"(name ILIKE ${n} OR vendor ILIKE ${n} OR reference_number ILIKE ${n})")
    if f.get("categoryId"):
        add("category_id = ?", f["categoryId"])
    if f.get("assignedUserId"):
        add("assigned_user_id = ?", f["assignedUserId"])
    if f.get("status"):
        add("status = ?", f["status"])
    else:
        where.append("status <> 'archived'")
    if f.get("condition"):
        add("condition = ?", f["condition"])
    if f.get("expiryFrom"):
        add("expiry_date >= ?", f["expiryFrom"])
    if f.get("expiryTo"):
        add("expiry_date <= ?", f["expiryTo"])
    where_sql = f"WHERE {' AND '.join(where)}" if where else ""
    sql = (f"SELECT *, COUNT(*) OVER() AS total FROM ({_SELECT} WHERE r.workspace_id = $1) x {where_sql} "
           f"ORDER BY {_SORTS[f['sort']]} {'DESC' if f['order'] == 'desc' else 'ASC'}, id")
    rows, meta = page_rows(sql, params, f["page"], f["pageSize"])
    return [renewal_dto(r) for r in rows], meta


def _lock_renewal(db, ws, id_):
    rows = db.query("SELECT * FROM renewals WHERE id = $1 AND workspace_id = $2 FOR UPDATE", [id_, ws.id]).rows
    if not rows:
        raise not_found("Renewal not found")
    return rows[0]


_COLS = {
    "categoryId": "category_id", "name": "name", "vendor": "vendor", "description": "description", "referenceNumber": "reference_number",
    "startDate": "start_date", "expiryDate": "expiry_date", "frequency": "frequency", "customIntervalMonths": "custom_interval_months",
    "expectedCost": "expected_cost", "currency": "currency", "autoRenew": "auto_renew", "assignedUserId": "assigned_user_id",
    "ownerUserId": "owner_user_id", "contactName": "contact_name", "contactEmail": "contact_email", "contactPhone": "contact_phone", "notes": "notes",
}


def update(ws, user, id_, patch: dict, ip) -> dict:
    def run(db):
        cur = _lock_renewal(db, ws, id_)
        if cur["status"] != "active":
            raise conflict("Only active renewals can be edited")
        if "categoryId" in patch:
            _assert_category(db, ws.id, patch["categoryId"])
        if "assignedUserId" in patch:
            _assert_member(db, ws.id, patch["assignedUserId"], "Assigned employee")
        if "ownerUserId" in patch:
            _assert_member(db, ws.id, patch["ownerUserId"], "Responsible user")
        merged = {"startDate": cur["start_date"], "expiryDate": cur["expiry_date"], "frequency": cur["frequency"],
                  "customIntervalMonths": cur["custom_interval_months"], **patch}
        if merged["expiryDate"] < merged["startDate"]:
            raise bad_request("Expiry date cannot be before the start date")
        if merged["frequency"] == "custom" and not merged["customIntervalMonths"]:
            raise bad_request("Custom frequency needs an interval in months")
        if merged["frequency"] != "custom":
            patch["customIntervalMonths"] = None
        sets, vals = [], [id_, ws.id]
        for k, col in _COLS.items():
            if k not in patch:
                continue
            vals.append(patch[k])
            sets.append(f"{col} = ${len(vals)}")
        if not sets:
            return get_one(ws, id_, db)
        db.query(f"UPDATE renewals SET {', '.join(sets)} WHERE id = $1 AND workspace_id = $2", vals)
        # keep the open period in sync with edited dates/cost, then re-plan its reminders
        after = db.query("SELECT * FROM renewals WHERE id = $1", [id_]).rows[0]
        per = db.query("SELECT id FROM renewal_periods WHERE renewal_id = $1 AND status = 'current'", [id_]).rows
        if per:
            db.query(
                """UPDATE renewal_periods SET period_end = $2, cost = $3, currency = $4,
                period_start = LEAST(period_start, $2::date) WHERE id = $1""",
                [per[0]["id"], after["expiry_date"], after["expected_cost"], after["currency"]])
            cancel_pending(db, period_id=per[0]["id"])
            schedule_for_period(db, per[0]["id"])
        audit(db, workspace_id=ws.id, actor_id=user.id, action="renewal.updated", entity_type="renewal", entity_id=id_,
              metadata={"fields": list(patch.keys())}, ip=ip)
        return get_one(ws, id_, db)
    return with_tx(run)


def _set_lifecycle(ws, user, id_, status, ip) -> dict:
    def run(db):
        cur = _lock_renewal(db, ws, id_)
        if cur["status"] == status:
            return get_one(ws, id_, db)
        if cur["status"] == "archived":
            raise conflict("Archived renewals cannot change state")
        db.query("UPDATE renewals SET status = $3 WHERE id = $1 AND workspace_id = $2", [id_, ws.id, status])
        if status == "cancelled":
            db.query("UPDATE renewal_periods SET status = 'cancelled' WHERE renewal_id = $1 AND status = 'current'", [id_])
        cancel_pending(db, renewal_id=id_)
        dismiss_reminders(db, renewal_id=id_)
        audit(db, workspace_id=ws.id, actor_id=user.id, action=f"renewal.{status}", entity_type="renewal", entity_id=id_, ip=ip)
        return get_one(ws, id_, db)
    return with_tx(run)


def cancel(ws, user, id_, ip):
    return _set_lifecycle(ws, user, id_, "cancelled", ip)


def archive(ws, user, id_, ip):
    return _set_lifecycle(ws, user, id_, "archived", ip)


def complete(ws, user, id_, inp: dict, ip) -> dict:
    """Completes the current period, optionally records the payment, and opens the next period (one transaction)."""
    def run(db):
        r = _lock_renewal(db, ws, id_)
        if ws.assigneeOnly and r["assigned_user_id"] != user.id:
            raise forbidden()
        if r["status"] != "active":
            raise conflict("Only active renewals can be completed")
        rows = db.query("SELECT * FROM renewal_periods WHERE renewal_id = $1 AND workspace_id = $2 AND status = 'current' FOR UPDATE", [id_, ws.id]).rows
        if not rows:
            raise conflict("This renewal has no open period to complete")
        cur = rows[0]
        db.query("UPDATE renewal_periods SET status = 'completed', completed_at = now() WHERE id = $1", [cur["id"]])
        payment = None
        if inp.get("payment"):
            payment = insert_payment(db, ws, user, {"renewalId": id_, "periodId": cur["id"], "currency": cur["currency"], **inp["payment"]})
        cancel_pending(db, period_id=cur["id"])
        dismiss_reminders(db, period_id=cur["id"])
        nxt = next_period(cur["period_end"], r["frequency"], r["custom_interval_months"])
        next_id = None
        if nxt:
            cost = inp.get("nextCost") or r["expected_cost"]
            next_id = db.query(
                """INSERT INTO renewal_periods(renewal_id, workspace_id, period_start, period_end, cost, currency)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING id""",
                [id_, ws.id, nxt["start"], nxt["end"], cost, r["currency"]]).rows[0]["id"]
            db.query("UPDATE renewals SET expiry_date = $3, expected_cost = $4 WHERE id = $1 AND workspace_id = $2", [id_, ws.id, nxt["end"], cost])
            schedule_for_period(db, next_id)
        for uid in recipients_for(db, r):
            enqueue(db, workspaceId=ws.id, userId=uid, renewalId=id_, periodId=cur["id"], kind="completion", channel="in_app",
                    title=f"{r['name']} renewed", body=f"Next period ends {nxt['end']}." if nxt else "Marked complete (one-time item).",
                    link=f"/renewals/{id_}", dedupeKey=f"done:{cur['id']}:{uid}:in_app")
        audit(db, workspace_id=ws.id, actor_id=user.id, action="renewal.completed", entity_type="renewal", entity_id=id_,
              metadata={"periodId": cur["id"], "nextPeriodId": next_id, "paymentId": payment["id"] if payment else None}, ip=ip)
        return {"renewal": get_one(ws, id_, db), "completedPeriodId": cur["id"], "nextPeriodId": next_id, "payment": payment}
    return with_tx(run)


def list_periods(ws, id_) -> list:
    get_one(ws, id_)
    rows = query(
        """SELECT p.*, COALESCE(SUM(pay.amount) FILTER (WHERE pay.status = 'confirmed'), 0) AS paid_total,
            COUNT(pay.id) FILTER (WHERE pay.status = 'confirmed') AS payment_count
       FROM renewal_periods p LEFT JOIN payments pay ON pay.renewal_period_id = p.id
      WHERE p.renewal_id = $1 AND p.workspace_id = $2 GROUP BY p.id ORDER BY p.period_start DESC""",
        [id_, ws.id]).rows
    return [{"id": p["id"], "number": p["seq_no"], "renewalId": p["renewal_id"], "periodStart": p["period_start"], "periodEnd": p["period_end"],
             "cost": p["cost"], "currency": p["currency"], "status": p["status"], "completedAt": p["completed_at"],
             "paidTotal": p["paid_total"], "paymentCount": int(p["payment_count"]), "createdAt": p["created_at"]} for p in rows]


def bulk(ws, user, ids: list, action: str, ip) -> dict:
    from app.core.errors import AppError
    done = []
    for id_ in ids:
        try:
            (cancel if action == "cancel" else archive)(ws, user, id_, ip)
            done.append(id_)
        except AppError as e:
            if e.status not in (404, 409):
                raise
    return {"processed": len(done), "skipped": len(ids) - len(done)}
