"""Applies the SQL migrations (alembic/sql/*.sql) that the database has not seen yet.

Same mechanism and bookkeeping table (`schema_migrations`) as the Node backend, so a database migrated by either
backend is recognised by the other and nothing is applied twice. `alembic upgrade head` calls this function too.
"""
from __future__ import annotations

import sys
from pathlib import Path

from app.core.config import ROOT
from app.database.session import dispose, engine

SQL_DIR = ROOT / "alembic" / "sql"


def migrate(conn=None) -> list[str]:
    applied: list[str] = []
    own = conn is None
    raw = engine.raw_connection() if own else conn
    try:
        cur = raw.cursor()
        cur.execute("CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())")
        raw.commit()
        # advisory lock so concurrent deploys do not race
        cur.execute("SELECT pg_advisory_lock(727274)")
        try:
            cur.execute("SELECT name FROM schema_migrations")
            done = {r[0] for r in cur.fetchall()}
            for f in sorted(SQL_DIR.glob("*.sql")):
                if f.name in done:
                    continue
                try:
                    cur.execute(f.read_text(encoding="utf-8"))
                    cur.execute("INSERT INTO schema_migrations(name) VALUES (%s)", (f.name,))
                    raw.commit()
                except Exception as e:
                    raw.rollback()
                    raise RuntimeError(f"migration {f.name} failed: {e}") from e
                applied.append(f.name)
                print(f"applied {f.name}")
        finally:
            cur.execute("SELECT pg_advisory_unlock(727274)")
            raw.commit()
    finally:
        if own:
            raw.close()
    return applied


if __name__ == "__main__":
    try:
        migrate()
    except Exception as exc:  # noqa: BLE001
        print(exc)
        sys.exit(1)
    finally:
        dispose()
