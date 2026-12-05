"""Client services, renewal terms, renewal payments, service categories (modules/clients/services.js)."""
from __future__ import annotations

from typing import Optional

from app.core.errors import AppError, bad_request, conflict, not_found
from app.database.session import pool, query, sqlstate, with_tx
from app.services.client_schedule import (cancel_pending_for_term, client_settings, dismiss_term_alerts, queue_manual,
                                          replan_service, schedule_for_term)
from app.services.clients_common import cents, log_activity, service_code
from app.services.entitlements import assert_within_limit, usage, workspace_entitlements
from app.services.razorpay_service import decrypt_secret, encrypt_secret
from app.utils.dates import add_days, add_months, today_in
from app.utils.num import num
from app.utils.pagination import like_pattern, page_rows

PERIOD_MONTHS = {"monthly": 1, "quarterly": 3, "half_yearly": 6, "yearly": 12}


def interval_months(period, custom):
    return custom if period == "custom" else PERIOD_MONTHS.get(period)


# $1 workspace, $2 today, $3 "expiring soon" window in days, $4 workspace timezone
_DISPLAY = """CASE
    WHEN s.status = 'cancelled' THEN 'cancelled'
    WHEN s.current_expiry_date < $2::date THEN 'expired'
    WHEN s.status = 'renewal_pending' THEN 'renewal_pending'
    WHEN s.current_expiry_date <= $2::date + $3::int THEN 'expiring_soon'
    WHEN cur.term_no > 1 AND (cur.created_at AT TIME ZONE $4)::date >= $2::date - 30 THEN 'renewed'
    ELSE 'active' END"""

SELECT = f"""SELECT s.*, c.company_name, c.seq_no AS client_no, c.status AS client_status, cat.name AS category_name,
    u.full_name AS responsible_name, ct.name AS contact_name,
    cur.id AS term_id, cur.term_no, cur.total_amount AS term_total, COALESCE(pay.collected, 0) AS collected,
    (s.current_expiry_date - $2::date) AS days_left, {_DISPLAY} AS display_status
  FROM client_services s
  JOIN clients c ON c.id = s.client_id
  LEFT JOIN service_categories cat ON cat.id = s.category_id
  LEFT JOIN users u ON u.id = s.responsible_user_id
  LEFT JOIN client_contacts ct ON ct.id = s.client_contact_id
  LEFT JOIN service_renewals cur ON cur.service_id = s.id AND cur.status = 'current'
  LEFT JOIN LATERAL (SELECT SUM(p.amount) AS collected FROM renewal_payments p
                      WHERE p.service_renewal_id = cur.id AND p.status IN ('paid','partially_paid')) pay ON true
  WHERE s.workspace_id = $1"""


def service_dto(r) -> dict:
    return {
        "id": r["id"], "number": r["seq_no"], "code": service_code(r["seq_no"]), "clientId": r["client_id"], "clientName": r["company_name"],
        "clientNumber": r["client_no"], "name": r["name"], "categoryId": r["category_id"], "categoryName": r.get("category_name"),
        "description": r["description"], "provider": r["provider"], "domainName": r["domain_name"], "hasReference": bool(r["reference_enc"]),
        "purchaseDate": r["purchase_date"], "startDate": r["start_date"], "expiryDate": r["current_expiry_date"],
        "renewalPeriod": r["renewal_period"], "customIntervalMonths": r["custom_interval_months"], "amount": r["renewal_amount"],
        "taxAmount": r["tax_amount"], "totalAmount": r["total_amount"], "currency": r["currency"],
        "responsibleUserId": r["responsible_user_id"], "responsibleName": r.get("responsible_name"),
        "clientContactId": r["client_contact_id"], "contactName": r.get("contact_name"),
        "clientNotificationEmails": r["client_notification_emails"] or [], "internalNotificationEmails": r["internal_notification_emails"] or [],
        "autoRenewal": r["auto_renewal"], "status": r["status"], "displayStatus": r["display_status"],
        "daysLeft": None if r["days_left"] is None else int(r["days_left"]),
        "currentTermId": r.get("term_id"), "currentTermNo": r.get("term_no"), "termTotal": r.get("term_total"),
        "collected": r["collected"],
        "balance": None if r.get("term_total") is None else num((cents(r["term_total"]) - cents(r["collected"] if r["collected"] is not None else 0)) / 100),
        "notes": r["notes"], "createdAt": r["created_at"], "updatedAt": r["updated_at"],
    }


def context(ws, db=None) -> dict:
    settings = client_settings(db or pool, ws.id)
    return {"today": today_in(ws.timezone), "soon": settings["expiringSoonDays"], "tz": ws.timezone}


def get_one(ws, id_, db=None) -> dict:
    db = db or pool
    c = context(ws, db)
    rows = db.query(f"{SELECT} AND s.id = $5", [ws.id, c["today"], c["soon"], c["tz"], id_]).rows
    if not rows:
        raise not_found("Service not found")
    return service_dto(rows[0])


