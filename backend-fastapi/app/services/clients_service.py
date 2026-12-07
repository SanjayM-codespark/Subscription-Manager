"""Clients, contacts, consent, activity (modules/clients/clients.js)."""
from __future__ import annotations

from typing import Optional

from app.core.errors import AppError, bad_request, conflict, forbidden, not_found
from app.database.session import pool, query, sqlstate, with_tx
from app.services import client_field_service as fields
from app.services.client_schedule import client_settings, replan_scope
from app.services.clients_common import client_code, log_activity
from app.services.own_records import assert_member, client_clause, own_user
from app.utils.dates import add_days, today_in
from app.utils.pagination import like_pattern, page_rows


def client_dto(r) -> dict:
    out = {
        "id": r["id"], "number": r["seq_no"], "code": client_code(r["seq_no"]), "companyName": r["company_name"], "logoUrl": r["logo_url"],
        "contactPerson": r["contact_person"], "primaryEmail": r["primary_email"], "secondaryEmail": r["secondary_email"],
        "phone": r["phone"], "altPhone": r["alt_phone"], "address": r["address"], "city": r["city"], "state": r["state"], "country": r["country"],
        "gstNumber": r["gst_number"], "websiteUrl": r["website_url"], "status": r["status"], "notes": r["notes"],
        "assignedUserId": r["assigned_user_id"], "createdAt": r["created_at"], "updatedAt": r["updated_at"],
        "clientType": r["client_type"], "industry": r["industry"], "whatsapp": r["whatsapp"], "source": r["source"], "tags": r["tags"],
        "custom": r["custom"],
    }
    if r.get("services") is not None:
        out.update({"services": int(r["services"]), "activeServices": int(r["active_services"]), "overdue": int(r["overdue"]),
                    "nextExpiry": r.get("next_expiry")})
    return out


COLS = {
    "companyName": "company_name", "logoUrl": "logo_url", "contactPerson": "contact_person", "primaryEmail": "primary_email",
    "secondaryEmail": "secondary_email", "phone": "phone", "altPhone": "alt_phone", "address": "address", "city": "city", "state": "state",
    "country": "country", "gstNumber": "gst_number", "websiteUrl": "website_url", "status": "status", "notes": "notes", "assignedUserId": "assigned_user_id",
    "clientType": "client_type", "industry": "industry", "whatsapp": "whatsapp", "source": "source", "tags": "tags", "custom": "custom",
}


def _details(db, ws, d: dict) -> dict:
    """Tags without repeats, answers checked against the company's fields. An empty type, tag list or answer set means "no change"."""
    d = {k: v for k, v in d.items() if not (k in ("clientType", "tags", "custom") and v is None)}
    if "tags" in d:
        seen: dict = {}
        for tag in d["tags"]:
            seen.setdefault(tag.strip().lower(), tag.strip())
        d["tags"] = [v for k, v in seen.items() if k]
    if "custom" in d:
        from app.services.client_subscription_service import _detail_values
        d["custom"] = _detail_values(fields.get_fields(db, ws.id), d["custom"])
    return d


def _dup_name(e: Exception) -> Exception:
    if sqlstate(e) == "23505":
        return conflict("A client with this company name already exists in this workspace")
    return e


def create(ws, user, d: dict, ip=None) -> dict:
    if own_user(ws):   # a client added by Staff is theirs
        d = {**d, "assignedUserId": user.id}
    d = _details(pool, ws, d)
    cols = [k for k in COLS if k in d]

    def run(db):
        assert_member(db, ws.id, d.get("assignedUserId"))
        r = db.query(
            f"""INSERT INTO clients(workspace_id, created_by, {','.join(COLS[k] for k in cols)})
         VALUES ($1,$2,{','.join(f'${i + 3}' for i in range(len(cols)))}) RETURNING *""",
            [ws.id, user.id, *[d[k] for k in cols]]).rows[0]
        log_activity(db, workspace_id=ws.id, client_id=r["id"], actor_id=user.id, action="client.created", details={"companyName": r["company_name"]})
        return client_dto(r)
    try:
        return with_tx(run)
    except Exception as e:  # noqa: BLE001
        raise _dup_name(e)


