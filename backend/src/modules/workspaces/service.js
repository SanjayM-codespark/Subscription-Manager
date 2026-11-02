import { query, withTx } from '../../config/db.js';
import { assertFeature, assertWithinLimit, usage, userEntitlements, workspaceEntitlements } from '../../services/entitlements.js';
import { randomToken, sha256 } from '../../utils/crypto.js';
import { badRequest, conflict, forbidden, notFound } from '../../utils/errors.js';
import { rank } from '../../utils/permissions.js';
import { audit } from '../../services/audit.js';
import { sendMail } from '../../services/mailer.js';
import * as tpl from '../../services/email-templates.js';
import { likePattern, pageRows } from '../../utils/pagination.js';

const INVITE_TTL_DAYS = 7;

const wsDto = (r) => ({
  id: r.id, name: r.name, type: r.type, timezone: r.timezone, defaultCurrency: r.default_currency,
  status: r.status, profile: r.profile, role: r.role, createdAt: r.created_at, updatedAt: r.updated_at,
});

/** Plan, access mode, limits and current usage for one workspace (as the owner's subscription defines them). */
export async function entitlementSummary(workspace, userId) {
  const ent = workspace.entitlements;
  const db = { query };
  const used = {
    maxActiveRenewals: await usage.activeRenewals(db, workspace.id),
    maxCustomCategories: await usage.customCategories(db, workspace.id),
    ...(workspace.type === 'company' ? { maxMembers: await usage.activeMembers(db, workspace.id) } : {}),
    maxCompanies: await usage.ownedCompanies(db, ent.payerUserId),
  };
  return {
    plan: ent.plan, mode: ent.access.mode, status: ent.access.status, periodEnd: ent.access.periodEnd, graceEndsAt: ent.access.graceEndsAt,
    writable: ent.writable, limits: ent.limits, features: ent.features, usage: used,
    youArePayer: ent.payerUserId === userId,
  };
}

export async function listMine(userId) {
  const { rows } = await query(
    `SELECT w.*, m.role FROM workspaces w JOIN workspace_members m ON m.workspace_id = w.id
      WHERE m.user_id = $1 AND m.status = 'active' AND w.status <> 'archived'
      ORDER BY (w.type = 'personal') DESC, w.name`,
    [userId],
  );
  return rows.map(wsDto);
}

export async function createCompany(user, { name, timezone, currency, profile }, ip) {
  if (!user.emailVerified) throw forbidden('Verify your email before creating a company workspace');
  return withTx(async (db) => {
    // one company at a time per user, so two parallel requests cannot both slip under the limit
    await db.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [user.id]);
    const ent = await userEntitlements(db, user.id);
    assertFeature(ent, 'companyWorkspaces');
    assertWithinLimit(ent, 'maxCompanies', await usage.ownedCompanies(db, user.id));
    const ws = (await db.query(
      `INSERT INTO workspaces(name, type, timezone, default_currency, profile, created_by)
       VALUES ($1,'company',$2,$3,$4,$5) RETURNING *`,
      [name, timezone, currency, profile ?? {}, user.id],
    )).rows[0];
    await db.query(`INSERT INTO workspace_members(workspace_id, user_id, role) VALUES ($1,$2,'owner')`, [ws.id, user.id]);
    await audit(db, { workspaceId: ws.id, actorId: user.id, action: 'workspace.created', entityType: 'workspace', entityId: ws.id, ip });
    return wsDto({ ...ws, role: 'owner' });
  });
}

export async function get(workspaceId, role) {
  const { rows } = await query('SELECT * FROM workspaces WHERE id = $1', [workspaceId]);
  return wsDto({ ...rows[0], role });
}

export async function update(workspaceId, actor, patch, ip) {
  const { rows } = await query(
    `UPDATE workspaces SET name = COALESCE($2, name), timezone = COALESCE($3, timezone),
            default_currency = COALESCE($4, default_currency), profile = COALESCE($5, profile)
      WHERE id = $1 RETURNING *`,
    [workspaceId, patch.name ?? null, patch.timezone ?? null, patch.currency ?? null, patch.profile ?? null],
  );
  await audit(null, { workspaceId, actorId: actor.id, action: 'workspace.updated', entityType: 'workspace', entityId: workspaceId, metadata: patch, ip });
  return wsDto({ ...rows[0], role: actor.role });
}

