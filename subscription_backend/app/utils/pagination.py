from __future__ import annotations

import math
import re
from typing import Any, Optional

from pydantic import BaseModel, Field, StringConstraints
from typing_extensions import Annotated

from app.database.session import pool

PAGE_SIZES = [10, 25, 50, 100]


class PageQ(BaseModel):
    """`page` (1-based) and `pageSize` (1..100, default 10)."""

    page: int = Field(1, ge=1, le=1_000_000)
    pageSize: int = Field(10, ge=1, le=100)


class OptionalPageQ(BaseModel):
    """For small lists also used whole by dropdowns: no `page` means 'everything'."""

    page: Optional[int] = Field(None, ge=1, le=1_000_000)
    pageSize: int = Field(10, ge=1, le=100)
    q: Optional[Annotated[str, StringConstraints(strip_whitespace=True, max_length=100)]] = None


def page_meta(page: int, page_size: int, total: int) -> dict:
    total_pages = math.ceil(total / page_size)
    return {"page": page, "pageSize": page_size, "total": total, "totalPages": total_pages,
            "hasNextPage": page < total_pages, "hasPreviousPage": page > 1}


def order_by(allow: dict, sort: Optional[str], order: Optional[str], fallback: dict, tie_breaker: Optional[str] = None) -> str:
    """ORDER BY from an allowlist of {key: 'sql expression'}; never interpolates user input."""
    use = bool(sort and sort in allow)
    key = sort if use else fallback["key"]
    direction = (order or "asc") if use else (order or fallback["order"])
    d = "DESC" if direction == "desc" else "ASC"
    return f"ORDER BY {allow[key]} {d}{', ' + tie_breaker if tie_breaker else ''}"


def page_rows(sql: str, params: list, page: int, page_size: int, db=None):
    """sql must select COUNT(*) OVER() AS total and end with ORDER BY."""
    db = db or pool
    rows = db.query(f"{sql} LIMIT {int(page_size)} OFFSET {int((page - 1) * page_size)}", params).rows
    total = int(rows[0]["total"]) if rows else 0
    if not rows and page > 1:
        probe = db.query(f"{sql} LIMIT 1", params).rows
        total = int(probe[0]["total"]) if probe else 0
    return rows, page_meta(page, page_size, total)


def page_array(items: list, page: int, page_size: int):
    return items[(page - 1) * page_size: page * page_size], page_meta(page, page_size, len(items))


def like_pattern(q: str) -> str:
    return "%" + re.sub(r"([%_\\])", r"\\\1", q) + "%"
