"""The company's own client fields (scope 4.4.3). Answers are never compulsory, so imports and quick entry keep working.
Removing a field hides it; what clients already have stored is not erased until the client is saved again."""
from __future__ import annotations

from app.database.session import pool, query
from app.services.audit import audit


def get_fields(db, workspace_id) -> list:
    rows = db.query("SELECT fields FROM client_field_settings WHERE workspace_id = $1", [workspace_id]).rows
    return rows[0]["fields"]["items"] if rows else []


def save_fields(ws, user, fields: list) -> list:
    items = [{"label": f["label"], "type": f["type"], "options": f["options"], "required": False} for f in fields]
    query("""INSERT INTO client_field_settings(workspace_id, fields) VALUES ($1,$2)
             ON CONFLICT (workspace_id) DO UPDATE SET fields = EXCLUDED.fields, updated_at = now()""", [ws.id, {"items": items}])
    audit(None, workspace_id=ws.id, actor_id=user.id, action="clients.fields", entity_type="workspace", entity_id=ws.id,
          metadata={"fields": [f["label"] for f in items]})
    return get_fields(pool, ws.id)
