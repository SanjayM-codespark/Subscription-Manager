"""One action on several subscriptions (scope 4.6.14). Each is done on its own, so one that cannot be done does not stop
the others; the answer says what happened to every one."""
from __future__ import annotations

from decimal import ROUND_HALF_UP, Decimal

from app.core.errors import AppError, bad_request, conflict, forbidden
from app.core.logging import logger
from app.database.session import query, with_tx
from app.services import billing_schedule_service as schedule
from app.services import client_subscription_service as subs
from app.services import subscription_renewal_service as renewals
from app.services.clients_common import log_activity
from app.services.own_records import assert_member, assert_own
from app.utils.dates import today_in
from app.utils.permissions import can


def _label(s: dict) -> str:
    return f"SUB-{int(s['number']):04d} {s['clientName']}"


def _price(ws, user, sub_id, percent: Decimal) -> str:
    """The unit price goes up. Periods already invoiced keep their amount; the rest of the schedule follows."""
    def run(db):
        old = subs._locked(db, ws, sub_id)
        if old["status"] == "cancelled" or subs._renewed(db, sub_id):
            raise conflict("Cancelled or already renewed, so the price is not changed")
        price = (Decimal(old["unit_price"]) * (100 + percent) / 100).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
        money = subs.amounts(old["quantity"], price, old["discount_type"], old["discount_value"], old["tax_rate"])
        db.query("UPDATE client_subscriptions SET unit_price = $2, discount_amount = $3, tax_amount = $4, total_amount = $5 WHERE id = $1",
                 [sub_id, price, money["discount"], money["tax"], money["total"]])
        schedule.sync(db, sub_id, today_in(ws.timezone))
        log_activity(db, workspace_id=ws.id, client_id=old["client_id"], actor_id=user.id, action="client_subscription.updated",
                     details={"id": sub_id, "changes": {"unit_price": {"from": str(old["unit_price"]), "to": str(price)}}})
        return f"Unit price {old['unit_price']} to {price}"
    return with_tx(run)


def _reassign(ws, user, sub_id, assignee) -> str:
    def run(db):
        old = subs._locked(db, ws, sub_id)
        assert_member(db, ws.id, assignee)
        db.query("UPDATE client_subscriptions SET assigned_user_id = $2 WHERE id = $1", [sub_id, assignee])
        # tasks that were with the previous person, and not started, move along
        db.query("UPDATE service_tasks SET assigned_user_id = $2 WHERE subscription_id = $1 AND status = 'scheduled' "
                 "AND assigned_user_id IS NOT DISTINCT FROM $3::uuid", [sub_id, assignee, old["assigned_user_id"]])
        log_activity(db, workspace_id=ws.id, client_id=old["client_id"], actor_id=user.id, action="client_subscription.updated",
                     details={"id": sub_id, "changes": {"assigned_user_id": {"from": str(old["assigned_user_id"]), "to": str(assignee)}}})
    with_tx(run)
    return "Reassigned"


def _pause(ws, user, sub_id, paused: bool) -> str:
    def run(db):
        old = subs._locked(db, ws, sub_id)
        db.query("UPDATE client_subscriptions SET reminders_paused = $2 WHERE id = $1", [sub_id, paused])
        log_activity(db, workspace_id=ws.id, client_id=old["client_id"], actor_id=user.id,
                     action=f"client_subscription.reminders_{'paused' if paused else 'resumed'}", details={"id": sub_id})
    with_tx(run)
    return "Reminders paused" if paused else "Reminders on again"


def run(ws, user, d: dict) -> dict:
    action = d["action"]
    if action == "price" and not d.get("percent"):
        raise bad_request("Validation failed", {"percent": "Enter the increase"})
    if action == "reassign" and not can(ws.role, "clients.assign"):
        raise forbidden("Ask a manager to reassign subscriptions")
    results = []
    for sub_id in dict.fromkeys(d["ids"]):
        label, ok_, message = "Subscription", False, ""
        try:
            assert_own(ws, subscription_id=sub_id)
            label = _label(subs.get_one(ws, sub_id))
            if action == "renew":
                r = renewals.renew(ws, user, sub_id, {"startDate": None, "termMonths": None, "unitPrice": None,
                                                      "createInvoice": d["createInvoice"], "sendConfirmation": d["sendConfirmation"]})
                message = "; ".join(["Renewed", *r["warnings"]])
            elif action == "price":
                message = _price(ws, user, sub_id, Decimal(d["percent"]))
            elif action == "reassign":
                message = _reassign(ws, user, sub_id, d.get("assignedUserId"))
            else:
                message = _pause(ws, user, sub_id, action == "pause_reminders")
            ok_ = True
        except AppError as e:
            message = "; ".join(e.details.values()) if isinstance(e.details, dict) else e.message
        except Exception as e:  # noqa: BLE001
            logger.warning("bulk %s failed for subscription %s: %s", action, sub_id, e)
            message = "Something went wrong"
        results.append({"id": sub_id, "label": label, "ok": ok_, "message": message})
    done = sum(1 for r in results if r["ok"])
    return {"done": done, "failed": len(results) - done, "results": results}


def export(ws, ids: list) -> dict:
    mine = {str(r["id"]) for r in query("SELECT id FROM client_subscriptions WHERE workspace_id = $1 AND id = ANY($2::uuid[])",
                                        [ws.id, ids]).rows}
    rows = []
    for sub_id in dict.fromkeys(ids):
        if str(sub_id) not in mine:
            continue
        try:
            assert_own(ws, subscription_id=sub_id)
        except AppError:
            continue
        s = subs.get_one(ws, sub_id)
        rows.append([f"SUB-{int(s['number']):04d}", s["clientName"], s["dependentName"], s["serviceName"], s["status"].replace("_", " "),
                     s["startDate"], s["expiryDate"], str(s["totalAmount"]), s["currency"], s["assignedName"]])
    labels = ("Number", "Client", "For", "Service", "Status", "Start date", "Expiry date", "Amount per bill", "Currency", "Assigned to")
    return {"title": "Subscriptions", "plain": True, "currency": "", "note": "", "totals": None,
            "columns": [{"key": str(i), "label": x, "type": "text"} for i, x in enumerate(labels)], "rows": rows}
