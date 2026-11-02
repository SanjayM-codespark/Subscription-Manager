import { workspaceAccess } from '../../middleware/workspace.js';
import { badRequest, forbidden } from '../../utils/errors.js';

/**
 * Client management belongs to company workspaces only. Personal workspaces keep their own renewal workflow untouched,
 * so every route here refuses them even for the workspace owner.
 */
const companyOnly = (req, _res, next) => (req.workspace.type === 'company'
  ? next()
  : next(forbidden('Client management is available in company workspaces only')));

export const clientAccess = (permission, opts) => [workspaceAccess(permission, opts), companyOnly];

/** One audit trail for everything staff do to a client, service, renewal or payment. */
export async function logActivity(db, { workspaceId, clientId = null, serviceId = null, termId = null, actorId = null, action, details = {} }) {
  await db.query(
    `INSERT INTO renewal_activity_logs(workspace_id, client_id, service_id, service_renewal_id, actor_user_id, action, details)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [workspaceId, clientId, serviceId, termId, actorId, action, details],
  );
}

const pad = (n, w = 4) => String(n).padStart(w, '0');
export const clientCode = (n) => `CLT-${pad(n)}`;
export const serviceCode = (n) => `SVC-${pad(n)}`;

/** "12.50" -> 1250. Amounts are validated to at most 2 decimals, so this is exact. */
export const cents = (v) => {
  const [a, b = ''] = String(v).split('.');
  return Number(a) * 100 + Number(`${b}00`.slice(0, 2));
};

/** A tenant check used by every write that takes an id from the request body: the row must live in this workspace. */
export async function assertInWorkspace(db, table, id, workspaceId, label) {
  if (!id) return;
  const { rowCount } = await db.query(`SELECT 1 FROM ${table} WHERE id = $1 AND workspace_id = $2`, [id, workspaceId]);
  if (!rowCount) throw badRequest(`Unknown ${label}`);
}