SERVICE_SORTS = {"expiry": "current_expiry_date", "start": "start_date", "name": "lower(name)", "client": "lower(company_name)", "amount": "total_amount",
                 "created": "created_at", "number": "seq_no"}


def list_services(ws, f: dict):
    c = context(ws)
    params: list = [ws.id, c["today"], c["soon"], c["tz"]]
    where: list[str] = []

    def add(sql, v):
        params.append(v)
        where.append(sql.replace("?", f"${len(params)}"))

    if f.get("q"):
        params.append(like_pattern(f["q"]))
        n = len(params)
        where.append(f"(name ILIKE ${n} OR domain_name ILIKE ${n} OR provider ILIKE ${n} OR company_name ILIKE ${n})")
    if f.get("clientId"):
        add("client_id = ?", f["clientId"])
    if f.get("categoryId"):
        add("category_id = ?", f["categoryId"])
    if f.get("assignedUserId"):
        add("responsible_user_id = ?", f["assignedUserId"])
    if f.get("status"):
        add("display_status = ?", f["status"])
    w = f.get("window")
    if w == "overdue":
        where.append("status <> 'cancelled'")
        add("current_expiry_date < ?", c["today"])
    elif w == "today":
        where.append("status <> 'cancelled'")
        add("current_expiry_date = ?", c["today"])
    elif w in ("7", "30"):
        where.append("status <> 'cancelled'")
        add("current_expiry_date >= ?", c["today"])
        add("current_expiry_date <= ?", add_days(c["today"], int(w)))
    if f.get("expiryFrom"):
        add("current_expiry_date >= ?", f["expiryFrom"])
    if f.get("expiryTo"):
        add("current_expiry_date <= ?", f["expiryTo"])
    if f.get("startFrom"):
        add("start_date >= ?", f["startFrom"])
    if f.get("startTo"):
        add("start_date <= ?", f["startTo"])
    # a whole calendar month of start dates / expiry dates
    for key, col in (("startMonth", "start_date"), ("expiryMonth", "current_expiry_date")):
        if f.get(key):
            first = f"{f[key]}-01"
            add(f"{col} >= ?", first)
            add(f"{col} < ?", add_months(first, 1))
    sql = (f"SELECT *, COUNT(*) OVER() AS total FROM ({SELECT}) x {'WHERE ' + ' AND '.join(where) if where else ''} "
           f"ORDER BY {SERVICE_SORTS[f['sort']]} {'DESC' if f['order'] == 'desc' else 'ASC'}, seq_no")
    rows, meta = page_rows(sql, params, f["page"], f["pageSize"])
    return [service_dto(r) for r in rows], meta


def calendar(ws, month: str) -> list:
    """Everything expiring in one month, for the calendar. Bounded by a month, so no paging."""
    c = context(ws)
    from_ = f"{month}-01"
    to = add_days(add_months(from_, 1), -1)
    rows = query(
        f"SELECT * FROM ({SELECT}) x WHERE status <> 'cancelled' AND current_expiry_date BETWEEN $5::date AND $6::date ORDER BY current_expiry_date, lower(company_name), seq_no LIMIT 500",
        [ws.id, c["today"], c["soon"], c["tz"], from_, to]).rows
    return [service_dto(r) for r in rows]


# ------------------------------------------------------------------ writing
def _assert_category(db, ws, category_id) -> None:
    if not category_id:
        return
    if not db.query("SELECT 1 FROM service_categories WHERE id = $1 AND is_active AND (workspace_id = $2 OR workspace_id IS NULL)", [category_id, ws.id]).rowcount:
        raise bad_request("Unknown service category")


def _assert_responsible(db, ws, user_id) -> None:
    if not user_id:
        return
    if not db.query("SELECT 1 FROM workspace_members WHERE workspace_id = $1 AND user_id = $2 AND status = 'active'", [ws.id, user_id]).rowcount:
        raise bad_request("The responsible person must be an active member of this workspace")


def _assert_contact(db, ws, client_id, contact_id) -> None:
    if not contact_id:
        return
    if not db.query("SELECT 1 FROM client_contacts WHERE id = $1 AND client_id = $2 AND workspace_id = $3 AND is_active", [contact_id, client_id, ws.id]).rowcount:
        raise bad_request("The contact person must belong to this client")


def _dup_service(e: Exception) -> Exception:
    if sqlstate(e) == "23505" and "uq_client_service_dup" in str(getattr(getattr(getattr(e, "orig", None), "diag", None), "constraint_name", "") or ""):
        return conflict("This client already has this service (same name and domain). Edit the existing one instead.")
    return e


