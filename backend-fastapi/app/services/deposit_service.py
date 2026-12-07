"""Deposits held for a client (scope 4.8.8). They are never counted as money collected or as revenue."""
from __future__ import annotations

from decimal import Decimal

from app.core.errors import bad_request, conflict, not_found
from app.database.session import query, with_tx
from app.services.audit import audit
from app.services.clients_common import log_activity
from app.services.own_records import assert_own
from app.utils.dates import today_in

_SELECT = """SELECT d.*, s.seq_no AS subscription_no, u.full_name AS recorded_name,
       COALESCE((SELECT sum(m.amount) FROM client_deposit_movements m WHERE m.deposit_id = d.id), 0) AS used
  FROM client_deposits d LEFT JOIN client_subscriptions s ON s.id = d.subscription_id LEFT JOIN users u ON u.id = d.recorded_by
 WHERE d.workspace_id = $1 AND d.client_id = $2"""


def list_deposits(ws, client_id) -> list:
    assert_own(ws, client_id=client_id)
    rows = query(f"{_SELECT} ORDER BY d.seq_no DESC", [ws.id, client_id]).rows
    moves: dict = {}
    for m in query("""SELECT m.* FROM client_deposit_movements m JOIN client_deposits d ON d.id = m.deposit_id
                       WHERE d.workspace_id = $1 AND d.client_id = $2 ORDER BY m.moved_on, m.created_at""", [ws.id, client_id]).rows:
        moves.setdefault(m["deposit_id"], []).append({"id": m["id"], "kind": m["kind"], "amount": m["amount"], "date": m["moved_on"],
                                                      "reason": m["reason"]})
    return [{"id": r["id"], "number": f"DEP-{int(r['seq_no']):04d}", "subscriptionId": r["subscription_id"],
             "subscriptionNumber": r["subscription_no"], "receivedOn": r["received_on"], "amount": r["amount"], "currency": r["currency"],
             "method": r["method"], "reference": r["reference"], "notes": r["notes"], "recordedByName": r["recorded_name"],
             "held": str(Decimal(r["amount"]) - Decimal(r["used"])), "movements": moves.get(r["id"], [])} for r in rows]


def _not_in_future(ws, day: str, field: str) -> None:
    if day > today_in(ws.timezone):
        raise bad_request("Validation failed", {field: "The date cannot be in the future"})


def create(ws, user, d: dict) -> list:
    _not_in_future(ws, d["receivedOn"], "receivedOn")
    if Decimal(d["amount"]) <= 0:
        raise bad_request("Validation failed", {"amount": "Enter an amount above zero"})

    def run(db):
        assert_own(ws, client_id=d["clientId"], db=db)
        if not db.query("SELECT 1 FROM clients WHERE id = $1 AND workspace_id = $2", [d["clientId"], ws.id]).rowcount:
            raise not_found("Client not found")
        if d.get("subscriptionId") and not db.query("SELECT 1 FROM client_subscriptions WHERE id = $1 AND workspace_id = $2 AND client_id = $3",
                                                    [d["subscriptionId"], ws.id, d["clientId"]]).rowcount:
            raise bad_request("Validation failed", {"subscriptionId": "Choose a subscription of this client"})
        new = db.query("""INSERT INTO client_deposits(workspace_id, client_id, subscription_id, received_on, amount, currency, method, reference,
                             notes, recorded_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id""",
                       [ws.id, d["clientId"], d.get("subscriptionId"), d["receivedOn"], d["amount"], ws.currency, d["method"],
                        d.get("reference"), d.get("notes"), user.id]).rows[0]
        log_activity(db, workspace_id=ws.id, client_id=d["clientId"], actor_id=user.id, action="deposit.recorded",
                     details={"id": new["id"], "amount": str(d["amount"])})
    with_tx(run)
    return list_deposits(ws, d["clientId"])


def _locked(db, ws, deposit_id) -> dict:
    rows = db.query("SELECT * FROM client_deposits WHERE id = $1 AND workspace_id = $2 FOR UPDATE", [deposit_id, ws.id]).rows
    if not rows:
        raise not_found("Deposit not found")
    assert_own(ws, client_id=rows[0]["client_id"], db=db)
    return rows[0]


def move(ws, user, deposit_id, d: dict) -> list:
    """Refund to the client, or a deduction we keep."""
    _not_in_future(ws, d["date"], "date")

    def run(db):
        deposit = _locked(db, ws, deposit_id)
        used = db.query("SELECT COALESCE(sum(amount), 0) AS n FROM client_deposit_movements WHERE deposit_id = $1", [deposit_id]).rows[0]["n"]
        held = Decimal(deposit["amount"]) - Decimal(used)
        amount = Decimal(d["amount"])
        if amount <= 0 or amount > held:
            raise bad_request("Validation failed", {"amount": f"Enter an amount up to {held}"})
        if d["date"] < deposit["received_on"]:
            raise bad_request("Validation failed", {"date": "This is before the deposit was received"})
        db.query("INSERT INTO client_deposit_movements(deposit_id, kind, amount, moved_on, reason, recorded_by) VALUES ($1,$2,$3,$4,$5,$6)",
                 [deposit_id, d["kind"], d["amount"], d["date"], d["reason"], user.id])
        log_activity(db, workspace_id=ws.id, client_id=deposit["client_id"], actor_id=user.id, action=f"deposit.{d['kind']}",
                     details={"id": deposit_id, "amount": str(d["amount"]), "reason": d["reason"]})
        return deposit["client_id"]
    return list_deposits(ws, with_tx(run))


def remove(ws, user, deposit_id) -> None:
    """Only to undo a wrong entry that nothing has happened to."""
    def run(db):
        deposit = _locked(db, ws, deposit_id)
        if db.query("SELECT 1 FROM client_deposit_movements WHERE deposit_id = $1", [deposit_id]).rowcount:
            raise conflict("Money has already been refunded or deducted from this deposit")
        db.query("DELETE FROM client_deposits WHERE id = $1", [deposit_id])
        audit(db, workspace_id=ws.id, actor_id=user.id, action="deposit.deleted", entity_type="client", entity_id=deposit["client_id"],
              metadata={"amount": str(deposit["amount"])})
    with_tx(run)