def update(ws, user, id_, patch: dict) -> dict:
    if own_user(ws):
        patch = {key: v for key, v in patch.items() if key != "assignedUserId"}
        if not patch:
            raise forbidden("Ask a manager to change who this client is assigned to")
    patch = _details(pool, ws, patch)
    cols = [k for k in COLS if k in patch]
    if not cols:
        raise bad_request("No changes supplied")

    def run(db):
        rows = db.query("SELECT * FROM clients WHERE id = $1 AND workspace_id = $2 FOR UPDATE", [id_, ws.id]).rows
        if not rows:
            raise not_found("Client not found")
        cur = rows[0]
        assert_member(db, ws.id, patch.get("assignedUserId"))
        r = db.query(
            f"UPDATE clients SET {', '.join(f'{COLS[k]} = ${i + 3}' for i, k in enumerate(cols))} WHERE id = $1 AND workspace_id = $2 RETURNING *",
            [id_, ws.id, *[patch[k] for k in cols]]).rows[0]
        changed = [k for k in cols if str(patch[k] if patch[k] is not None else "") != str(cur[COLS[k]] if cur[COLS[k]] is not None else "") and k != "notes"]
        if changed:
            status = patch.get("status")
            action = (f"client.{'activated' if status == 'active' else 'deactivated'}" if status and status != cur["status"] else "client.updated")
            log_activity(db, workspace_id=ws.id, client_id=id_, actor_id=user.id, action=action, details={"fields": changed})
        # contact addresses or status changed: reminders for this client may need other recipients (or none)
        if any(k in ("primaryEmail", "status", "companyName") for k in cols):
            replan_scope(db, ws.id, id_)
        return client_dto(r)
    try:
        return with_tx(run)
    except Exception as e:  # noqa: BLE001
        raise _dup_name(e)


_SORTS = {"name": "lower(company_name)", "created": "created_at", "number": "seq_no", "services": "services", "expiry": "next_expiry"}


def list_clients(ws, f: dict):
    today = today_in(ws.timezone)
    params: list = [ws.id, today]
    where = []
    if f.get("q"):
        params.append(like_pattern(f["q"]))
        n = len(params)
        where.append(f"(company_name ILIKE ${n} OR contact_person ILIKE ${n} OR primary_email ILIKE ${n} OR phone ILIKE ${n} "
                     f"OR industry ILIKE ${n} OR array_to_string(tags, ' ') ILIKE ${n})")
    if f.get("status"):
        params.append(f["status"])
        where.append(f"status = ${len(params)}")
    if own_user(ws):
        params.append(own_user(ws))
        where.append(client_clause("x", len(params)))
    sql = f"""SELECT *, COUNT(*) OVER() AS total FROM (
      SELECT c.*, COALESCE(st.services, 0) AS services, COALESCE(st.active, 0) AS active_services, COALESCE(st.overdue, 0) AS overdue, st.next_expiry
        FROM clients c
        LEFT JOIN (SELECT client_id, count(*) AS services, count(*) FILTER (WHERE status <> 'cancelled') AS active,
                          count(*) FILTER (WHERE status <> 'cancelled' AND current_expiry_date < $2::date) AS overdue,
                          min(current_expiry_date) FILTER (WHERE status <> 'cancelled' AND current_expiry_date >= $2::date) AS next_expiry
                     FROM client_services WHERE workspace_id = $1 GROUP BY client_id) st ON st.client_id = c.id
       WHERE c.workspace_id = $1) x {'WHERE ' + ' AND '.join(where) if where else ''}
     ORDER BY {_SORTS[f['sort']]} {'DESC' if f['order'] == 'desc' else 'ASC'} NULLS LAST, seq_no"""
    rows, meta = page_rows(sql, params, f["page"], f["pageSize"])
    return [client_dto(r) for r in rows], meta


def options(ws) -> list:
    """Compact list for dropdowns (no paging)."""
    rows = query(f"SELECT c.id, c.seq_no, c.company_name, c.status FROM clients c WHERE c.workspace_id = $1 "
                 f"AND ($2::uuid IS NULL OR {client_clause('c', 2)}) ORDER BY lower(c.company_name)", [ws.id, own_user(ws)]).rows
    return [{"id": r["id"], "number": r["seq_no"], "name": r["company_name"], "status": r["status"]} for r in rows]