def create(ws, user, d: dict, ip=None) -> dict:
    def run(db):
        # serialise creates per workspace so parallel requests cannot pass the plan limit together
        db.query("SELECT 1 FROM workspaces WHERE id = $1 FOR UPDATE", [ws.id])
        assert_within_limit(workspace_entitlements(db, ws.id), "maxActiveRenewals", usage.active_renewals(db, ws.id))
        rows = db.query("SELECT id, status FROM clients WHERE id = $1 AND workspace_id = $2", [d["clientId"], ws.id]).rows
        if not rows:
            raise bad_request("Unknown client")
        if rows[0]["status"] != "active":
            raise conflict("This client is inactive. Make it active before adding services.")
        _assert_category(db, ws, d.get("categoryId"))
        _assert_responsible(db, ws, d.get("responsibleUserId"))
        _assert_contact(db, ws, d["clientId"], d.get("clientContactId"))
        s = db.query(
            """INSERT INTO client_services(workspace_id, client_id, name, category_id, description, provider, domain_name, reference_enc, purchase_date,
           start_date, current_expiry_date, renewal_period, custom_interval_months, renewal_amount, currency, tax_amount, responsible_user_id,
           client_contact_id, client_notification_emails, internal_notification_emails, auto_renewal, notes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23) RETURNING *""",
            [ws.id, d["clientId"], d["name"], d.get("categoryId"), d.get("description"), d.get("provider"), d.get("domainName"),
             encrypt_secret(d["reference"]) if d.get("reference") else None, d.get("purchaseDate"), d["startDate"], d["expiryDate"], d["renewalPeriod"],
             d.get("customIntervalMonths"), d["amount"], d.get("currency") or ws.currency, d.get("taxAmount") or "0", d.get("responsibleUserId"),
             d.get("clientContactId"), d.get("clientNotificationEmails") or [], d.get("internalNotificationEmails") or [],
             d["autoRenewal"] if d.get("autoRenewal") is not None else False, d.get("notes"), user.id]).rows[0]
        term = db.query(
            """INSERT INTO service_renewals(workspace_id, client_id, service_id, term_no, period_start, period_end, amount, tax_amount, currency, created_by)
         VALUES ($1,$2,$3,1,$4,$5,$6,$7,$8,$9) RETURNING id""",
            [ws.id, s["client_id"], s["id"], s["start_date"], s["current_expiry_date"], s["renewal_amount"], s["tax_amount"], s["currency"], user.id]).rows[0]
        schedule_for_term(db, term["id"])
        log_activity(db, workspace_id=ws.id, client_id=s["client_id"], service_id=s["id"], term_id=term["id"], actor_id=user.id, action="service.created",
                     details={"name": s["name"], "expiryDate": s["current_expiry_date"]})
        return get_one(ws, s["id"], db)
    try:
        return with_tx(run)
    except Exception as e:  # noqa: BLE001
        raise _dup_service(e)


_COLS = {
    "name": "name", "categoryId": "category_id", "description": "description", "provider": "provider", "domainName": "domain_name",
    "purchaseDate": "purchase_date", "startDate": "start_date", "renewalPeriod": "renewal_period", "customIntervalMonths": "custom_interval_months",
    "amount": "renewal_amount", "currency": "currency", "taxAmount": "tax_amount", "responsibleUserId": "responsible_user_id",
    "clientContactId": "client_contact_id", "clientNotificationEmails": "client_notification_emails",
    "internalNotificationEmails": "internal_notification_emails", "autoRenewal": "auto_renewal", "notes": "notes",
}


