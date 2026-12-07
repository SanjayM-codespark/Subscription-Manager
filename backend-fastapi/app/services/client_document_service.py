"""Documents and agreements (scope 4.7): private files with versions, soft delete, a required-document checklist per
subscription, and emailing documents to the client.

Files live under UPLOAD_DIR, which is not served; every read goes through a signed-in, permission-checked route.
"""
from __future__ import annotations

import io
import uuid
import zipfile
from datetime import datetime, timezone
from typing import Optional

from app.core.config import env
from app.core.errors import AppError, bad_request, conflict, not_found
from app.database.session import pool, query, with_tx
from app.services.audit import audit
from app.services.own_records import assert_own
from app.services.client_schedule import client_email_allowed, client_settings
from app.services.clients_common import log_activity
from app.utils.dates import today_in

MAX_BYTES = 20 * 1024 * 1024         # scope 4.7.1
MAX_EMAIL_BYTES = 10 * 1024 * 1024   # most mail servers refuse larger messages
TYPES = {
    "pdf": "application/pdf", "png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg",
    "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
}
_OFFICE_PART = {"docx": "word/", "xlsx": "xl/"}


def clean_name(name: str) -> str:
    base = (name or "").replace("\\", "/").rsplit("/", 1)[-1]
    return "".join(ch for ch in base if ch.isprintable() and ch not in '"<>:|?*').strip()[-150:]


def file_kind(name: str, data: bytes) -> tuple[str, str]:
    """(extension, mime type), checked against the file's contents, not just its name."""
    if not data:
        raise bad_request("The file is empty")
    if len(data) > MAX_BYTES:
        raise AppError(413, "PAYLOAD_TOO_LARGE", "The file must be 20 MB or smaller")
    ext = name.rsplit(".", 1)[-1].lower() if "." in name else ""
    ok = False
    if ext == "pdf":
        ok = data.startswith(b"%PDF")
    elif ext == "png":
        ok = data.startswith(b"\x89PNG\r\n\x1a\n")
    elif ext in ("jpg", "jpeg"):
        ok = data.startswith(b"\xff\xd8\xff")
    elif ext in _OFFICE_PART:
        try:
            ok = any(n.startswith(_OFFICE_PART[ext]) for n in zipfile.ZipFile(io.BytesIO(data)).namelist())
        except zipfile.BadZipFile:
            ok = False
    if not ok:
        raise bad_request("Upload a PDF, DOCX, XLSX, JPG or PNG file whose contents match its name")
    return ext, TYPES[ext]


def _store(db, workspace_id, document_id, version: int, name: str, data: bytes, user_id) -> None:
    ext, mime = file_kind(name, data)
    rel = f"documents/{workspace_id}/{document_id}/{version}.{ext}"
    path = env.upload_dir / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    db.query("""INSERT INTO client_document_versions(document_id, version, file_name, file_type, size_bytes, file_path, uploaded_by)
                VALUES ($1,$2,$3,$4,$5,$6,$7)""", [document_id, version, name, mime, len(data), rel, user_id])


def _check(db, workspace_id, client_id, subscription_id) -> None:
    if not db.query("SELECT 1 FROM clients WHERE id = $1 AND workspace_id = $2", [client_id, workspace_id]).rowcount:
        raise bad_request("Unknown client", {"clientId": "Unknown client"})
    if subscription_id and not db.query("SELECT 1 FROM client_subscriptions WHERE id = $1 AND workspace_id = $2 AND client_id = $3",
                                        [subscription_id, workspace_id, client_id]).rowcount:
        raise bad_request("This subscription does not belong to the client", {"subscriptionId": "Unknown subscription"})


def _dates(issue, expiry) -> None:
    if issue and expiry and str(expiry) < str(issue):
        raise bad_request("The expiry date is before the issue date", {"expiryDate": "Must be on or after the issue date"})


_LIST = """SELECT d.*, v.file_name, v.file_type, v.size_bytes, v.uploaded_at, u.full_name AS uploaded_name, c.company_name, s.seq_no AS subscription_no
  FROM client_documents d JOIN client_document_versions v ON v.document_id = d.id AND v.version = d.current_version
  JOIN clients c ON c.id = d.client_id LEFT JOIN users u ON u.id = v.uploaded_by LEFT JOIN client_subscriptions s ON s.id = d.subscription_id
 WHERE d.workspace_id = $1 AND d.deleted_at IS NULL"""


def _dto(r: dict, today: str) -> dict:
    return {"id": r["id"], "clientId": r["client_id"], "clientName": r["company_name"], "subscriptionId": r["subscription_id"],
            "subscriptionNumber": f"SUB-{int(r['subscription_no']):04d}" if r["subscription_no"] else None, "type": r["doc_type"],
            "title": r["title"], "checklistName": r["checklist_name"], "issueDate": r["issue_date"], "expiryDate": r["expiry_date"],
            "expired": bool(r["expiry_date"] and str(r["expiry_date"]) < today), "notes": r["notes"], "version": r["current_version"],
            "fileName": r["file_name"], "fileType": r["file_type"], "size": int(r["size_bytes"]), "uploadedAt": r["uploaded_at"],
            "uploadedByName": r["uploaded_name"]}


