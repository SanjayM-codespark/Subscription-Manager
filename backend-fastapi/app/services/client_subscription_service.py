"""Client subscriptions: a client takes a catalogue service for a term (scope 4.6).

Activation creates the billing schedule. Reminders and service tasks are later steps.
"""
from __future__ import annotations

from datetime import date
from decimal import ROUND_HALF_UP, Decimal
from typing import Optional

from app.core.errors import bad_request, conflict, not_found
from app.database.session import pool, with_tx
from app.services import billing_schedule_service as schedule
from app.services import invoice_service
from app.services import service_task_service as tasks
from app.services.billing_schedule_service import CYCLE_MONTHS, term_expiry
from app.services.client_schedule import client_settings
from app.services.clients_common import assert_in_workspace, log_activity
from app.services.own_records import assert_own, own_user, subscription_clause
from app.services import client_dependent_service as dependents
from app.utils.dates import add_days, add_months, today_in
from app.utils.pagination import like_pattern, page_rows

# a renewal counts until it is cancelled before it ever started
LIVE_RENEWAL = "(n.status <> 'cancelled' OR n.cancel_date > n.start_date)"

# $1 workspace, $2 today, $3 "due soon" window in days. A cancellation dated in the future has not taken effect yet.
_STATUS = f"""CASE
    WHEN s.status = 'draft' THEN 'draft'
    WHEN s.status = 'suspended' THEN 'suspended'
    WHEN s.status = 'cancelled' AND (s.cancel_date IS NULL OR s.cancel_date <= $2::date) THEN 'cancelled'
    WHEN s.expiry_date IS NULL THEN 'active'
    WHEN EXISTS (SELECT 1 FROM client_subscriptions n WHERE n.renewed_from_id = s.id AND {LIVE_RENEWAL}) THEN 'renewed'
    WHEN s.expiry_date < $2::date THEN CASE WHEN $2::date <= s.expiry_date + s.grace_days THEN 'grace' ELSE 'expired' END
    WHEN s.expiry_date <= $2::date + $3::int THEN 'due_soon'
    ELSE 'active' END"""

_SELECT = f"""SELECT s.*, c.company_name, v.name AS service_name, v.code AS service_code, v.tax_applicable, u.full_name AS assigned_name,
    dep.name AS dependent_name, {_STATUS} AS display_status, p.seq_no AS renewed_from_no, nx.id AS renewed_to_id, nx.seq_no AS renewed_to_no
  FROM client_subscriptions s
  JOIN clients c ON c.id = s.client_id
  JOIN services v ON v.id = s.service_id
  LEFT JOIN users u ON u.id = s.assigned_user_id
  LEFT JOIN client_dependents dep ON dep.id = s.dependent_id
  LEFT JOIN client_subscriptions p ON p.id = s.renewed_from_id
  LEFT JOIN LATERAL (SELECT n.id, n.seq_no FROM client_subscriptions n WHERE n.renewed_from_id = s.id AND {LIVE_RENEWAL} LIMIT 1) nx ON true
  WHERE s.workspace_id = $1"""


def amounts(quantity, unit_price, discount_type, discount_value, tax_rate) -> dict:
    """Per billing cycle, rounded half-up to 2 places."""
    def money(v: Decimal) -> Decimal:
        return v.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)

    qty, price, value, rate = (Decimal(str(x)) for x in (quantity, unit_price, discount_value, tax_rate))
    if qty <= 0:
        raise bad_request("Validation failed", {"quantity": "Quantity must be more than zero"})
    if rate >= 100:
        raise bad_request("Validation failed", {"taxRate": "Tax rate must be below 100"})
    gross = money(qty * price)
    if discount_type == "percent" and value > 100:
        raise bad_request("Validation failed", {"discountValue": "A percentage cannot be more than 100"})
    discount = money(gross * value / 100) if discount_type == "percent" else money(value)
    if discount > gross:
        raise bad_request("Validation failed", {"discountValue": "The discount is larger than the price"})
    tax = money((gross - discount) * rate / 100)
    return {"discount": str(discount), "tax": str(tax), "total": str(gross - discount + tax)}


def _is_number(v: str) -> bool:
    try:
        return Decimal(v).is_finite()
    except ArithmeticError:
        return False


def _is_date(v: str) -> bool:
    try:
        return len(v) == 10 and bool(date.fromisoformat(v))
    except ValueError:
        return False


