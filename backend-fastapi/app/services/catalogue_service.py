"""Service catalogue: what a company sells, defined once and reused by subscriptions (scope 4.5)."""
from __future__ import annotations

from app.core.errors import bad_request, conflict, not_found
from app.database.session import pool, query, sqlstate, with_tx
from app.services.clients_common import log_activity
from app.utils.pagination import like_pattern, page_rows

_SELECT = """SELECT s.*, c.name AS category_name FROM services s
  LEFT JOIN service_categories c ON c.id = s.category_id WHERE s.workspace_id = $1"""

# column order shared by insert and update
_COLUMNS = ("name", "code", "category_id", "description", "default_price", "tax_applicable", "billing_cycle", "cycle_months",
            "term_months", "billing_mode", "invoice_lead_days", "payment_terms_days", "grace_days")
_KEYS = ("name", "code", "categoryId", "description", "defaultPrice", "taxApplicable", "billingCycle", "cycleMonths",
         "termMonths", "billingMode", "invoiceLeadDays", "paymentTermsDays", "graceDays")


def _dto(r) -> dict:
    out = {key: r[column] for key, column in zip(_KEYS, _COLUMNS)}
    out.update(id=r["id"], number=r["seq_no"], currency=r["currency"], categoryName=r["category_name"], isActive=r["is_active"])
    return out


def list_services(ws, f: dict):
    sql, params = _SELECT, [ws.id]
    if f.get("q"):
        params.append(like_pattern(f["q"]))
        sql += f" AND (s.name ILIKE ${len(params)} OR s.code ILIKE ${len(params)})"
    if f.get("status"):
        params.append(f["status"] == "active")
        sql += f" AND s.is_active = ${len(params)}"
    sql = f"SELECT x.*, COUNT(*) OVER() AS total FROM ({sql}) x ORDER BY lower(x.name)"
    rows, meta = page_rows(sql, params, f["page"], f["pageSize"])
    return [_dto(r) for r in rows], meta


def options(ws) -> list:
    """Active services for drop-downs (not paged)."""
    rows = query("SELECT id, name, code FROM services WHERE workspace_id = $1 AND is_active ORDER BY lower(name)", [ws.id]).rows
    return [{"id": r["id"], "name": r["name"], "code": r["code"]} for r in rows]


def get_one(ws, id_, db=pool) -> dict:
    rows = db.query(f"{_SELECT} AND s.id = $2", [ws.id, id_]).rows
    if not rows:
        raise not_found("Service not found")
    out = _dto(rows[0])
    out["fields"] = [{"label": r["label"], "type": r["field_type"], "options": r["options"], "required": r["required"]}
                     for r in db.query("SELECT * FROM service_fields WHERE service_id = $1 ORDER BY position", [id_]).rows]
    out["documents"] = [r["name"] for r in db.query("SELECT name FROM service_documents WHERE service_id = $1 ORDER BY position", [id_]).rows]
    return out


def _check_category(db, ws, category_id, current=None) -> None:
    """The category must be a default or one of ours; an inactive one is only kept if the service already has it."""
    if not category_id or category_id == current:
        return
    if not db.query("SELECT 1 FROM service_categories WHERE id = $1 AND is_active AND (workspace_id = $2 OR workspace_id IS NULL)",
                    [category_id, ws.id]).rowcount:
        raise bad_request("Unknown category", {"categoryId": "Choose a category from the list"})


def _save_children(db, ws, service_id, d: dict) -> None:
    db.query("DELETE FROM service_fields WHERE service_id = $1", [service_id])
    db.query("DELETE FROM service_documents WHERE service_id = $1", [service_id])
    for i, f in enumerate(d["fields"]):
        db.query("""INSERT INTO service_fields(workspace_id, service_id, label, field_type, options, required, position)
                    VALUES ($1,$2,$3,$4,$5,$6,$7)""",
                 [ws.id, service_id, f["label"], f["type"], f["options"] if f["type"] == "dropdown" else [], f["required"], i])
    for i, name in enumerate(d["documents"]):
        db.query("INSERT INTO service_documents(workspace_id, service_id, name, position) VALUES ($1,$2,$3,$4)", [ws.id, service_id, name, i])


def _clash(e: Exception) -> Exception:
    return conflict("A service with this name or code already exists") if sqlstate(e) == "23505" else e


def create(ws, user, d: dict) -> dict:
    def run(db):
        _check_category(db, ws, d.get("categoryId"))
        values = [d.get(k) for k in _KEYS]
        marks = ",".join(f"${i}" for i in range(1, len(values) + 4))
        id_ = db.query(f"INSERT INTO services(workspace_id, currency, created_by, {','.join(_COLUMNS)}) VALUES ({marks}) RETURNING id",
                       [ws.id, ws.currency, user.id, *values]).rows[0]["id"]
        _save_children(db, ws, id_, d)
        log_activity(db, workspace_id=ws.id, actor_id=user.id, action="catalogue_service.created", details={"id": id_, "name": d["name"]})
        return get_one(ws, id_, db)

    try:
        return with_tx(run)
    except Exception as e:  # noqa: BLE001
        raise _clash(e)


def update(ws, user, id_, d: dict) -> dict:
    def run(db):
        current = get_one(ws, id_, db)
        _check_category(db, ws, d.get("categoryId"), current["categoryId"])
        sets = ",".join(f"{c} = ${i}" for i, c in enumerate(_COLUMNS, start=3))
        db.query(f"UPDATE services SET {sets} WHERE id = $1 AND workspace_id = $2", [id_, ws.id, *[d.get(k) for k in _KEYS]])
        _save_children(db, ws, id_, d)
        log_activity(db, workspace_id=ws.id, actor_id=user.id, action="catalogue_service.updated", details={"id": id_, "name": d["name"]})
        return get_one(ws, id_, db)

    try:
        return with_tx(run)
    except Exception as e:  # noqa: BLE001
        raise _clash(e)


def set_active(ws, user, id_, active: bool) -> dict:
    if not query("UPDATE services SET is_active = $3 WHERE id = $1 AND workspace_id = $2 RETURNING id", [id_, ws.id, active]).rowcount:
        raise not_found("Service not found")
    log_activity(pool, workspace_id=ws.id, actor_id=user.id, action="catalogue_service.activated" if active else "catalogue_service.deactivated",
                 details={"id": id_})
    return get_one(ws, id_)
