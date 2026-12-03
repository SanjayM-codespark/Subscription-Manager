"""Workspace payment records + receipts (modules/payments/service.js)."""
from __future__ import annotations

from pathlib import Path
from typing import Optional

from app.core.config import env
from app.core.errors import bad_request, conflict, forbidden, not_found
from app.database.session import pool, query, with_tx
from app.services.audit import audit
from app.utils.pagination import like_pattern, order_by, page_rows

PAYMENT_SORTS = {"id": "p.id", "date": "p.payment_date", "amount": "p.amount", "renewal": "lower(r.name)", "created": "p.created_at"}


def payment_dto(p) -> dict:
    out = {
        "id": p["id"], "number": p["seq_no"], "workspaceId": p["workspace_id"], "renewalId": p["renewal_id"],
        "renewalPeriodId": p["renewal_period_id"], "amount": p["amount"], "currency": p["currency"],
        "paymentDate": p["payment_date"], "method": p["method"], "transactionRef": p["transaction_ref"],
        "hasReceipt": bool(p["receipt_path"]), "notes": p["notes"], "status": p["status"],
        "correctsPaymentId": p["corrects_payment_id"], "recordedBy": p["recorded_by"], "createdAt": p["created_at"],
    }
    if p.get("renewal_name") is not None:
        out["renewalName"] = p["renewal_name"]
    return out


def insert_payment(db, ws, user, d: dict) -> dict:
    """Inserts a confirmed external payment; the period must belong to the same renewal AND workspace."""
    rows = db.query("SELECT id, status, currency FROM renewal_periods WHERE id = $1 AND renewal_id = $2 AND workspace_id = $3",
                    [d.get("periodId"), d["renewalId"], ws.id]).rows
    if not rows:
        raise bad_request("Renewal period not found for this renewal")
    per = rows[0]
    if per["status"] == "cancelled":
        raise conflict("Cannot record a payment against a cancelled period")
    r = db.query(
        """INSERT INTO payments(workspace_id, renewal_id, renewal_period_id, amount, currency, payment_date, method,
       transaction_ref, notes, corrects_payment_id, recorded_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *""",
        [ws.id, d["renewalId"], d["periodId"], d["amount"], d.get("currency") or per["currency"], d["paymentDate"], d["method"],
         d.get("transactionRef"), d.get("notes"), d.get("correctsPaymentId"), user.id],
    ).rows[0]
    return payment_dto(r)


def _assert_renewal_access(db, ws, user, renewal_id) -> None:
    rows = db.query("SELECT assigned_user_id FROM renewals WHERE id = $1 AND workspace_id = $2", [renewal_id, ws.id]).rows
    if not rows:
        raise not_found("Renewal not found")
    if ws.assigneeOnly and rows[0]["assigned_user_id"] != user.id:
        raise forbidden()


def record(ws, user, renewal_id, d: dict, ip) -> dict:
    def run(db):
        _assert_renewal_access(db, ws, user, renewal_id)
        period_id = d.get("periodId")
        if not period_id:
            # default: the open period, else the most recently completed one
            rows = db.query(
                """SELECT id FROM renewal_periods WHERE renewal_id = $1 AND workspace_id = $2 AND status IN ('current','completed')
          ORDER BY (status = 'current') DESC, period_start DESC LIMIT 1""", [renewal_id, ws.id]).rows
            period_id = rows[0]["id"] if rows else None
            if not period_id:
                raise conflict("No period available for this payment")
        p = insert_payment(db, ws, user, {**d, "renewalId": renewal_id, "periodId": period_id})
        audit(db, workspace_id=ws.id, actor_id=user.id, action="payment.recorded", entity_type="payment", entity_id=p["id"],
              metadata={"amount": p["amount"], "currency": p["currency"]}, ip=ip)
        return p
    return with_tx(run)


def get_one(ws, id_) -> dict:
    rows = query("SELECT p.*, r.name AS renewal_name FROM payments p JOIN renewals r ON r.id = p.renewal_id WHERE p.id = $1 AND p.workspace_id = $2",
                 [id_, ws.id]).rows
    if not rows:
        raise not_found("Payment not found")
    return payment_dto(rows[0])


