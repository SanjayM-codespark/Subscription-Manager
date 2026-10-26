import { pool } from '../config/db.js';

/** Writes an audit row; pass a tx client as `db` to make it part of the same transaction. */
export async function audit(db, { workspaceId = null, actorId = null, actorOperatorId = null, action, entityType = null, entityId = null, metadata = {}, ip = null }) {
  await (db ?? pool).query(
    `INSERT INTO audit_logs(workspace_id, actor_user_id, actor_operator_id, action, entity_type, entity_id, metadata, ip)
     VALUES ($1,$2,$8,$3,$4,$5,$6,$7)`,
    [workspaceId, actorId, action, entityType, entityId ? String(entityId) : null, metadata, ip, actorOperatorId],
  );
}