def list_documents(ws, *, client_id=None, subscription_id=None) -> list:
    if not client_id and not subscription_id:
        raise bad_request("Choose a client or a subscription")
    assert_own(ws, client_id=client_id, subscription_id=subscription_id)
    column, value = ("d.subscription_id", subscription_id) if subscription_id else ("d.client_id", client_id)
    today = today_in(ws.timezone)
    return [_dto(r, today) for r in query(f"{_LIST} AND {column} = $2 ORDER BY d.seq_no DESC", [ws.id, value]).rows]


def get_one(ws, document_id) -> dict:
    rows = query(f"{_LIST} AND d.id = $2", [ws.id, document_id]).rows
    if not rows:
        raise not_found("Document not found")
    out = _dto(rows[0], today_in(ws.timezone))
    out["versions"] = [{"version": v["version"], "fileName": v["file_name"], "size": int(v["size_bytes"]), "uploadedAt": v["uploaded_at"],
                        "uploadedByName": v["full_name"]} for v in query(
        """SELECT v.*, u.full_name FROM client_document_versions v LEFT JOIN users u ON u.id = v.uploaded_by
            WHERE v.document_id = $1 ORDER BY v.version DESC""", [document_id]).rows]
    return out


def create(ws, user, meta: dict, data: bytes) -> dict:
    assert_own(ws, client_id=meta["clientId"], subscription_id=meta.get("subscriptionId"))
    name = clean_name(meta["fileName"])
    _dates(meta.get("issueDate"), meta.get("expiryDate"))

    def run(db):
        _check(db, ws.id, meta["clientId"], meta.get("subscriptionId"))
        doc = db.query("""INSERT INTO client_documents(workspace_id, client_id, subscription_id, doc_type, title, checklist_name, issue_date,
                                                       expiry_date, notes, created_by)
                          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id""",
                       [ws.id, meta["clientId"], meta.get("subscriptionId"), meta["type"], meta.get("title") or name, meta.get("checklistName"),
                        meta.get("issueDate"), meta.get("expiryDate"), meta.get("notes"), user.id]).rows[0]
        _store(db, ws.id, doc["id"], 1, name, data, user.id)
        log_activity(db, workspace_id=ws.id, client_id=meta["clientId"], actor_id=user.id, action="document.uploaded",
                     details={"documentId": doc["id"], "title": meta.get("title") or name})
        return doc["id"]
    return get_one(ws, with_tx(run))


def _load(db, workspace_id, document_id, lock: bool = False) -> dict:
    rows = db.query(f"SELECT * FROM client_documents WHERE id = $1 AND workspace_id = $2 AND deleted_at IS NULL{' FOR UPDATE' if lock else ''}",
                    [document_id, workspace_id]).rows
    if not rows:
        raise not_found("Document not found")
    return rows[0]


def replace(ws, user, document_id, file_name: str, data: bytes) -> dict:
    name = clean_name(file_name)

    def run(db):
        doc = _load(db, ws.id, document_id, lock=True)
        version = doc["current_version"] + 1
        _store(db, ws.id, document_id, version, name, data, user.id)
        db.query("UPDATE client_documents SET current_version = $2 WHERE id = $1", [document_id, version])
        log_activity(db, workspace_id=ws.id, client_id=doc["client_id"], actor_id=user.id, action="document.replaced",
                     details={"documentId": document_id, "title": doc["title"], "version": version})
    with_tx(run)
    return get_one(ws, document_id)


def update(ws, user, document_id, body: dict) -> dict:
    _dates(body.get("issueDate"), body.get("expiryDate"))

    def run(db):
        doc = _load(db, ws.id, document_id, lock=True)
        db.query("""UPDATE client_documents SET doc_type = $2, title = $3, checklist_name = $4, issue_date = $5, expiry_date = $6, notes = $7
                     WHERE id = $1""", [document_id, body["type"], body["title"], body.get("checklistName"), body.get("issueDate"),
                                        body.get("expiryDate"), body.get("notes")])
        audit(db, workspace_id=ws.id, actor_id=user.id, action="document.updated", entity_type="client_document", entity_id=document_id,
              metadata={"title": doc["title"]})
    with_tx(run)
    return get_one(ws, document_id)


