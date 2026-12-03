"""Response helpers: same envelope and JSON formatting as the Express backend."""
from __future__ import annotations

import json
from datetime import date, datetime, timezone
from decimal import Decimal
from typing import Any
from uuid import UUID

from starlette.responses import Response


def _default(o: Any):
    if isinstance(o, datetime):
        if o.tzinfo is None:
            o = o.replace(tzinfo=timezone.utc)
        o = o.astimezone(timezone.utc)
        # JavaScript Date#toJSON: 2026-01-02T03:04:05.123Z
        return o.strftime("%Y-%m-%dT%H:%M:%S.") + f"{o.microsecond // 1000:03d}Z"
    if isinstance(o, date):
        return o.isoformat()
    if isinstance(o, (Decimal, UUID)):
        return str(o)
    if isinstance(o, (set, frozenset, tuple)):
        return list(o)
    if isinstance(o, (bytes, bytearray)):
        return o.decode()
    return str(o)


def dumps(obj: Any) -> str:
    return json.dumps(obj, default=_default, separators=(",", ":"), ensure_ascii=False)


class JSONResp(Response):
    media_type = "application/json; charset=utf-8"

    def __init__(self, content: Any, status_code: int = 200, headers: dict | None = None):
        super().__init__(dumps(content).encode("utf-8"), status_code=status_code, headers=headers, media_type=self.media_type)


def ok(data: Any, meta: Any = None, status: int = 200) -> JSONResp:
    body: dict = {"success": True, "data": data}
    if meta:
        body["meta"] = meta
    return JSONResp(body, status)


def created(data: Any) -> JSONResp:
    return ok(data, None, 201)


def iso(d) -> str:
    """JavaScript `new Date(d).toISOString()` (used inside idempotency keys, so the format must match exactly)."""
    if isinstance(d, str):
        d = datetime.fromisoformat(d.replace("Z", "+00:00"))
    return _default(d)
