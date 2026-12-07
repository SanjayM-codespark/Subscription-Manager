"""The "own assigned records only" limit of the Staff role (scope 4.3.3).

A client is a staff member's own when it is assigned to them, or one of its subscriptions is. A subscription or document
is theirs when it, or its client, is. Another person's record answers 404, the same as one that does not exist.
`ws.own_user` is set only for people with that limit.
"""
from __future__ import annotations

from typing import Optional
from uuid import UUID

from app.core.errors import bad_request, not_found
from app.database.session import pool


def own_user(ws) -> Optional[str]:
    return getattr(ws, "own_user", None)   # background jobs pass a plain company object


def client_clause(alias: str, n: int) -> str:
    return (f"({alias}.assigned_user_id = ${n} OR EXISTS (SELECT 1 FROM client_subscriptions om "
            f"WHERE om.client_id = {alias}.id AND om.assigned_user_id = ${n}))")


def subscription_clause(alias: str, n: int) -> str:
    return (f"({alias}.assigned_user_id = ${n} OR EXISTS (SELECT 1 FROM clients oc "
            f"WHERE oc.id = {alias}.client_id AND oc.assigned_user_id = ${n}))")


def _literal(ws, clause, alias: str) -> str:
    """The clause as extra SQL with the user's id written in, for queries that add it to many places; "" for everyone else.
    The id comes from the session and is parsed as a UUID before it is written."""
    user_id = own_user(ws)
    return f" AND {clause(alias, 0)}".replace("$0", f"'{UUID(str(user_id))}'") if user_id else ""


def only_clients(ws, alias: str) -> str:
    return _literal(ws, client_clause, alias)


def only_subscriptions(ws, alias: str) -> str:
    return _literal(ws, subscription_clause, alias)


def only_client_id(ws, column: str) -> str:
    """For a table that only has the client's id."""
    mine = only_clients(ws, "oc0")
    return f" AND EXISTS (SELECT 1 FROM clients oc0 WHERE oc0.id = {column}{mine})" if mine else ""


def only_invoice_id(ws, column: str) -> str:
    mine = only_client_id(ws, "oi0.client_id")
    return f" AND EXISTS (SELECT 1 FROM invoices oi0 WHERE oi0.id = {column}{mine})" if mine else ""


def assert_own(ws, *, client_id=None, subscription_id=None, document_id=None, invoice_id=None, db=pool) -> None:
    user_id = own_user(ws)
    if not user_id:
        return

    def check(sql: str, id_, label: str) -> None:
        if id_ and not db.query(sql, [ws.id, id_, user_id]).rowcount:
            raise not_found(f"{label} not found")

    check(f"SELECT 1 FROM clients c WHERE c.workspace_id = $1 AND c.id = $2 AND {client_clause('c', 3)}", client_id, "Client")
    check(f"SELECT 1 FROM client_subscriptions s WHERE s.workspace_id = $1 AND s.id = $2 AND {subscription_clause('s', 3)}",
          subscription_id, "Subscription")
    check(f"SELECT 1 FROM client_documents d JOIN clients c ON c.id = d.client_id "
          f"WHERE d.workspace_id = $1 AND d.id = $2 AND {client_clause('c', 3)}", document_id, "Document")
    check(f"SELECT 1 FROM invoices i JOIN clients c ON c.id = i.client_id "
          f"WHERE i.workspace_id = $1 AND i.id = $2 AND {client_clause('c', 3)}", invoice_id, "Invoice")


def assert_member(db, workspace_id, user_id, field: str = "assignedUserId") -> None:
    if user_id and not db.query("SELECT 1 FROM workspace_members WHERE workspace_id = $1 AND user_id = $2 AND status = 'active'",
                                [workspace_id, user_id]).rowcount:
        raise bad_request("Validation failed", {field: "Choose a member of this company"})
