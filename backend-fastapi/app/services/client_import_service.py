"""Import clients (with one extra contact per row) from Excel or CSV, and export them (scope 4.4.6 and 4.4.7).

Nothing is stored between the steps: the same file is sent for the check and again for the import, so what is imported
is what was checked. Importing sends no email to anyone.
"""
from __future__ import annotations

import re

from pydantic import ValidationError

from app.core.errors import AppError, bad_request
from app.database.session import query
from app.schemas.clients import ClientBody, ContactBody
from app.services import clients_service
from app.services.audit import audit
from app.services.spreadsheet_read import read_table
from app.utils.validation import error_fields

MAX_ROWS = 2000

# (key, label, required, other header names seen in people's files)
FIELDS = [
    ("companyName", "Company name", True, ("client name", "client", "name", "company", "parent name", "tenant name", "customer name")),
    ("contactPerson", "Contact person", False, ("contact name", "contact", "attention")),
    ("primaryEmail", "Primary email", True, ("email", "email address", "e-mail")),
    ("phone", "Phone number", True, ("phone", "mobile", "mobile number", "contact number", "whatsapp")),
    ("secondaryEmail", "Secondary email", False, ()),
    ("altPhone", "Alternative phone", False, ("alternate phone",)),
    ("address", "Address", False, ("company address",)),
    ("city", "City", False, ()),
    ("state", "State", False, ()),
    ("country", "Country", False, ()),
    ("gstNumber", "Registration / GST number", False, ("gst number", "registration no", "registration number", "gstin")),
    ("websiteUrl", "Website", False, ()),
    ("status", "Status", False, ()),
    ("notes", "Notes", False, ("remarks",)),
    ("extraName", "Extra contact name", False, ()),
    ("extraEmail", "Extra contact email", False, ()),
    ("extraPhone", "Extra contact phone", False, ()),
    ("extraJobTitle", "Extra contact job title", False, ()),
]
LABELS = {k: label for k, label, *_ in FIELDS}
_CLIENT_KEYS = [k for k, *_ in FIELDS if not k.startswith("extra")]
_EXTRA = {"extraName": "name", "extraEmail": "email", "extraPhone": "phone", "extraJobTitle": "jobTitle"}


def _plain(text: str) -> str:
    return re.sub(r"[^a-z0-9]+", " ", str(text).lower()).strip()


def suggest_mapping(headers: list) -> dict:
    """{field: column index} guessed from the header names; each column is used once."""
    found: dict = {}
    taken: set = set()
    names = [_plain(h) for h in headers]
    for exact in (True, False):   # the system's own names win over look-alikes
        for key, label, _required, others in FIELDS:
            if key in found:
                continue
            wanted = [_plain(label)] if exact else [_plain(o) for o in others]
            for i, name in enumerate(names):
                if i not in taken and name in wanted:
                    found[key] = i
                    taken.add(i)
                    break
    return found


def _digits(phone) -> str:
    d = re.sub(r"\D", "", str(phone or ""))
    return d[-10:] if len(d) >= 7 else ""


def _existing(workspace_id) -> dict:
    out = {"name": set(), "email": set(), "phone": set(), "reg": set()}
    for r in query("SELECT company_name, primary_email, phone, gst_number FROM clients WHERE workspace_id = $1", [workspace_id]).rows:
        _remember(out, {"companyName": r["company_name"], "primaryEmail": r["primary_email"], "phone": r["phone"], "gstNumber": r["gst_number"]})
    return out


def _keys(body: dict) -> dict:
    return {"name": str(body.get("companyName") or "").strip().lower(), "email": str(body.get("primaryEmail") or "").strip().lower(),
            "phone": _digits(body.get("phone")), "reg": re.sub(r"\W", "", str(body.get("gstNumber") or "")).lower()}


def _remember(seen: dict, body: dict) -> None:
    for kind, value in _keys(body).items():
        if value:
            seen[kind].add(value)


def _problems(error: ValidationError, model, rename: dict) -> list:
    return [f"{LABELS.get(rename.get(k, k), k)}: {v}" for k, v in error_fields(error.errors(), model).items()]