def update(ws, user, id_, patch: dict, ip=None) -> dict:
    def run(db):
        rows = db.query("SELECT * FROM client_services WHERE id = $1 AND workspace_id = $2 FOR UPDATE", [id_, ws.id]).rows
        if not rows:
            raise not_found("Service not found")
        cur = rows[0]
        if cur["status"] == "cancelled":
            raise conflict("Cancelled services cannot be edited. Reactivate the service first.")
        if "categoryId" in patch:
            _assert_category(db, ws, patch["categoryId"])
        if "responsibleUserId" in patch:
            _assert_responsible(db, ws, patch["responsibleUserId"])
        if "clientContactId" in patch:
            _assert_contact(db, ws, cur["client_id"], patch["clientContactId"])
        merged = {"renewalPeriod": cur["renewal_period"], "customIntervalMonths": cur["custom_interval_months"], "startDate": cur["start_date"],
                  "expiryDate": cur["current_expiry_date"], **patch}
        if (merged["renewalPeriod"] == "custom") != (merged["customIntervalMonths"] is not None):
            raise bad_request("Custom months are needed for a custom period, and only then")
        if merged["expiryDate"] < merged["startDate"]:
            raise bad_request("The expiry date cannot be before the start date")

        sets: list[str] = []
        params: list = [id_, ws.id]

        def set_(col, v):
            params.append(v)
            sets.append(f"{col} = ${len(params)}")

        for k in _COLS:
            if k in patch:
                set_(_COLS[k], patch[k])
        if "reference" in patch:
            set_("reference_enc", encrypt_secret(patch["reference"]) if patch["reference"] else None)
        if "expiryDate" in patch:
            set_("current_expiry_date", patch["expiryDate"])
        if "renewalPeriod" in patch and patch["renewalPeriod"] != "custom" and "customIntervalMonths" not in patch:
            set_("custom_interval_months", None)
        if not sets:
            return get_one(ws, id_, db)
        db.query(f"UPDATE client_services SET {', '.join(sets)} WHERE id = $1 AND workspace_id = $2", params)

        trows = db.query("SELECT * FROM service_renewals WHERE service_id = $1 AND status = 'current' FOR UPDATE", [id_]).rows
        term = trows[0] if trows else None
        if term:
            # a date correction moves the current term; every change is recorded
            if "expiryDate" in patch and patch["expiryDate"] != cur["current_expiry_date"]:
                if patch["expiryDate"] < term["period_start"]:
                    raise bad_request("The expiry date cannot be before this term started")
                db.query("UPDATE service_renewals SET period_end = $2 WHERE id = $1", [term["id"], patch["expiryDate"]])
                log_activity(db, workspace_id=ws.id, client_id=cur["client_id"], service_id=id_, term_id=term["id"], actor_id=user.id,
                             action="service.expiry_changed", details={"from": cur["current_expiry_date"], "to": patch["expiryDate"]})
            # the price entered here is the price of the NEXT renewal; a term that already has payments keeps what was charged
            if any(k in patch for k in ("amount", "taxAmount", "currency")):
                paid = db.query("SELECT 1 FROM renewal_payments WHERE service_renewal_id = $1 LIMIT 1", [term["id"]]).rowcount
                if not paid:
                    db.query("UPDATE service_renewals SET amount = COALESCE($2, amount), tax_amount = COALESCE($3, tax_amount), currency = COALESCE($4, currency) WHERE id = $1",
                             [term["id"], patch.get("amount"), patch.get("taxAmount"), patch.get("currency")])
                details = {k: patch[k] for k in ("amount", "taxAmount", "currency") if patch.get(k) is not None}
                log_activity(db, workspace_id=ws.id, client_id=cur["client_id"], service_id=id_, term_id=term["id"], actor_id=user.id,
                             action="service.amount_changed", details=details)
        fields = [k for k in patch if k not in ("expiryDate", "amount", "taxAmount", "currency")]
        if fields:
            log_activity(db, workspace_id=ws.id, client_id=cur["client_id"], service_id=id_, actor_id=user.id, action="service.updated",
                         details={"fields": ["reference (value not logged)" if f == "reference" else f for f in fields]})
        replan_service(db, id_)
        return get_one(ws, id_, db)
    try:
        return with_tx(run)
    except Exception as e:  # noqa: BLE001
        raise _dup_service(e)


def _lock_service(db, ws, id_):
    rows = db.query("SELECT * FROM client_services WHERE id = $1 AND workspace_id = $2 FOR UPDATE", [id_, ws.id]).rows
    if not rows:
        raise not_found("Service not found")
    return rows[0]


def cancel(ws, user, id_, ip=None) -> dict:
    def run(db):
        s = _lock_service(db, ws, id_)
        if s["status"] == "cancelled":
            return get_one(ws, id_, db)
        t = db.query("SELECT id FROM service_renewals WHERE service_id = $1 AND status = 'current'", [id_]).rows
        db.query("UPDATE client_services SET status = 'cancelled' WHERE id = $1", [id_])
        if t:
            db.query("UPDATE service_renewals SET status = 'cancelled' WHERE id = $1", [t[0]["id"]])
            cancel_pending_for_term(db, t[0]["id"])
            dismiss_term_alerts(db, t[0]["id"])
        log_activity(db, workspace_id=ws.id, client_id=s["client_id"], service_id=id_, term_id=t[0]["id"] if t else None, actor_id=user.id, action="service.cancelled")
        return get_one(ws, id_, db)
    return with_tx(run)


def reactivate(ws, user, id_) -> dict:
    def run(db):
        s = _lock_service(db, ws, id_)
        if s["status"] != "cancelled":
            raise conflict("This service is not cancelled")
        t = db.query("SELECT id FROM service_renewals WHERE service_id = $1 AND status = 'cancelled' ORDER BY term_no DESC LIMIT 1", [id_]).rows
        db.query("UPDATE client_services SET status = 'active' WHERE id = $1", [id_])
        if t:
            db.query("UPDATE service_renewals SET status = 'current' WHERE id = $1", [t[0]["id"]])
            schedule_for_term(db, t[0]["id"])
        log_activity(db, workspace_id=ws.id, client_id=s["client_id"], service_id=id_, term_id=t[0]["id"] if t else None, actor_id=user.id, action="service.reactivated")
        return get_one(ws, id_, db)
    try:
        return with_tx(run)
    except Exception as e:  # noqa: BLE001
        raise _dup_service(e)


