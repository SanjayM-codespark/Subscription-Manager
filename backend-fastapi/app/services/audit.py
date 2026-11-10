from __future__ import annotations

from typing import Any, Optional

from app.database.session import pool


def audit(db: Optional[Any], *, workspace_id=None, actor_id=None, actor_operator_id=None, action: str,
          entity_type=None, entity_id=None, metadata=None, ip=None) -> None:
    """Writes an audit row; pass a tx as `db` to make it part of the same transaction."""
    (db or pool).query(
        """INSERT INTO audit_logs(workspace_id, actor_user_id, actor_operator_id, action, entity_type, entity_id, metadata, ip)
     VALUES ($1,$2,$8,$3,$4,$5,$6,$7)""",
        [workspace_id, actor_id, action, entity_type, str(entity_id) if entity_id else None,
         metadata if metadata is not None else {}, ip, actor_operator_id],
    )