def _parse(values: list, mapping: dict) -> tuple[dict, dict | None, list]:
    """(client body, extra contact body or None, problems) of one row."""
    raw = {key: values[i].strip() for key, i in mapping.items() if i < len(values) and values[i].strip()}
    errors = [f"{label} is missing" for key, label, required, _ in FIELDS if required and not raw.get(key)]
    body = {k: raw[k] for k in _CLIENT_KEYS if k in raw}
    if body.get("companyName"):
        body.setdefault("contactPerson", body["companyName"])   # a person (parent, tenant) is their own contact
    if "status" in body:
        body["status"] = body["status"].lower()
    if body.get("websiteUrl") and "://" not in body["websiteUrl"]:
        body["websiteUrl"] = f"https://{body['websiteUrl']}"
    if not errors:
        try:
            body = ClientBody.model_validate(body).model_dump(exclude_unset=True)
        except ValidationError as e:
            errors += _problems(e, ClientBody, {})
        except AppError as e:
            errors.append(e.message)
    extra = {to: raw[k] for k, to in _EXTRA.items() if k in raw}
    if extra:
        try:
            extra = ContactBody.model_validate(extra).model_dump(exclude_unset=True)
        except ValidationError as e:
            errors += _problems(e, ContactBody, {v: k for k, v in _EXTRA.items()})
    return body, extra or None, errors


def run(ws, user, file_name: str, data: bytes, mapping: dict | None, *, commit: bool, include_duplicates: bool) -> dict:
    headers, rows = read_table(file_name, data, MAX_ROWS)
    if mapping is None:
        mapping = suggest_mapping(headers)
    elif any(k not in LABELS or not isinstance(v, int) or not 0 <= v < len(headers) for k, v in mapping.items()):
        raise bad_request("The column matching does not fit this file")
    missing = [label for key, label, required, _ in FIELDS if required and key not in mapping]
    if commit and missing:
        raise bad_request(f"Match a column for: {', '.join(missing)}")

    existing, in_file = _existing(ws.id), {"name": set(), "email": set(), "phone": set(), "reg": set()}
    results = []
    for line, values in rows:
        body, extra, errors = _parse(values, mapping)
        keys = _keys(body)
        status, messages = "ready", []
        if errors:
            status, messages = "error", errors
        elif keys["name"] in existing["name"] or keys["name"] in in_file["name"]:
            # company names are unique in a workspace, so this one can never be added
            status, messages = "duplicate", ["A client with this name already exists" if keys["name"] in existing["name"] else "Same name earlier in this file"]
        else:
            for kind, label in (("email", "email"), ("phone", "phone number"), ("reg", "registration number")):
                where = "already used by a client" if keys[kind] in existing[kind] else "used earlier in this file" if keys[kind] in in_file[kind] else None
                if keys[kind] and where:
                    messages.append(f"The {label} is {where}")
            if messages and not include_duplicates:
                status = "duplicate"
        if status == "ready":
            _remember(in_file, body)
        item = {"line": line, "name": body.get("companyName"), "email": body.get("primaryEmail"), "status": status, "messages": messages, "values": values}
        if status == "ready" and commit:
            try:
                client = clients_service.create(ws, user, body)
                item["status"] = "imported"
                if extra:
                    try:
                        clients_service.add_contact(ws, user, client["id"], extra)
                    except AppError as e:
                        item["messages"] = [*messages, f"Client added, but not the extra contact: {e.message}"]
            except AppError as e:
                item["status"], item["messages"] = "error", [e.message]
        results.append(item)

    counts = {s: sum(1 for r in results if r["status"] == s) for s in ("ready", "imported", "duplicate", "error")}
    if commit:
        audit(None, workspace_id=ws.id, actor_id=user.id, action="clients.imported", entity_type="workspace", entity_id=ws.id,
              metadata={"file": file_name[:200], **counts})
    return {"headers": headers, "mapping": mapping, "fields": [{"key": k, "label": l, "required": r} for k, l, r, _ in FIELDS],
            "missing": missing, "total": len(results), "counts": counts, "rows": results, "committed": commit}


# ------------------------------------------------------------------ files out
def _sheet(title: str, rows: list) -> dict:
    return {"title": title, "plain": True, "currency": "", "note": "", "totals": None,
            "columns": [{"key": k, "label": label, "type": "text"} for k, label, *_ in FIELDS], "rows": rows}


def template() -> dict:
    return _sheet("Clients", [])


def export(ws, status: str | None) -> dict:
    """The same columns as the import, so an export can be edited and used to load another company."""
    clients = query("SELECT * FROM clients WHERE workspace_id = $1 AND ($2::text IS NULL OR status = $2) ORDER BY lower(company_name)",
                    [ws.id, status]).rows
    extras: dict = {}
    for c in query("SELECT * FROM client_contacts WHERE workspace_id = $1 AND is_active ORDER BY created_at", [ws.id]).rows:
        extras.setdefault(c["client_id"], c)   # one extra contact per row, as in the import
    rows = []
    for c in clients:
        values = {key: c[column] for key, column in clients_service.COLS.items() if key in LABELS}
        x = extras.get(c["id"])
        if x:
            values.update({"extraName": x["name"], "extraEmail": x["email"], "extraPhone": x["phone"], "extraJobTitle": x["job_title"]})
        rows.append([values.get(k) for k, *_ in FIELDS])
    return _sheet("Clients", rows)
