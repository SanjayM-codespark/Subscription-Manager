"""PostgreSQL access.

The Node backend talks to PostgreSQL with hand-written SQL ($1, $2 ... placeholders). To keep every query and its
behaviour identical, this layer runs the same SQL through a SQLAlchemy 2.x engine (psycopg 3 driver). `$n`
placeholders are translated to named binds. Result types follow node-pg: DATE/NUMERIC/TIME/UUID/INET come back as
strings, BIGINT as int, timestamptz as aware datetimes, dict parameters become JSONB.
"""
from __future__ import annotations

import re
from typing import Any, Callable, Iterable, Optional

from psycopg.types.json import Jsonb
from psycopg.types.string import TextLoader
from sqlalchemy import create_engine, event

from app.core.config import env


class Row(dict):
    """dict with attribute access (row.full_name)."""

    __slots__ = ()

    def __getattr__(self, k: str) -> Any:
        try:
            return self[k]
        except KeyError as e:
            raise AttributeError(k) from e


class Result:
    __slots__ = ("rows", "rowcount")

    def __init__(self, rows: list, rowcount: int):
        self.rows = rows
        self.rowcount = rowcount


engine = create_engine(env.sqlalchemy_url, pool_size=10, max_overflow=10, pool_pre_ping=True)


@event.listens_for(engine, "connect")
def _on_connect(dbapi_conn, _record):
    # node-pg parity: these types stay plain text
    for name in ("date", "numeric", "time", "uuid", "inet"):
        dbapi_conn.adapters.register_loader(name, TextLoader)


_PH = re.compile(r"\$(\d+)")


def _adapt(v: Any) -> Any:
    if isinstance(v, dict):
        return Jsonb(v)
    return v


def _prep(sql: str, params: Optional[Iterable[Any]]):
    """`$n` -> `%(pn)s` for the DBAPI (SQLAlchemy's :name binds cannot be followed by `::cast`)."""
    p = {f"p{i + 1}": _adapt(v) for i, v in enumerate(params or [])}
    return _PH.sub(lambda m: f"%(p{m.group(1)})s", sql.replace("%", "%%")), p


def _run(conn, sql: str, params: Optional[Iterable[Any]]) -> Result:
    stmt, p = _prep(sql, params)
    res = conn.exec_driver_sql(stmt, p)
    if res.returns_rows:
        rows = [Row(r._mapping) for r in res]
        return Result(rows, len(rows))
    return Result([], res.rowcount)


class Tx:
    """A connection inside a transaction; same query() signature as the pool."""

    def __init__(self, conn):
        self._conn = conn

    def query(self, sql: str, params: Optional[Iterable[Any]] = None) -> Result:
        return _run(self._conn, sql, params)


class _Pool:
    """Autocommit-per-statement access (like pool.query in node-pg)."""

    def query(self, sql: str, params: Optional[Iterable[Any]] = None) -> Result:
        with engine.begin() as conn:
            return _run(conn, sql, params)


pool = _Pool()


def query(sql: str, params: Optional[Iterable[Any]] = None) -> Result:
    return pool.query(sql, params)


def with_tx(fn: Callable[[Tx], Any]) -> Any:
    """Runs fn(tx) inside a transaction; rolls back on any exception."""
    with engine.begin() as conn:
        return fn(Tx(conn))


def dispose() -> None:
    engine.dispose()


def sqlstate(e: BaseException):
    """PostgreSQL SQLSTATE of a database error (e.g. '23505' unique violation), else None."""
    return getattr(getattr(e, "orig", None), "sqlstate", None)


def query_arrays(sql: str, params: Optional[Iterable[Any]] = None) -> list[list]:
    """Rows as lists in column order (like node-pg rowMode: 'array')."""
    stmt, p = _prep(sql, params)
    with engine.begin() as conn:
        return [list(r) for r in conn.exec_driver_sql(stmt, p)]