def set_pending(ws, user, id_, pending: bool) -> dict:
    """'The client agreed to renew, payment is awaited.' Only a label for staff; reminders carry on."""
    def run(db):
        s = _lock_service(db, ws, id_)
        if s["status"] == "cancelled":
            raise conflict("This service is cancelled")
        nxt = "renewal_pending" if pending else "active"
        if s["status"] != nxt:
            db.query("UPDATE client_services SET status = $2 WHERE id = $1", [id_, nxt])
            log_activity(db, workspace_id=ws.id, client_id=s["client_id"], service_id=id_, actor_id=user.id, action="service.status_changed",
                         details={"from": s["status"], "to": nxt})
        return get_one(ws, id_, db)
    return with_tx(run)


def reveal_reference(ws, user, id_) -> dict:
    """The stored reference is never in a list or detail response; reading it is a deliberate, logged action."""
    rows = query("SELECT reference_enc, client_id FROM client_services WHERE id = $1 AND workspace_id = $2", [id_, ws.id]).rows
    if not rows:
        raise not_found("Service not found")
    s = rows[0]
    log_activity(pool, workspace_id=ws.id, client_id=s["client_id"], service_id=id_, actor_id=user.id, action="service.reference_viewed")
    if not s["reference_enc"]:
        return {"reference": None}
    value = decrypt_secret(s["reference_enc"])
    if value is None:
        raise conflict("The saved reference cannot be read with the current encryption key")
    return {"reference": value}


def resend(ws, user, id_, audience) -> dict:
    def run(db):
        s = _lock_service(db, ws, id_)
        out = queue_manual(db, workspace_id=ws.id, service_id=id_, audience=audience, user_id=user.id)
        log_activity(db, workspace_id=ws.id, client_id=s["client_id"], service_id=id_, actor_id=user.id, action="reminder.resent",
                     details={"audience": audience, "queued": out["queued"]})
        return out
    return with_tx(run)


# ------------------------------------------------------------------ payments
def payment_dto(r) -> dict:
    out = {"id": r["id"], "number": r["seq_no"], "clientId": r["client_id"]}
    if "company_name" in r:
        out["clientName"] = r["company_name"]
    out["serviceId"] = r["service_id"]
    if "service_name" in r:
        out["serviceName"] = r["service_name"]
    out["termId"] = r["service_renewal_id"]
    if "term_no" in r:
        out["termNo"] = r["term_no"]
    out.update({
        "paymentDate": r["payment_date"], "amount": r["amount"], "currency": r["currency"], "method": r["method"],
        "transactionRef": r["transaction_ref"], "invoiceNumber": r["invoice_number"], "status": r["status"], "notes": r["notes"],
        "recordedBy": r["recorded_by"], "recordedByName": r.get("recorded_name"), "createdAt": r["created_at"],
    })
    return out


PAID_STATES = ["paid", "partially_paid"]


def _assert_collected(db, term, status, amount, exclude_id=None) -> None:
    """A term can never collect more than it costs, 'Paid' must settle it, and 'Partially paid' must leave a balance."""
    if status not in PAID_STATES:
        return
    have = db.query(
        "SELECT COALESCE(SUM(amount), 0) AS s FROM renewal_payments WHERE service_renewal_id = $1 AND status IN ('paid','partially_paid') AND ($2::uuid IS NULL OR id <> $2)",
        [term["id"], exclude_id]).rows[0]["s"]
    after = cents(have) + cents(amount)
    total = cents(term["total_amount"])
    if after > total:
        raise bad_request(f"This would collect more than the renewal total ({term['total_amount']} {term['currency']}). Already collected: {have}.")
    if status == "paid" and after < total:
        raise bad_request(f"The amount does not cover the renewal total ({term['total_amount']} {term['currency']}). Choose \"Partially paid\" for a part payment.")
    if status == "partially_paid" and after >= total:
        raise bad_request('This payment settles the renewal in full. Choose "Paid".')
    if status == "partially_paid" and cents(amount) == 0:
        raise bad_request("A part payment needs an amount")


def _insert_payment(db, ws, user, term, p: dict) -> dict:
    if p.get("currency") and p["currency"] != term["currency"]:
        raise bad_request(f"Payments for this renewal are in {term['currency']}")
    _assert_collected(db, term, p["status"], p["amount"])
    r = db.query(
        """INSERT INTO renewal_payments(workspace_id, client_id, service_id, service_renewal_id, payment_date, amount, currency, method,
       transaction_ref, invoice_number, status, notes, recorded_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *""",
        [ws.id, term["client_id"], term["service_id"], term["id"], p["paymentDate"], p["amount"], term["currency"], p["method"],
         p.get("transactionRef"), p.get("invoiceNumber"), p["status"], p.get("notes"), user.id]).rows[0]
    log_activity(db, workspace_id=ws.id, client_id=term["client_id"], service_id=term["service_id"], term_id=term["id"], actor_id=user.id,
                 action="payment.recorded", details={"paymentId": r["id"], "amount": r["amount"], "currency": r["currency"], "status": r["status"], "method": r["method"]})
    return r