def list_payments(ws, *, page, page_size, renewalId=None, from_=None, to=None, method=None, currency=None, q=None,
                  sort=None, order=None, includeVoided=False) -> dict:
    params: list = [ws.id]
    where = ["p.workspace_id = $1"]

    def add(sql, v):
        params.append(v)
        where.append(sql.replace("?", f"${len(params)}"))

    if renewalId:
        add("p.renewal_id = ?", renewalId)
    if from_:
        add("p.payment_date >= ?", from_)
    if to:
        add("p.payment_date <= ?", to)
    if method:
        add("p.method = ?", method)
    if currency:
        add("p.currency = ?", currency)
    if q:
        params.append(like_pattern(q))
        where.append(f"(r.name ILIKE ${len(params)} OR p.transaction_ref ILIKE ${len(params)})")
    if not includeVoided:
        where.append("p.status = 'confirmed'")
    where_sql = " AND ".join(where)
    ordering = (order_by(PAYMENT_SORTS, sort, order, {"key": "date", "order": "desc"}, "p.created_at DESC, p.id") if sort
                else "ORDER BY p.payment_date DESC, p.created_at DESC, p.id")
    rows, meta = page_rows(
        f"""SELECT p.*, r.name AS renewal_name, COUNT(*) OVER() AS total
       FROM payments p JOIN renewals r ON r.id = p.renewal_id WHERE {where_sql} {ordering}""",
        params, page, page_size)
    # totals are per currency (never mixed) and cover all matching confirmed rows, not just this page
    totals = [{"currency": t["currency"], "total": t["total"], "count": int(t["count"])} for t in query(
        f"""SELECT p.currency, SUM(p.amount) AS total, COUNT(*) AS count FROM payments p JOIN renewals r ON r.id = p.renewal_id
      WHERE {where_sql} AND p.status = 'confirmed' GROUP BY p.currency ORDER BY p.currency""", params).rows]
    return {"items": [payment_dto(r) for r in rows], "totals": totals, "meta": meta}


def correct(ws, user, payment_id, d: dict, ip) -> dict:
    """Audited correction: the original is voided and a replacement linked to it is inserted."""
    def run(db):
        rows = db.query("SELECT * FROM payments WHERE id = $1 AND workspace_id = $2 FOR UPDATE", [payment_id, ws.id]).rows
        if not rows:
            raise not_found("Payment not found")
        old = rows[0]
        _assert_renewal_access(db, ws, user, old["renewal_id"])
        if old["status"] != "confirmed":
            raise conflict("This payment has already been voided or corrected")
        db.query("UPDATE payments SET status = 'voided' WHERE id = $1", [payment_id])
        merged = {"renewalId": old["renewal_id"], "periodId": old["renewal_period_id"], "currency": old["currency"], "method": old["method"],
                  "transactionRef": old["transaction_ref"], "notes": old["notes"], "amount": old["amount"], "paymentDate": old["payment_date"],
                  **d, "correctsPaymentId": payment_id}
        p = insert_payment(db, ws, user, merged)
        if old["receipt_path"]:
            db.query("UPDATE payments SET receipt_path = $2 WHERE id = $1", [p["id"], old["receipt_path"]])
        audit(db, workspace_id=ws.id, actor_id=user.id, action="payment.corrected", entity_type="payment", entity_id=p["id"],
              metadata={"replaces": payment_id, "reason": d.get("reason"),
                        "before": {"amount": old["amount"], "date": old["payment_date"], "method": old["method"]}}, ip=ip)
        return p
    return with_tx(run)


# ------------------------------------------------------------------ receipts
_SIGNATURES = [
    {"mime": "application/pdf", "ext": "pdf", "test": lambda b: b[:4] == b"%PDF"},
    {"mime": "image/png", "ext": "png", "test": lambda b: b[:4] == bytes([0x89, 0x50, 0x4E, 0x47])},
    {"mime": "image/jpeg", "ext": "jpg", "test": lambda b: b[:3] == bytes([0xFF, 0xD8, 0xFF])},
]
_MIME_BY_EXT = {s["ext"]: s["mime"] for s in _SIGNATURES}
RECEIPT_TYPES = [s["mime"] for s in _SIGNATURES]


def save_receipt(ws, user, payment_id, buffer: Optional[bytes], ip) -> None:
    if not buffer:
        raise bad_request("Empty upload")
    sig = next((s for s in _SIGNATURES if s["test"](buffer)), None)
    if not sig:
        raise bad_request("Receipt must be a PDF, PNG or JPEG file")
    rows = query("SELECT * FROM payments WHERE id = $1 AND workspace_id = $2", [payment_id, ws.id]).rows
    if not rows:
        raise not_found("Payment not found")
    _assert_renewal_access(pool, ws, user, rows[0]["renewal_id"])
    rel = f"{ws.id}/{payment_id}.{sig['ext']}"
    abs_ = env.upload_dir / rel
    abs_.parent.mkdir(parents=True, exist_ok=True)
    abs_.write_bytes(buffer)
    query("UPDATE payments SET receipt_path = $2 WHERE id = $1", [payment_id, rel])
    audit(None, workspace_id=ws.id, actor_id=user.id, action="payment.receipt_attached", entity_type="payment", entity_id=payment_id, ip=ip)


def read_receipt(ws, payment_id):
    rows = query("SELECT receipt_path FROM payments WHERE id = $1 AND workspace_id = $2", [payment_id, ws.id]).rows
    if not rows or not rows[0]["receipt_path"]:
        raise not_found("No receipt on file")
    root = env.upload_dir
    abs_ = (root / rows[0]["receipt_path"]).resolve()
    if root not in abs_.parents or not abs_.is_file():
        raise not_found("No receipt on file")
    return abs_.read_bytes(), _MIME_BY_EXT.get(abs_.suffix[1:], "application/octet-stream")