def _detail_values(fields: list, values: dict) -> dict:
    """Checks the answers against the service's detail fields; unknown keys are dropped."""
    out, errors = {}, {}
    for f in fields:
        label, kind, v = f["label"], f["type"], values.get(f["label"])
        if kind == "checkbox":
            out[label] = v is True
            continue
        v = "" if v is None else str(v).strip()
        if not v:
            if f["required"]:
                errors[f"details.{label}"] = f"{label} is required"
            continue
        if len(v) > 500:
            errors[f"details.{label}"] = f"{label} is too long"
        elif kind == "number" and not _is_number(v):
            errors[f"details.{label}"] = f"{label} must be a number"
        elif kind == "date" and not _is_date(v):
            errors[f"details.{label}"] = f"{label} must be a date"
        elif kind == "dropdown" and v not in f["options"]:
            errors[f"details.{label}"] = f"Choose {label} from the list"
        out[label] = v
    if errors:
        raise bad_request("Validation failed", errors)
    return out


def _dto(r) -> dict:
    return {
        "id": r["id"], "number": r["seq_no"], "clientId": r["client_id"], "clientName": r["company_name"], "serviceId": r["service_id"],
        "serviceName": r["service_name"], "serviceCode": r["service_code"], "status": r["display_status"],
        "dependentId": r["dependent_id"], "dependentName": r["dependent_name"], "remindersPaused": r["reminders_paused"],
        "fields": r["details"]["fields"], "details": r["details"]["values"], "quantity": r["quantity"], "unitPrice": r["unit_price"],
        "discountType": r["discount_type"], "discountValue": r["discount_value"], "discountAmount": r["discount_amount"],
        "taxable": r["tax_applicable"] or Decimal(r["tax_rate"]) > 0, "taxRate": r["tax_rate"], "taxAmount": r["tax_amount"], "totalAmount": r["total_amount"], "currency": r["currency"],
        "startDate": r["start_date"], "termMonths": r["term_months"], "expiryDate": r["expiry_date"], "expiryReason": r["expiry_reason"],
        "billingCycle": r["billing_cycle"], "cycleMonths": r["cycle_months"], "billingMode": r["billing_mode"],
        "firstInvoiceDate": r["first_invoice_date"], "autoRenew": r["auto_renew"], "assignedUserId": r["assigned_user_id"],
        "assignedName": r["assigned_name"], "notes": r["notes"], "cancelReason": r["cancel_reason"], "cancelDate": r["cancel_date"],
        "renewedFromId": r["renewed_from_id"], "renewedFromNumber": r["renewed_from_no"], "renewedToId": r["renewed_to_id"],
        "renewedToNumber": r["renewed_to_no"], "suspendedFrom": r["suspended_from"], "suspendReason": r["suspend_reason"],
    }


def _base(ws, db=pool) -> list:
    return [ws.id, today_in(ws.timezone), client_settings(db, ws.id)["expiringSoonDays"]]


def list_subscriptions(ws, f: dict):
    params = _base(ws)
    inner = _SELECT
    if own_user(ws):
        params.append(own_user(ws))
        inner += f" AND {subscription_clause('s', len(params))}"
    if f.get("clientId"):
        params.append(f["clientId"])
        inner += f" AND s.client_id = ${len(params)}"
    if f.get("q"):
        params.append(like_pattern(f["q"]))
        inner += f" AND (c.company_name ILIKE ${len(params)} OR v.name ILIKE ${len(params)} OR v.code ILIKE ${len(params)})"
    # $2 and $3 appear inside `inner`
    sql = f"SELECT x.*, COUNT(*) OVER() AS total FROM ({inner}) x WHERE true"
    if f.get("status"):
        params.append(f["status"])
        sql += f" AND x.display_status = ${len(params)}"
    rows, meta = page_rows(f"{sql} ORDER BY x.expiry_date NULLS LAST, x.seq_no", params, f["page"], f["pageSize"])
    return [_dto(r) for r in rows], meta


def get_one(ws, id_, db=pool) -> dict:
    rows = db.query(f"{_SELECT} AND s.id = $4", [*_base(ws, db), id_]).rows
    if not rows:
        raise not_found("Subscription not found")
    return _dto(rows[0])


def billing_schedule(ws, id_) -> list:
    get_one(ws, id_)   # 404 unless it belongs to this company
    return schedule.rows_for(pool, id_)


def _check_assignee(db, ws, user_id) -> None:
    if user_id and not db.query("SELECT 1 FROM workspace_members WHERE workspace_id = $1 AND user_id = $2 AND status = 'active'",
                                [ws.id, user_id]).rowcount:
        raise bad_request("Validation failed", {"assignedUserId": "Choose a member of this company"})