def _lock_term(db, ws, term_id):
    rows = db.query("SELECT * FROM service_renewals WHERE id = $1 AND workspace_id = $2 FOR UPDATE", [term_id, ws.id]).rows
    if not rows:
        raise not_found("Renewal not found")
    return rows[0]


def record_payment(ws, user, term_id, p: dict) -> dict:
    """Records a payment against any term (a balance paid later, a refund, a failed attempt)."""
    def run(db):
        term = _lock_term(db, ws, term_id)
        r = _insert_payment(db, ws, user, term, p)
        return payment_dto({**r, "term_no": term["term_no"]})
    return with_tx(run)


def update_payment(ws, user, payment_id, patch: dict) -> dict:
    def run(db):
        rows = db.query("SELECT * FROM renewal_payments WHERE id = $1 AND workspace_id = $2 FOR UPDATE", [payment_id, ws.id]).rows
        if not rows:
            raise not_found("Payment not found")
        cur = rows[0]
        term = _lock_term(db, ws, cur["service_renewal_id"])
        status = patch.get("status") or cur["status"]
        if patch.get("status") and patch["status"] != cur["status"]:
            _assert_collected(db, term, status, cur["amount"], cur["id"])
        r = db.query(
            """UPDATE renewal_payments SET status = $2, notes = COALESCE($3, notes), transaction_ref = COALESCE($4, transaction_ref),
              invoice_number = COALESCE($5, invoice_number) WHERE id = $1 RETURNING *""",
            [payment_id, status, patch.get("notes"), patch.get("transactionRef"), patch.get("invoiceNumber")]).rows[0]
        log_activity(db, workspace_id=ws.id, client_id=cur["client_id"], service_id=cur["service_id"], term_id=cur["service_renewal_id"], actor_id=user.id,
                     action="payment.updated", details={"paymentId": payment_id, "from": cur["status"], "to": r["status"]})
        return payment_dto({**r, "term_no": term["term_no"]})
    return with_tx(run)


_PAY_BASE = """SELECT p.*, c.company_name, s.name AS service_name, t.term_no, u.full_name AS recorded_name
    FROM renewal_payments p JOIN clients c ON c.id = p.client_id JOIN client_services s ON s.id = p.service_id
    JOIN service_renewals t ON t.id = p.service_renewal_id LEFT JOIN users u ON u.id = p.recorded_by
   WHERE p.workspace_id = $1"""

_PAY_SORTS = {"date": "payment_date", "amount": "amount", "created": "created_at", "client": "lower(company_name)", "number": "seq_no"}


def list_payments(ws, f: dict) -> dict:
    params: list = [ws.id]
    where: list[str] = []

    def add(sql, v):
        params.append(v)
        where.append(sql.replace("?", f"${len(params)}"))

    if f.get("q"):
        params.append(like_pattern(f["q"]))
        n = len(params)
        where.append(f"(transaction_ref ILIKE ${n} OR invoice_number ILIKE ${n} OR company_name ILIKE ${n} OR service_name ILIKE ${n})")
    if f.get("clientId"):
        add("client_id = ?", f["clientId"])
    if f.get("serviceId"):
        add("service_id = ?", f["serviceId"])
    if f.get("status"):
        add("status = ?", f["status"])
    if f.get("method"):
        add("method = ?", f["method"])
    if f.get("from_"):
        add("payment_date >= ?", f["from_"])
    if f.get("to"):
        add("payment_date <= ?", f["to"])
    flt = f"WHERE {' AND '.join(where)}" if where else ""
    sql = (f"SELECT *, COUNT(*) OVER() AS total FROM ({_PAY_BASE}) x {flt} "
           f"ORDER BY {_PAY_SORTS[f['sort']]} {'ASC' if f['order'] == 'asc' else 'DESC'}, seq_no DESC")
    rows, meta = page_rows(sql, params, f["page"], f["pageSize"])
    # totals cover every matching row, not just this page
    totals = query(f"SELECT currency, SUM(amount) FILTER (WHERE status IN ('paid','partially_paid')) AS collected FROM ({_PAY_BASE}) x {flt} GROUP BY currency ORDER BY currency", params).rows
    return {"items": [payment_dto(r) for r in rows], "meta": meta,
            "totals": [{"currency": t["currency"], "amount": t["collected"] if t["collected"] is not None else "0.00"} for t in totals]}