/** Archives (soft-deletes) a company workspace; data is retained per the retention policy. */
export async function archive(workspace, actorId, ip) {
  if (workspace.type !== 'company') throw badRequest('A personal workspace cannot be deleted; deactivate your account instead');
  await withTx(async (db) => {
    await db.query(`UPDATE workspaces SET status = 'archived' WHERE id = $1`, [workspace.id]);
    await db.query(`UPDATE notifications SET status = 'cancelled' WHERE workspace_id = $1 AND status = 'pending'`, [workspace.id]);
    await audit(db, { workspaceId: workspace.id, actorId, action: 'workspace.archived', entityType: 'workspace', entityId: workspace.id, ip });
  });
}

export async function transferOwnership(workspace, actorId, newOwnerId, ip) {
  if (workspace.type !== 'company') throw badRequest('Personal workspaces cannot change owner');
  if (newOwnerId === actorId) throw badRequest('You already own this workspace');
  await withTx(async (db) => {
    const target = (await db.query(
      `SELECT id FROM workspace_members WHERE workspace_id = $1 AND user_id = $2 AND status = 'active' FOR UPDATE`,
      [workspace.id, newOwnerId],
    )).rows[0];
    if (!target) throw badRequest('The new owner must be an active member of this workspace');
    // demote first: only one active owner may exist at any moment
    await db.query(`UPDATE workspace_members SET role = 'admin' WHERE workspace_id = $1 AND user_id = $2`, [workspace.id, actorId]);
    await db.query(`UPDATE workspace_members SET role = 'owner' WHERE workspace_id = $1 AND user_id = $2`, [workspace.id, newOwnerId]);
    await audit(db, { workspaceId: workspace.id, actorId, action: 'workspace.ownership_transferred', entityType: 'workspace', entityId: workspace.id, metadata: { to: newOwnerId }, ip });
  });
}

// ------------------------------------------------------------------ members
const memberDto = (r) => ({ number: r.seq_no, userId: r.user_id, email: r.email, fullName: r.full_name, role: r.role, joinedAt: r.created_at });

/** Without `f.page` returns every member (dropdowns); with it, one page plus meta. */
export async function listMembers(workspaceId, f = {}) {
  const params = [workspaceId];
  let search = '';
  if (f.q) { params.push(likePattern(f.q)); search = ' AND (u.email ILIKE $2 OR u.full_name ILIKE $2)'; }
  const base = `FROM workspace_members m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = $1 AND m.status = 'active'${search}`;
  const cols = 'm.seq_no, u.id AS user_id, u.email, u.full_name, m.role, m.created_at';
  if (!f.page) return { items: (await query(`SELECT ${cols} ${base} ORDER BY m.created_at`, params)).rows.map(memberDto) };
  const { rows, meta } = await pageRows(`SELECT ${cols}, COUNT(*) OVER() AS total ${base} ORDER BY m.created_at, u.id`, params, f);
  return { items: rows.map(memberDto), meta };
}

function assertPersonalIsolated(workspace) {
  if (workspace.type === 'personal') throw badRequest('Personal workspaces have a single member');
}

export async function changeRole(workspace, actor, targetUserId, newRole, ip) {
  assertPersonalIsolated(workspace);
  await withTx(async (db) => {
    const t = (await db.query(
      `SELECT role FROM workspace_members WHERE workspace_id = $1 AND user_id = $2 AND status = 'active' FOR UPDATE`,
      [workspace.id, targetUserId],
    )).rows[0];
    if (!t) throw notFound('Member not found');
    if (t.role === 'owner') throw forbidden('The owner role can only change via ownership transfer');
    if (rank(actor.role) <= rank(t.role) || rank(actor.role) <= rank(newRole)) throw forbidden('You cannot assign or modify a role at or above your own');
    await db.query(`UPDATE workspace_members SET role = $3 WHERE workspace_id = $1 AND user_id = $2`, [workspace.id, targetUserId, newRole]);
    await audit(db, { workspaceId: workspace.id, actorId: actor.id, action: 'member.role_changed', entityType: 'user', entityId: targetUserId, metadata: { from: t.role, to: newRole }, ip });
  });
}