def _values(d: dict, terms: dict, fields: list) -> dict:
    """The columns that come from a request. `terms` carries what was copied from the service."""
    unit_price = d["unitPrice"] if d.get("unitPrice") is not None else terms["unit_price"]
    tax_rate = d["taxRate"] if terms["tax_applicable"] else "0"
    money = amounts(d["quantity"], unit_price, d["discountType"], d["discountValue"], tax_rate)
    start = d["startDate"]
    calculated = term_expiry(start, terms["term_months"])
    expiry = d.get("expiryDate") or calculated
    changed_by_hand = expiry != calculated
    if changed_by_hand and not d.get("expiryReason"):
        raise bad_request("Validation failed", {"expiryReason": "Say why the expiry date differs from the term"})
    if expiry and expiry < start:
        raise bad_request("Validation failed", {"expiryDate": "The expiry date cannot be before the start date"})
    cycle = d.get("billingCycle") or terms["billing_cycle"]
    months = d.get("cycleMonths") if d.get("billingCycle") else terms["cycle_months"]
    first = d.get("firstInvoiceDate")
    if not first:
        if terms["billing_mode"] == "advance":
            first = add_days(start, -terms["invoice_lead_days"])
        else:  # in arrears: the day after the first cycle (or after the term for one-time billing)
            span = CYCLE_MONTHS.get(cycle) or months
            first = add_months(start, span) if span else add_days(expiry or start, 1)
    return {
        "details": {"fields": fields, "values": _detail_values(fields, d["details"])},
        "quantity": d["quantity"], "unit_price": unit_price, "discount_type": d["discountType"], "discount_value": d["discountValue"],
        "tax_rate": tax_rate, "discount_amount": money["discount"], "tax_amount": money["tax"], "total_amount": money["total"],
        "start_date": start, "expiry_date": expiry, "expiry_reason": d.get("expiryReason") if changed_by_hand else None,
        "billing_cycle": cycle, "cycle_months": months, "first_invoice_date": first, "auto_renew": d["autoRenew"],
        "assigned_user_id": d.get("assignedUserId"), "notes": d.get("notes"), "dependent_id": d.get("dependentId"),
    }


def create(ws, user, d: dict) -> dict:
    def run(db):
        assert_in_workspace(db, "clients", d["clientId"], ws.id, "client")
        assert_own(ws, client_id=d["clientId"], db=db)
        if own_user(ws):   # Staff cannot give work to someone else
            d["assignedUserId"] = user.id
        rows = db.query("SELECT * FROM services WHERE id = $1 AND workspace_id = $2", [d["serviceId"], ws.id]).rows
        if not rows:
            raise bad_request("Unknown service")
        service = rows[0]
        if not service["is_active"]:
            raise bad_request("Validation failed", {"serviceId": "This service is switched off"})
        _check_assignee(db, ws, d.get("assignedUserId"))
        dependents.assert_belongs(db, d["clientId"], d.get("dependentId"))
        fields = [{"label": r["label"], "type": r["field_type"], "options": r["options"], "required": r["required"]}
                  for r in db.query("SELECT * FROM service_fields WHERE service_id = $1 ORDER BY position", [service["id"]]).rows]
        values = {
            "workspace_id": ws.id, "client_id": d["clientId"], "service_id": service["id"], "currency": service["currency"],
            "term_months": service["term_months"], "billing_mode": service["billing_mode"], "invoice_lead_days": service["invoice_lead_days"],
            "payment_terms_days": service["payment_terms_days"], "grace_days": service["grace_days"], "created_by": user.id,
            "status": "active" if d["activate"] else "draft",
            **_values(d, {**service, "unit_price": service["default_price"]}, fields),
        }
        marks = ",".join(f"${i}" for i in range(1, len(values) + 1))
        activated = "now()" if d["activate"] else "NULL"
        id_ = db.query(f"INSERT INTO client_subscriptions({','.join(values)}, activated_at) VALUES ({marks}, {activated}) RETURNING id",
                       list(values.values())).rows[0]["id"]
        schedule.sync(db, id_, today_in(ws.timezone))   # does nothing for a draft
        tasks.sync(db, id_, today_in(ws.timezone))
        if d.get("billedUpTo"):   # set only by the import: billed before this system
            db.query("UPDATE billing_schedules SET status = 'void' WHERE subscription_id = $1 AND status = 'scheduled' AND period_start <= $2",
                     [id_, d["billedUpTo"]])
        if "billedUpTo" in d:
            db.query("UPDATE service_tasks SET status = 'cancelled' WHERE subscription_id = $1 AND status = 'scheduled' AND due_date < $2",
                     [id_, today_in(ws.timezone)])
        log_activity(db, workspace_id=ws.id, client_id=d["clientId"], actor_id=user.id, action="client_subscription.created",
                     details={"id": id_, "service": service["name"], "status": values["status"]})
        return get_one(ws, id_, db)

    return with_tx(run)


def _locked(db, ws, id_):
    rows = db.query("""SELECT s.*, v.tax_applicable, v.is_active AS service_active FROM client_subscriptions s
                        JOIN services v ON v.id = s.service_id WHERE s.id = $1 AND s.workspace_id = $2 FOR UPDATE OF s""", [id_, ws.id]).rows
    if not rows:
        raise not_found("Subscription not found")
    return rows[0]


