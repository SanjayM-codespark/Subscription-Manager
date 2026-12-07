"""Load the subscriptions a company already has, from Excel or CSV (scope section 11, "one import of existing ... subscriptions").

Clients and services must exist first. Periods up to "Billed up to" are never invoiced, past tasks are closed, and nothing is
emailed. The same file is sent for the check and again for the import.
"""
from __future__ import annotations

import re
from datetime import datetime

from pydantic import ValidationError

from app.core.errors import AppError, bad_request
from app.database.session import query
from app.schemas.client_subscriptions import SubscriptionCreate
from app.services import client_subscription_service as subs
from app.services.audit import audit
from app.services.spreadsheet_read import read_table
from app.utils.dates import today_in
from app.utils.validation import error_fields

MAX_ROWS = 1000
# header -> request key. Any other header that is a detail field of the row's service fills that field.
COLUMNS = [("Client", "client"), ("Service", "service"), ("Start date", "startDate"), ("Expiry date", "expiryDate"),
           ("Billed up to", "billedUpTo"), ("Price", "unitPrice"), ("Quantity", "quantity"), ("Tax rate %", "taxRate"),
           ("Auto renew", "autoRenew"), ("Notes", "notes")]
_LABEL = {key: label for label, key in COLUMNS}
_DATES = ("startDate", "expiryDate", "billedUpTo")


def _plain(text) -> str:
    return re.sub(r"[^a-z0-9]+", " ", str(text).lower()).strip()


def _date(text: str):
    """2027-03-31, or day first as written in Malaysia and India: 31/03/2027."""
    for pattern in ("%Y-%m-%d", "%d/%m/%Y", "%d-%m-%Y"):
        try:
            return datetime.strptime(text, pattern).date().isoformat()
        except ValueError:
            continue
    return None


def _lookups(workspace_id) -> tuple[dict, dict]:
    """Clients by name and email, services by code and name. A value shared by two records maps to None."""
    def add(into: dict, key, value) -> None:
        key = str(key or "").strip().lower()
        if key:
            into[key] = value if into.get(key, value) is value else None

    clients: dict = {}
    for r in query("SELECT id, company_name, primary_email FROM clients WHERE workspace_id = $1", [workspace_id]).rows:
        add(clients, r["company_name"], r)
        add(clients, r["primary_email"], r)
    services: dict = {}
    fields: dict = {}
    for f in query("""SELECT f.* FROM service_fields f JOIN services s ON s.id = f.service_id WHERE s.workspace_id = $1
                       ORDER BY f.position""", [workspace_id]).rows:
        fields.setdefault(f["service_id"], []).append({"label": f["label"], "type": f["field_type"], "options": f["options"],
                                                       "required": f["required"]})
    for r in query("SELECT * FROM services WHERE workspace_id = $1 AND is_active", [workspace_id]).rows:
        r["fields"] = fields.get(r["id"], [])
        add(services, r["code"], r)
        add(services, r["name"], r)
    return clients, services


def _key(client_id, service_id, start, details: dict) -> tuple:
    return str(client_id), str(service_id), str(start), tuple(sorted((k, str(v)) for k, v in details.items()))


