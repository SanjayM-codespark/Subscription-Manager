"""Dependents of a client: the student, unit or site a subscription is for."""
from __future__ import annotations

from app.core.errors import bad_request, conflict, not_found
from app.database.session import pool, query, sqlstate
from app.services.clients_common import log_activity


# SQL for a service name as invoices and emails show it: "Tuition Class (Asha)". Needs the aliases v (service) and s (subscription).
SERVICE_LABEL = "left(v.name || COALESCE(' (' || (SELECT dp.name FROM client_dependents dp WHERE dp.id = s.dependent_id) || ')', ''), 250)"


def _client(ws, client_id) -> None:
    if not query("SELECT 1 FROM clients WHERE id = $1 AND workspace_id = $2", [client_id, ws.id]).rowcount:
        raise not_found("Client not found")


def list_dependents(ws, client_id) -> list:
    _client(ws, client_id)
    rows = query("""SELECT d.*, (SELECT count(*) FROM client_subscriptions s WHERE s.dependent_id = d.id) AS subscriptions
                      FROM client_dependents d WHERE d.client_id = $1 AND d.workspace_id = $2 ORDER BY lower(d.name)""",
                 [client_id, ws.id]).rows
    return [{"id": r["id"], "name": r["name"], "kind": r["kind"], "notes": r["notes"], "subscriptions": int(r["subscriptions"])} for r in rows]


def save(ws, user, client_id, dependent_id, d: dict) -> list:
    _client(ws, client_id)
    values = [ws.id, client_id, d["name"], d.get("kind") or None, d.get("notes") or None]
    try:
        if dependent_id:
            done = query("UPDATE client_dependents SET name = $3, kind = $4, notes = $5 WHERE workspace_id = $1 AND client_id = $2 AND id = $6",
                         [*values, dependent_id]).rowcount
            if not done:
                raise not_found("Dependent not found")
        else:
            query("INSERT INTO client_dependents(workspace_id, client_id, name, kind, notes) VALUES ($1,$2,$3,$4,$5)", values)
    except Exception as e:  # noqa: BLE001
        if sqlstate(e) == "23505":
            raise conflict("This client already has a dependent with this name")
        raise
    log_activity(pool, workspace_id=ws.id, client_id=client_id, actor_id=user.id, action="dependent.saved", details={"name": d["name"]})
    return list_dependents(ws, client_id)


def remove(ws, user, client_id, dependent_id) -> list:
    try:
        done = query("DELETE FROM client_dependents WHERE id = $1 AND client_id = $2 AND workspace_id = $3",
                     [dependent_id, client_id, ws.id]).rowcount
    except Exception as e:  # noqa: BLE001
        if sqlstate(e) == "23503":
            raise conflict("A subscription is for this dependent, so it cannot be removed")
        raise
    if not done:
        raise not_found("Dependent not found")
    log_activity(pool, workspace_id=ws.id, client_id=client_id, actor_id=user.id, action="dependent.removed", details={})
    return list_dependents(ws, client_id)


def assert_belongs(db, client_id, dependent_id) -> None:
    if dependent_id and not db.query("SELECT 1 FROM client_dependents WHERE id = $1 AND client_id = $2", [dependent_id, client_id]).rowcount:
        raise bad_request("Validation failed", {"dependentId": "Choose a dependent of this client"})