# --------------------------------------------------------------- renewal terms
def term_dto(r) -> dict:
    total = cents(r["total_amount"])
    got = cents(r["collected"] if r.get("collected") is not None else 0)
    return {
        "id": r["id"], "number": r["seq_no"], "serviceId": r["service_id"], "serviceName": r.get("service_name"), "clientId": r["client_id"],
        "clientName": r.get("company_name"), "termNo": r["term_no"], "periodStart": r["period_start"], "periodEnd": r["period_end"],
        "amount": r["amount"], "taxAmount": r["tax_amount"], "totalAmount": r["total_amount"], "currency": r["currency"], "status": r["status"],
        "renewedAt": r["renewed_at"], "createdAt": r["created_at"], "collected": r["collected"] if r.get("collected") is not None else "0.00",
        "balance": num((total - got) / 100), "paymentStatus": "unpaid" if got == 0 and total > 0 else "paid" if got >= total else "partial",
        "payments": int(r.get("payments") or 0),
    }


_TERM_SELECT = """SELECT t.*, s.name AS service_name, c.company_name, COALESCE(pay.collected, 0) AS collected, COALESCE(pay.n, 0) AS payments
  FROM service_renewals t JOIN client_services s ON s.id = t.service_id JOIN clients c ON c.id = t.client_id
  LEFT JOIN LATERAL (SELECT SUM(p.amount) FILTER (WHERE p.status IN ('paid','partially_paid')) AS collected, count(*) AS n
                       FROM renewal_payments p WHERE p.service_renewal_id = t.id) pay ON true
 WHERE t.workspace_id = $1"""

_TERM_SORTS = {"start": "period_start", "end": "period_end", "amount": "total_amount", "client": "lower(company_name)", "number": "seq_no"}


def list_terms(ws, f: dict):
    params: list = [ws.id]
    where: list[str] = []

    def add(sql, v):
        params.append(v)
        where.append(sql.replace("?", f"${len(params)}"))

    if f.get("q"):
        params.append(like_pattern(f["q"]))
        n = len(params)
        where.append(f"(service_name ILIKE ${n} OR company_name ILIKE ${n})")
    if f.get("clientId"):
        add("client_id = ?", f["clientId"])
    if f.get("serviceId"):
        add("service_id = ?", f["serviceId"])
    if f.get("status"):
        add("status = ?", f["status"])
    sql = (f"SELECT *, COUNT(*) OVER() AS total FROM ({_TERM_SELECT}) x {'WHERE ' + ' AND '.join(where) if where else ''} "
           f"ORDER BY {_TERM_SORTS[f['sort']]} {'ASC' if f['order'] == 'asc' else 'DESC'}, service_name, term_no DESC")
    rows, meta = page_rows(sql, params, f["page"], f["pageSize"])
    return [term_dto(r) for r in rows], meta


def service_history(ws, service_id) -> dict:
    rows = query(f"{_TERM_SELECT} AND t.service_id = $2 ORDER BY t.term_no DESC", [ws.id, service_id]).rows
    if not rows:
        if not query("SELECT 1 FROM client_services WHERE id = $1 AND workspace_id = $2", [service_id, ws.id]).rowcount:
            raise not_found("Service not found")
    pays = query(
        """SELECT p.*, c.company_name, s.name AS service_name, t.term_no, u.full_name AS recorded_name
       FROM renewal_payments p JOIN clients c ON c.id = p.client_id JOIN client_services s ON s.id = p.service_id
       JOIN service_renewals t ON t.id = p.service_renewal_id LEFT JOIN users u ON u.id = p.recorded_by
      WHERE p.service_id = $1 AND p.workspace_id = $2 ORDER BY p.payment_date DESC, p.seq_no DESC""", [service_id, ws.id]).rows
    return {"terms": [term_dto(r) for r in rows], "payments": [payment_dto(p) for p in pays]}