def _same(a, b) -> bool:
    """'1' and '1.00' are the same amount."""
    if a == b:
        return True
    if a is None or b is None or isinstance(a, bool):
        return False
    try:
        return Decimal(str(a)) == Decimal(str(b))
    except ArithmeticError:
        return False


def _renewed(db, id_) -> bool:
    return bool(db.query(f"SELECT 1 FROM client_subscriptions n WHERE n.renewed_from_id = $1 AND {LIVE_RENEWAL}", [id_]).rowcount)


def update(ws, user, id_, d: dict) -> dict:
    def run(db):
        old = _locked(db, ws, id_)
        if old["status"] == "cancelled":
            raise conflict("A cancelled subscription cannot be edited")
        if d.get("assignedUserId") != old["assigned_user_id"]:
            _check_assignee(db, ws, d.get("assignedUserId"))
        dependents.assert_belongs(db, old["client_id"], d.get("dependentId"))
        # tax stays applicable if it was charged before, even if the catalogue was changed since
        terms = {**old, "tax_applicable": old["tax_applicable"] or Decimal(old["tax_rate"]) > 0}
        values = _values(d, terms, old["details"]["fields"])
        moved = [k for k in ("start_date", "billing_cycle", "cycle_months") if str(values[k]) != str(old[k])]
        if moved and schedule.has_billed_rows(db, id_):
            raise conflict("Periods of this subscription are already invoiced, so its start date and billing cycle cannot change")
        changes = {k: {"from": str(old[k]), "to": str(v)} for k, v in values.items() if k not in ("details", "pauses") and not _same(old[k], v)}
        if old["details"]["values"] != values["details"]["values"]:
            changes["details"] = {"from": old["details"]["values"], "to": values["details"]["values"]}
        if (str(values["expiry_date"]) != str(old["expiry_date"]) or "start_date" in moved) and _renewed(db, id_):
            raise conflict("This term has been renewed, so its dates cannot change")
        if "start_date" in moved:   # earlier suspensions belong to the old dates
            values["extended_days"], values["pauses"] = 0, {"items": []}
        sets = ",".join(f"{c} = ${i}" for i, c in enumerate(values, start=2))
        db.query(f"UPDATE client_subscriptions SET {sets} WHERE id = $1", [id_, *values.values()])
        schedule.sync(db, id_, today_in(ws.timezone))
        tasks.sync(db, id_, today_in(ws.timezone))
        if changes:
            log_activity(db, workspace_id=ws.id, client_id=old["client_id"], actor_id=user.id, action="client_subscription.updated",
                         details={"id": id_, "changes": changes})
        return get_one(ws, id_, db)

    return with_tx(run)


def activate(ws, user, id_) -> dict:
    def run(db):
        old = _locked(db, ws, id_)
        if old["status"] != "draft":
            raise conflict("Only a draft can be activated")
        if not old["service_active"]:
            raise conflict("This service is switched off")
        db.query("UPDATE client_subscriptions SET status = 'active', activated_at = now() WHERE id = $1", [id_])
        schedule.sync(db, id_, today_in(ws.timezone))
        tasks.sync(db, id_, today_in(ws.timezone))
        log_activity(db, workspace_id=ws.id, client_id=old["client_id"], actor_id=user.id, action="client_subscription.activated",
                     details={"id": id_})
        return get_one(ws, id_, db)

    return with_tx(run)


def cancel(ws, user, id_, reason: str, effective: Optional[str]) -> dict:
    def run(db):
        old = _locked(db, ws, id_)
        if old["status"] == "cancelled":
            raise conflict("This subscription is already cancelled")
        if _renewed(db, id_):
            raise conflict("This term has been renewed. Cancel the new term first.")
        # a draft never started, so it is cancelled at once
        day = today_in(ws.timezone) if old["status"] == "draft" else (effective or today_in(ws.timezone))
        db.query("UPDATE client_subscriptions SET status = 'cancelled', cancel_reason = $2, cancel_date = $3, suspended_from = NULL WHERE id = $1", [id_, reason, day])
        db.query("UPDATE client_notification_logs SET status = 'cancelled' WHERE subscription_id = $1 AND status = 'pending' "
                 "AND template IN ('renewal_confirmation','client_message')", [id_])
        invoice_service.discard_drafts_from(db, ws.id, user.id, id_, day)
        schedule.void_from(db, id_, day)
        tasks.cancel_between(db, id_, day)
        log_activity(db, workspace_id=ws.id, client_id=old["client_id"], actor_id=user.id, action="client_subscription.cancelled",
                     details={"id": id_, "reason": reason, "effectiveDate": day})
        return get_one(ws, id_, db)

    return with_tx(run)