def _parse(raw: dict, detail_cells: dict, clients: dict, services: dict, today: str):
    """(payload or None, problems, warnings, the duplicate key)."""
    errors = [f"{_LABEL[k]} is missing" for k in ("client", "service", "startDate") if not raw.get(k)]
    for k in _DATES:
        if raw.get(k):
            day = _date(raw[k])
            if day:
                raw[k] = day
            else:
                errors.append(f"{_LABEL[k]}: write the date as 2027-03-31 or 31/03/2027")
    client = clients.get(raw.get("client", "").lower())
    service = services.get(raw.get("service", "").lower())
    if raw.get("client") and not client:
        errors.append("No single client has this name or email. Add or import the client first")
    if raw.get("service") and not service:
        errors.append("No active service has this code or name")
    if errors:
        return None, errors, [], None

    details = {}
    for f in service["fields"]:
        value = detail_cells.get(_plain(f["label"]), "")
        if f["type"] == "checkbox":
            value = _plain(value) in ("yes", "y", "true", "1")
        elif f["type"] == "date" and value:
            value = _date(value) or value
        details[f["label"]] = value
    body = {k: raw[k] for k in ("startDate", "expiryDate", "unitPrice", "quantity", "taxRate", "notes") if raw.get(k)}
    body.update({"clientId": client["id"], "serviceId": service["id"], "details": details, "activate": True,
                 "autoRenew": _plain(raw.get("autoRenew", "")) in ("yes", "y", "true", "1")})
    if body.get("expiryDate"):
        body["expiryReason"] = "Taken from earlier records"
    try:
        payload = SubscriptionCreate.model_validate(body).model_dump()
        values = subs._values(payload, {**service, "unit_price": service["default_price"]}, service["fields"])
    except ValidationError as e:
        return None, [f"{_LABEL.get(k, k)}: {v}" for k, v in error_fields(e.errors(), SubscriptionCreate).items()], [], None
    except AppError as e:
        return None, list((e.fields or {}).values()) or [e.message], [], None

    expiry = values["expiry_date"]
    if expiry and str(expiry) < today:
        return None, ["This subscription has already ended. Import only running ones"], [], None
    billed = raw.get("billedUpTo")
    if raw["startDate"] < today and not billed:
        return None, ["Billed up to is needed when the start date is in the past, so old periods are not billed again"], [], None
    warnings = []
    if service["tax_applicable"] and not raw.get("taxRate"):
        warnings.append("Tax applies to this service but no rate is given, so no tax is added")
    payload["billedUpTo"] = billed
    return payload, [], warnings, _key(client["id"], service["id"], raw["startDate"], values["details"]["values"])


def run(ws, user, file_name: str, data: bytes, *, commit: bool) -> dict:
    headers, rows = read_table(file_name, data, MAX_ROWS)
    names = [_plain(h) for h in headers]
    where = {key: names.index(_plain(label)) for label, key in COLUMNS if _plain(label) in names}
    missing = [_LABEL[k] for k in ("client", "service", "startDate") if k not in where]
    if missing:
        raise bad_request(f"The file needs these columns: {', '.join(missing)}. Use the blank template.")
    clients, services = _lookups(ws.id)
    seen = {_key(r["client_id"], r["service_id"], r["start_date"], r["details"]["values"]) for r in query(
        "SELECT client_id, service_id, start_date, details FROM client_subscriptions WHERE workspace_id = $1 AND status <> 'cancelled'",
        [ws.id]).rows}
    today = today_in(ws.timezone)
    results = []
    for line, values in rows:
        raw = {key: values[i].strip() for key, i in where.items() if values[i].strip()}
        label, service_name = raw.get("client"), raw.get("service")
        cells = {name: values[i].strip() for i, name in enumerate(names)}
        payload, errors, warnings, key = _parse(raw, cells, clients, services, today)
        status, messages = ("error", errors) if errors else ("ready", warnings)
        if status == "ready" and key in seen:
            status, messages = "duplicate", ["This subscription is already there"]
        if status == "ready":
            seen.add(key)
            if commit:
                try:
                    subs.create(ws, user, payload)
                    status = "imported"
                except AppError as e:
                    status, messages = "error", [e.message]
        results.append({"line": line, "client": label, "service": service_name, "status": status, "messages": messages})

    counts = {s: sum(1 for r in results if r["status"] == s) for s in ("ready", "imported", "duplicate", "error")}
    if commit:
        audit(None, workspace_id=ws.id, actor_id=user.id, action="subscriptions.imported", entity_type="workspace", entity_id=ws.id,
              metadata={"file": file_name[:200], **counts})
    return {"total": len(results), "counts": counts, "rows": results, "committed": commit}


def template(ws) -> dict:
    labels = [label for label, _ in COLUMNS]
    known = {_plain(x) for x in labels}
    for r in query("""SELECT f.label FROM service_fields f JOIN services s ON s.id = f.service_id
                       WHERE s.workspace_id = $1 AND s.is_active ORDER BY lower(s.name), f.position""", [ws.id]).rows:
        if _plain(r["label"]) not in known:
            known.add(_plain(r["label"]))
            labels.append(r["label"])
    return {"title": "Subscriptions", "plain": True, "currency": "", "note": "", "totals": None,
            "columns": [{"key": str(i), "label": x, "type": "text"} for i, x in enumerate(labels)], "rows": []}