# --------------------------------------------------------------------- renew
def renew(ws, user, id_, d: dict, ip=None) -> dict:
    """Staff confirm the client has paid. One transaction: close the term, open the next, record the payment, plan reminders."""
    def run(db):
        s = _lock_service(db, ws, id_)
        if s["status"] == "cancelled":
            raise conflict("This service is cancelled. Reactivate it before renewing.")
        if d.get("expectedExpiryDate") and d["expectedExpiryDate"] != s["current_expiry_date"]:
            raise conflict(f"This service has changed since you opened it (it now expires on {s['current_expiry_date']}). Reload and check before renewing.")
        rows = db.query("SELECT * FROM service_renewals WHERE service_id = $1 AND status = 'current' FOR UPDATE", [id_]).rows
        if not rows:
            raise conflict("This service has no open renewal term")
        cur = rows[0]
        months = interval_months(s["renewal_period"], s["custom_interval_months"])
        start = d.get("startDate") or s["current_expiry_date"]
        end = d.get("newExpiryDate") or add_months(start, months)
        if end <= start:
            raise bad_request("The new expiry date must be after the new term starts")
        if start < cur["period_start"]:
            raise bad_request("The new term cannot start before the current one")
        amount = d.get("amount") or s["renewal_amount"]
        tax = d.get("taxAmount") or s["tax_amount"]

        db.query("UPDATE service_renewals SET status = 'renewed', renewed_at = now() WHERE id = $1", [cur["id"]])
        term = db.query(
            """INSERT INTO service_renewals(workspace_id, client_id, service_id, term_no, period_start, period_end, amount, tax_amount, currency, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *""",
            [ws.id, s["client_id"], id_, cur["term_no"] + 1, start, end, amount, tax, s["currency"], user.id]).rows[0]
        db.query("UPDATE client_services SET current_expiry_date = $2, renewal_amount = $3, tax_amount = $4, status = 'active' WHERE id = $1", [id_, end, amount, tax])

        pay = _insert_payment(db, ws, user, term, d["payment"])
        cancel_pending_for_term(db, cur["id"])
        dismiss_term_alerts(db, cur["id"])
        schedule_for_term(db, term["id"])
        log_activity(db, workspace_id=ws.id, client_id=s["client_id"], service_id=id_, term_id=term["id"], actor_id=user.id, action="service.renewed",
                     details={"termNo": term["term_no"], "previousExpiry": cur["period_end"], "newStart": start, "newExpiry": end,
                              "amount": amount, "taxAmount": tax, "paymentId": pay["id"]})
        return {"service": get_one(ws, id_, db),
                "term": term_dto({**term, "service_name": s["name"], "collected": pay["amount"] if pay["status"] in PAID_STATES else "0.00", "payments": 1}),
                "payment": payment_dto({**pay, "term_no": term["term_no"]})}
    return with_tx(run)


# ---------------------------------------------------------------- categories
def category_dto(r) -> dict:
    return {"id": r["id"], "number": r["display_no"], "name": r["name"], "isSystem": r["workspace_id"] is None, "isActive": r["is_active"],
            "services": int(r.get("services") or 0)}


def list_categories(ws, include_inactive: bool = False) -> list:
    rows = query(
        """SELECT *, (SELECT count(*) FROM client_services s WHERE s.category_id = x.id AND s.workspace_id = $1) AS services FROM (
       SELECT c.*, row_number() OVER (ORDER BY c.workspace_id IS NULL DESC, c.seq_no, c.name) AS display_no
         FROM service_categories c WHERE c.workspace_id = $1 OR c.workspace_id IS NULL) x
      WHERE ($2 OR is_active) ORDER BY display_no""", [ws.id, include_inactive]).rows
    return [category_dto(r) for r in rows]


def _cat_clash(e: Exception) -> Exception:
    return conflict("A service category with this name already exists") if sqlstate(e) == "23505" else e


def create_category(ws, user, name: str) -> dict:
    try:
        if query("SELECT 1 FROM service_categories WHERE lower(name) = lower($2) AND (workspace_id = $1 OR workspace_id IS NULL)", [ws.id, name]).rowcount:
            raise conflict("A service category with this name already exists")
        r = query("INSERT INTO service_categories(workspace_id, name) VALUES ($1,$2) RETURNING *", [ws.id, name]).rows[0]
        log_activity(pool, workspace_id=ws.id, actor_id=user.id, action="service_category.created", details={"name": name})
        return {"id": r["id"], "name": r["name"], "isSystem": False, "isActive": True}
    except Exception as e:  # noqa: BLE001
        raise _cat_clash(e)


def update_category(ws, user, id_, patch: dict) -> dict:
    try:
        rows = query("UPDATE service_categories SET name = COALESCE($3, name), is_active = COALESCE($4, is_active) WHERE id = $1 AND workspace_id = $2 RETURNING *",
                     [id_, ws.id, patch.get("name"), patch.get("isActive")]).rows
        if not rows:
            raise not_found("Category not found (default categories cannot be changed here)")
        log_activity(pool, workspace_id=ws.id, actor_id=user.id, action="service_category.updated", details={"id": id_, **patch})
        return {"id": rows[0]["id"], "name": rows[0]["name"], "isSystem": False, "isActive": rows[0]["is_active"]}
    except Exception as e:  # noqa: BLE001
        raise _cat_clash(e)


def remove_category(ws, user, id_) -> dict:
    used = query("""SELECT 1 FROM client_services WHERE category_id = $1 AND workspace_id = $2
                    UNION ALL SELECT 1 FROM services WHERE category_id = $1 AND workspace_id = $2 LIMIT 1""", [id_, ws.id]).rowcount
    sql = ("UPDATE service_categories SET is_active = false WHERE id = $1 AND workspace_id = $2 RETURNING id" if used
           else "DELETE FROM service_categories WHERE id = $1 AND workspace_id = $2 RETURNING id")
    if not query(sql, [id_, ws.id]).rowcount:
        raise not_found("Category not found (default categories cannot be removed here)")
    log_activity(pool, workspace_id=ws.id, actor_id=user.id, action="service_category.removed", details={"id": id_, "deactivated": bool(used)})
    return {"removed": True, "deactivated": bool(used)}
