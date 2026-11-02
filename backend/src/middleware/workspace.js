import { query } from '../config/db.js';
import { forbidden, notFound } from '../utils/errors.js';
import { asyncHandler } from '../utils/http.js';
import { can, ASSIGNEE_PERMISSIONS } from '../utils/permissions.js';
import { assertWritable, workspaceEntitlements } from '../services/entitlements.js';

const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Resolves :workspaceId, verifies ACTIVE membership, then checks the permission.
 * Non-members get the same 404 as a nonexistent workspace, so existence never leaks.
 * With { assignee: true }, plain members pass for assignee-scoped permissions and
 * req.workspace.assigneeOnly is set: the service must then verify the record is assigned to them.
 * The workspace's subscription is loaded into req.workspace.entitlements. When it does not allow changes (ended or
 * missing), every write is refused with 402 unless the route opts in with { allowRestricted: true } (leaving, removing
 * people, revoking invitations, personal preferences).
 */
export const workspaceAccess = (permission, { assignee = false, allowSuspended = false, allowRestricted = false } = {}) =>
  asyncHandler(async (req, _res, next) => {
    const id = req.params.workspaceId;
    if (!UUID.test(id)) throw notFound('Workspace not found');
    const { rows } = await query(
      `SELECT w.id, w.name, w.type, w.timezone, w.default_currency, w.status AS ws_status, m.role
         FROM workspaces w JOIN workspace_members m ON m.workspace_id = w.id
        WHERE w.id = $1 AND m.user_id = $2 AND m.status = 'active'`,
      [id, req.user.id],
    );
    const ws = rows[0];
    if (!ws || ws.ws_status === 'archived') throw notFound('Workspace not found');
    if (ws.ws_status === 'suspended' && !allowSuspended) throw forbidden('This workspace is suspended');
    let allowed = can(ws.role, permission);
    let assigneeOnly = false;
    if (!allowed && assignee && ASSIGNEE_PERMISSIONS.has(permission) && ws.role === 'member') {
      allowed = true;
      assigneeOnly = true;
    }
    if (!allowed) throw forbidden();
    req.workspace = {
      id: ws.id, name: ws.name, type: ws.type, timezone: ws.timezone,
      currency: ws.default_currency, role: ws.role, assigneeOnly,
    };
    req.workspace.entitlements = await workspaceEntitlements({ query }, ws.id);
    if (!SAFE.has(req.method) && !allowRestricted) assertWritable(req.workspace.entitlements);
    next();
  });