export async function removeMember(workspace, actor, targetUserId, ip) {
  assertPersonalIsolated(workspace);
  await withTx(async (db) => {
    const t = (await db.query(
      `SELECT role FROM workspace_members WHERE workspace_id = $1 AND user_id = $2 AND status = 'active' FOR UPDATE`,
      [workspace.id, targetUserId],
    )).rows[0];
    if (!t) throw notFound('Member not found');
    if (t.role === 'owner') throw forbidden('The owner cannot be removed; transfer ownership first');
    const self = targetUserId === actor.id;
    if (!self && rank(actor.role) <= rank(t.role)) throw forbidden('You cannot remove a member at or above your own role');
    if (!self && !['owner', 'admin'].includes(actor.role)) throw forbidden();
    await db.query(`UPDATE workspace_members SET status = 'removed' WHERE workspace_id = $1 AND user_id = $2`, [workspace.id, targetUserId]);
    await db.query(`UPDATE renewals SET assigned_user_id = NULL WHERE workspace_id = $1 AND assigned_user_id = $2`, [workspace.id, targetUserId]);
    await db.query(`UPDATE renewals SET owner_user_id = NULL WHERE workspace_id = $1 AND owner_user_id = $2`, [workspace.id, targetUserId]);
    await db.query(`UPDATE notifications SET status = 'cancelled' WHERE workspace_id = $1 AND user_id = $2 AND status = 'pending'`, [workspace.id, targetUserId]);
    await audit(db, { workspaceId: workspace.id, actorId: actor.id, action: self ? 'member.left' : 'member.removed', entityType: 'user', entityId: targetUserId, ip });
  });
}

// -------------------------------------------------------------- invitations
export async function createInvitation(workspace, actor, { email, role }, ip) {
  assertPersonalIsolated(workspace);
  if (rank(actor.role) <= rank(role)) throw forbidden('You cannot invite someone at or above your own role');
  const existing = await query(
    `SELECT 1 FROM workspace_members m JOIN users u ON u.id = m.user_id
      WHERE m.workspace_id = $1 AND u.email = $2 AND m.status = 'active'`,
    [workspace.id, email],
  );
  if (existing.rowCount) throw conflict('This person is already a member');
  const token = randomToken();
  const inv = await withTx(async (db) => {
    // replace any previous pending invitation to the same address
    await db.query(
      `UPDATE workspace_invitations SET revoked_at = now()
        WHERE workspace_id = $1 AND email = $2 AND accepted_at IS NULL AND revoked_at IS NULL`,
      [workspace.id, email],
    );
    await db.query('SELECT 1 FROM workspaces WHERE id = $1 FOR UPDATE', [workspace.id]);
    assertWithinLimit(await workspaceEntitlements(db, workspace.id), 'maxMembers', await usage.members(db, workspace.id));
    const row = (await db.query(
      `INSERT INTO workspace_invitations(workspace_id, email, role, token_hash, invited_by, expires_at)
       VALUES ($1,$2,$3,$4,$5, now() + make_interval(days => $6)) RETURNING id, email, role, expires_at`,
      [workspace.id, email, role, sha256(token), actor.id, INVITE_TTL_DAYS],
    )).rows[0];
    await audit(db, { workspaceId: workspace.id, actorId: actor.id, action: 'invitation.created', entityType: 'invitation', entityId: row.id, metadata: { email, role }, ip });
    return row;
  });
  const inviter = (await query('SELECT full_name FROM users WHERE id = $1', [actor.id])).rows[0].full_name;
  await sendMail({ to: email, ...tpl.invitation(inviter, workspace.name, role, token) }).catch(() => {});
  return { id: inv.id, email: inv.email, role: inv.role, expiresAt: inv.expires_at };
}