def _by_currency(rows, key):
    return [{"currency": r["currency"], "amount": r[key]} for r in rows]


def get_one(ws, id_) -> dict:
    """The client profile: details plus the figures shown on the Overview tab."""
    rows = query("SELECT * FROM clients WHERE id = $1 AND workspace_id = $2", [id_, ws.id]).rows
    if not rows:
        raise not_found("Client not found")
    r = rows[0]
    assigned = query("SELECT full_name FROM users WHERE id = $1", [r["assigned_user_id"]]).rows if r["assigned_user_id"] else []
    today = today_in(ws.timezone)
    soon = client_settings(pool, ws.id)["expiringSoonDays"]
    counts = query(
        """SELECT count(*) AS total, count(*) FILTER (WHERE status <> 'cancelled') AS active,
            count(*) FILTER (WHERE status <> 'cancelled' AND current_expiry_date >= $3::date AND current_expiry_date <= $4::date) AS upcoming,
            count(*) FILTER (WHERE status <> 'cancelled' AND current_expiry_date < $3::date) AS overdue
       FROM client_services WHERE client_id = $1 AND workspace_id = $2""",
        [id_, ws.id, today, add_days(today, soon)]).rows[0]
    completed = int(query("SELECT count(*) AS c FROM service_renewals WHERE client_id = $1 AND workspace_id = $2 AND status = 'renewed'", [id_, ws.id]).rows[0]["c"])
    value = query("SELECT currency, SUM(total_amount) AS amount FROM client_services WHERE client_id = $1 AND workspace_id = $2 AND status <> 'cancelled' GROUP BY currency ORDER BY currency", [id_, ws.id])
    paid = query("SELECT currency, SUM(amount) AS amount FROM renewal_payments WHERE client_id = $1 AND workspace_id = $2 AND status IN ('paid','partially_paid') GROUP BY currency ORDER BY currency", [id_, ws.id])
    return {
        **client_dto(r), "assignedName": assigned[0]["full_name"] if assigned else None,
        "summary": {
            "totalServices": int(counts["total"]), "activeServices": int(counts["active"]), "upcomingRenewals": int(counts["upcoming"]),
            "overdueRenewals": int(counts["overdue"]), "completedRenewals": completed,
            "renewalAmount": _by_currency(value.rows, "amount"), "totalPaid": _by_currency(paid.rows, "amount"),
        },
        "notificationPreferences": preferences(ws, id_),
    }


# ------------------------------------------------------------ contacts
def contact_dto(r) -> dict:
    return {"id": r["id"], "clientId": r["client_id"], "name": r["name"], "email": r["email"], "phone": r["phone"], "jobTitle": r["job_title"],
            "receivesRenewalEmails": r["receives_renewal_emails"], "isActive": r["is_active"], "createdAt": r["created_at"]}


def _assert_client(db, ws, client_id) -> None:
    if not db.query("SELECT id FROM clients WHERE id = $1 AND workspace_id = $2", [client_id, ws.id]).rowcount:
        raise not_found("Client not found")


def list_contacts(ws, client_id) -> list:
    _assert_client(pool, ws, client_id)
    return [contact_dto(r) for r in query("SELECT * FROM client_contacts WHERE client_id = $1 AND workspace_id = $2 ORDER BY lower(name)", [client_id, ws.id]).rows]


def add_contact(ws, user, client_id, d: dict) -> dict:
    def run(db):
        _assert_client(db, ws, client_id)
        try:
            r = db.query(
                "INSERT INTO client_contacts(workspace_id, client_id, name, email, phone, job_title, receives_renewal_emails) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *",
                [ws.id, client_id, d["name"], d["email"], d.get("phone"), d.get("jobTitle"),
                 d["receivesRenewalEmails"] if d.get("receivesRenewalEmails") is not None else True]).rows[0]
        except Exception as e:  # noqa: BLE001
            raise conflict("This client already has a contact with that email") if sqlstate(e) == "23505" else e
        log_activity(db, workspace_id=ws.id, client_id=client_id, actor_id=user.id, action="contact.added", details={"email": d["email"]})
        replan_scope(db, ws.id, client_id)
        return contact_dto(r)
    return with_tx(run)