def remove(ws, user, document_id) -> None:
    def run(db):
        doc = _load(db, ws.id, document_id, lock=True)
        db.query("UPDATE client_documents SET deleted_at = now(), deleted_by = $2 WHERE id = $1", [document_id, user.id])
        db.query("UPDATE client_notification_logs SET status = 'cancelled' WHERE document_id = $1 AND status = 'pending'", [document_id])
        log_activity(db, workspace_id=ws.id, client_id=doc["client_id"], actor_id=user.id, action="document.deleted",
                     details={"documentId": document_id, "title": doc["title"]})
    with_tx(run)


def read_file(db, workspace_id, document_id, version: Optional[int] = None) -> tuple[bytes, str, str]:
    """(bytes, mime type, file name) of the current or an older version."""
    doc = _load(db, workspace_id, document_id)
    rows = db.query("SELECT * FROM client_document_versions WHERE document_id = $1 AND version = $2",
                    [document_id, version or doc["current_version"]]).rows
    root = env.upload_dir.resolve()
    path = (root / rows[0]["file_path"]).resolve() if rows else None
    if not path or root not in path.parents or not path.is_file():
        raise not_found("The file is not available")
    return path.read_bytes(), rows[0]["file_type"], rows[0]["file_name"]


def checklist(ws, subscription_id) -> list:
    """The service's required documents and whether this subscription has each one (scope 4.5.8)."""
    if not query("SELECT 1 FROM client_subscriptions WHERE id = $1 AND workspace_id = $2", [subscription_id, ws.id]).rowcount:
        raise not_found("Subscription not found")
    today = today_in(ws.timezone)
    rows = query(
        """SELECT r.name, r.position, count(d.id) AS files,
                  count(d.id) FILTER (WHERE d.expiry_date IS NULL OR d.expiry_date >= $2::date) AS valid
             FROM client_subscriptions s JOIN service_documents r ON r.service_id = s.service_id
             LEFT JOIN client_documents d ON d.subscription_id = s.id AND d.deleted_at IS NULL AND lower(d.checklist_name) = lower(r.name)
            WHERE s.id = $1 GROUP BY r.name, r.position ORDER BY r.position""", [subscription_id, today]).rows
    return [{"name": r["name"], "status": "received" if int(r["valid"]) else "expired" if int(r["files"]) else "missing"} for r in rows]


# ------------------------------------------------------------------ email
def queue_email(ws, user, body: dict) -> dict:
    for document_id in body["documentIds"]:
        assert_own(ws, document_id=document_id)
    """Emails the chosen documents of one client to that client."""
    ids = list(dict.fromkeys(body["documentIds"]))

    def run(db):
        rows = db.query("""SELECT d.id, d.client_id, d.title, v.size_bytes FROM client_documents d
                             JOIN client_document_versions v ON v.document_id = d.id AND v.version = d.current_version
                            WHERE d.workspace_id = $1 AND d.deleted_at IS NULL AND d.id = ANY($2::uuid[]) ORDER BY d.seq_no""", [ws.id, ids]).rows
        if len(rows) != len(ids):
            raise bad_request("One of these documents no longer exists")
        if len({r["client_id"] for r in rows}) != 1:
            raise bad_request("Choose documents of one client only")
        if sum(int(r["size_bytes"]) for r in rows) > MAX_EMAIL_BYTES:
            raise bad_request("Together these files are over 10 MB. Send fewer at a time.")
        client = db.query("SELECT id, status, primary_email FROM clients WHERE id = $1", [rows[0]["client_id"]]).rows[0]
        if client["status"] != "active":
            raise conflict("This client is inactive")
        if not client_email_allowed(db, client["id"], client_settings(db, ws.id)):
            raise conflict("Email to this client is switched off")
        to = str(client["primary_email"] or "").strip().lower()
        if not to:
            raise conflict("This client has no email address to send to")
        run_id = str(uuid.uuid4())
        now = datetime.now(timezone.utc)
        db.query("""INSERT INTO client_notification_logs(workspace_id, client_id, audience, template, recipient_email, subject, body_text,
                       dedupe_key, origin, triggered_by, document_ids, scheduled_for, next_attempt_at)
                    VALUES ($1,$2,'client','documents',$3,$4,$5,$6,'manual',$7,$8,$9,$9)""",
                 [ws.id, client["id"], to, body["subject"], body["message"], f"documents:{run_id}", user.id, {"ids": ids}, now])
        log_activity(db, workspace_id=ws.id, client_id=client["id"], actor_id=user.id, action="document.emailed",
                     details={"titles": [r["title"] for r in rows], "recipient": to})
        return {"queued": 1, "recipients": [to]}
    return with_tx(run)


def email_attachments(db, n: dict) -> dict:
    """For a queued 'documents' email (shape of invoice_service.reminder_attachment, with several files)."""
    files = []
    for document_id in n["document_ids"]["ids"]:
        data, mime, name = read_file(db, n["workspace_id"], document_id)
        files.append({"filename": name, "content": data, "mime": mime})
    return {"invoice": None, "subject": n["subject"], "text": n["body_text"], "attachments": files, "attachment": files[0]}