export async function listInvitations(workspaceId, f = {}) {
  const params = [workspaceId];
  let search = '';
  if (f.q) { params.push(likePattern(f.q)); search = ' AND email ILIKE $2'; }
  const base = `FROM workspace_invitations WHERE workspace_id = $1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now()${search}`;
  const dto = (r) => ({ id: r.id, number: r.seq_no, email: r.email, role: r.role, expiresAt: r.expires_at, createdAt: r.created_at });
  if (!f.page) return { items: (await query(`SELECT id, seq_no, email, role, expires_at, created_at ${base} ORDER BY created_at DESC`, params)).rows.map(dto) };
  const { rows, meta } = await pageRows(`SELECT id, seq_no, email, role, expires_at, created_at, COUNT(*) OVER() AS total ${base} ORDER BY created_at DESC, id`, params, f);
  return { items: rows.map(dto), meta };
}

export async function revokeInvitation(workspace, actorId, invitationId, ip) {
  const { rowCount } = await query(
    `UPDATE workspace_invitations SET revoked_at = now()
      WHERE id = $1 AND workspace_id = $2 AND accepted_at IS NULL AND revoked_at IS NULL`,
    [invitationId, workspace.id],
  );
  if (!rowCount) throw notFound('Invitation not found');
  await audit(null, { workspaceId: workspace.id, actorId, action: 'invitation.revoked', entityType: 'invitation', entityId: invitationId, ip });
}

/** Public, token-gated summary so a new person can register with the invited address. */
export async function previewInvitation(token) {
  const { rows } = await query(
    `SELECT i.email, i.role, w.name AS workspace_name, u.full_name AS inviter,
            EXISTS (SELECT 1 FROM users x WHERE x.email = lower(i.email)) AS has_account
       FROM workspace_invitations i
       JOIN workspaces w ON w.id = i.workspace_id AND w.status = 'active'
       JOIN users u ON u.id = i.invited_by
      WHERE i.token_hash = $1 AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > now()`,
    [sha256(token)],
  );
  if (!rows[0]) throw badRequest('This invitation is invalid or has expired');
  const r = rows[0];
  return { email: r.email, role: r.role, workspaceName: r.workspace_name, inviter: r.inviter, hasAccount: r.has_account };
}

export async function acceptInvitation(user, token, ip) {
  return withTx(async (db) => {
    const inv = (await db.query(
      `SELECT i.*, w.status AS ws_status FROM workspace_invitations i JOIN workspaces w ON w.id = i.workspace_id
        WHERE i.token_hash = $1 FOR UPDATE OF i`,
      [sha256(token)],
    )).rows[0];
    if (!inv || inv.accepted_at || inv.revoked_at || inv.expires_at < new Date() || inv.ws_status !== 'active') {
      throw badRequest('This invitation is invalid or has expired');
    }
    if (inv.email.toLowerCase() !== user.email.toLowerCase()) throw forbidden('This invitation was sent to a different email address');
    await db.query('SELECT 1 FROM workspaces WHERE id = $1 FOR UPDATE', [inv.workspace_id]);
    const already = (await db.query(`SELECT 1 FROM workspace_members WHERE workspace_id = $1 AND user_id = $2 AND status = 'active'`, [inv.workspace_id, user.id])).rowCount;
    if (!already) assertWithinLimit(await workspaceEntitlements(db, inv.workspace_id), 'maxMembers', await usage.activeMembers(db, inv.workspace_id));
    await db.query(
      `INSERT INTO workspace_members(workspace_id, user_id, role) VALUES ($1,$2,$3)
       ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = EXCLUDED.role, status = 'active'`,
      [inv.workspace_id, user.id, inv.role],
    );
    await db.query('UPDATE workspace_invitations SET accepted_at = now() WHERE id = $1', [inv.id]);
    // the invitation token was delivered only to this mailbox, so accepting it proves the address
    await db.query('UPDATE users SET email_verified_at = COALESCE(email_verified_at, now()) WHERE id = $1', [user.id]);
    await audit(db, { workspaceId: inv.workspace_id, actorId: user.id, action: 'invitation.accepted', entityType: 'invitation', entityId: inv.id, ip });
    return { workspaceId: inv.workspace_id, role: inv.role };
  });
}