_CONTACT_MAP = {"name": "name", "email": "email", "phone": "phone", "jobTitle": "job_title", "receivesRenewalEmails": "receives_renewal_emails", "isActive": "is_active"}


def update_contact(ws, user, client_id, contact_id, d: dict) -> dict:
    cols = [k for k in _CONTACT_MAP if k in d]

    def run(db):
        try:
            rows = db.query(
                f"UPDATE client_contacts SET {', '.join(f'{_CONTACT_MAP[k]} = ${i + 4}' for i, k in enumerate(cols))} WHERE id = $1 AND client_id = $2 AND workspace_id = $3 RETURNING *",
                [contact_id, client_id, ws.id, *[d[k] for k in cols]]).rows
        except Exception as e:  # noqa: BLE001
            raise conflict("This client already has a contact with that email") if sqlstate(e) == "23505" else e
        if not rows:
            raise not_found("Contact not found")
        log_activity(db, workspace_id=ws.id, client_id=client_id, actor_id=user.id, action="contact.updated", details={"fields": cols})
        replan_scope(db, ws.id, client_id)
        return contact_dto(rows[0])
    return with_tx(run)


def remove_contact(ws, user, client_id, contact_id) -> dict:
    """A contact chosen on a service is only switched off; an unused one is deleted."""
    def run(db):
        used = db.query("SELECT 1 FROM client_services WHERE client_contact_id = $1 AND workspace_id = $2 LIMIT 1", [contact_id, ws.id]).rowcount
        sql = ("UPDATE client_contacts SET is_active = false WHERE id = $1 AND client_id = $2 AND workspace_id = $3 RETURNING id" if used
               else "DELETE FROM client_contacts WHERE id = $1 AND client_id = $2 AND workspace_id = $3 RETURNING id")
        if not db.query(sql, [contact_id, client_id, ws.id]).rowcount:
            raise not_found("Contact not found")
        log_activity(db, workspace_id=ws.id, client_id=client_id, actor_id=user.id, action="contact.removed")
        replan_scope(db, ws.id, client_id)
        return {"removed": True, "deactivated": bool(used)}
    return with_tx(run)


# --------------------------------------------------- notification consent
def preferences(ws, client_id) -> dict:
    rows = query("SELECT * FROM client_notification_preferences WHERE client_id = $1 AND workspace_id = $2", [client_id, ws.id]).rows
    r = rows[0] if rows else None
    return {"emailEnabled": r["email_enabled"] if r else True, "pushEnabled": r["push_enabled"] if r else False,
            "consentNote": r["consent_note"] if r else None, "updatedAt": r["updated_at"] if r else None}


def save_preferences(ws, user, client_id, d: dict) -> dict:
    def run(db):
        _assert_client(db, ws, client_id)
        db.query(
            """INSERT INTO client_notification_preferences(client_id, workspace_id, email_enabled, push_enabled, consent_note, updated_by)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (client_id) DO UPDATE SET email_enabled = EXCLUDED.email_enabled, push_enabled = EXCLUDED.push_enabled,
         consent_note = EXCLUDED.consent_note, updated_by = EXCLUDED.updated_by, updated_at = now()""",
            [client_id, ws.id, d["emailEnabled"], d.get("pushEnabled") or False, d.get("consentNote"), user.id])
        log_activity(db, workspace_id=ws.id, client_id=client_id, actor_id=user.id, action="client.notification_consent_changed", details={"emailEnabled": d["emailEnabled"]})
        replan_scope(db, ws.id, client_id)
    with_tx(run)
    return preferences(ws, client_id)


def activity(ws, client_id, page: int, page_size: int):
    _assert_client(pool, ws, client_id)
    rows, meta = page_rows(
        """SELECT a.*, u.full_name AS actor, s.name AS service_name, COUNT(*) OVER() AS total
       FROM renewal_activity_logs a LEFT JOIN users u ON u.id = a.actor_user_id LEFT JOIN client_services s ON s.id = a.service_id
      WHERE a.client_id = $1 AND a.workspace_id = $2 ORDER BY a.id DESC""", [client_id, ws.id], page, page_size)
    return [{"id": a["id"], "action": a["action"], "details": a["details"], "actor": a["actor"], "serviceName": a["service_name"], "createdAt": a["created_at"]} for a in rows], meta
