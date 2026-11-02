import { Router } from 'express';
import { z } from 'zod';
import { query, withTx } from '../../config/db.js';
import { validate } from '../../middleware/validate.js';
import { requireOperator } from '../../middleware/operator-auth.js';
import { operatorAuthRouter } from './operator-auth.js';
import { asyncHandler, ok, created } from '../../utils/http.js';
import { notFound } from '../../utils/errors.js';
import { pageQuery, uuid } from '../../utils/schemas.js';
import { likePattern, orderBy, pageRows } from '../../utils/pagination.js';
import { audit } from '../../services/audit.js';
import { legalDto } from '../public/routes.js';
import { billingAdminRouter } from '../billing/admin.js';
import { razorpayConfigRouter } from '../billing/razorpay-config.js';

/**
 * Platform operator area. By design nothing here returns renewal, payment or receipt details:
 * only account-level metadata and aggregate counts. Operators are a separate identity from customer users,
 * so the tenant endpoints stay closed to them. There is deliberately no "support access" backdoor.
 */
export const platformRouter = Router();
platformRouter.use('/auth', operatorAuthRouter); // operator sign-in, own cookie and sessions
platformRouter.use(requireOperator());
platformRouter.use('/billing', billingAdminRouter);
platformRouter.use('/config/razorpay', razorpayConfigRouter);

const like = likePattern;
/** Rows per status for the tab badges: { active, suspended, ..., all }. `where` is the search-only clause. */
async function statusCounts(table, where, params, alias = '') {
  const col = `${alias}status`;
  const { rows } = await query(`SELECT ${col} AS status, count(*) AS n FROM ${table} ${alias ? 'w' : ''} ${where} GROUP BY ${col}`, params);
  const out = Object.fromEntries(rows.map((r) => [r.status, Number(r.n)]));
  return { ...out, all: rows.reduce((t, r) => t + Number(r.n), 0) };
}
const sortParams = (keys) => ({ sort: z.enum(keys).optional(), order: z.enum(['asc', 'desc']).optional() });
const USER_SORTS = { id: 'seq_no', email: 'lower(email)', name: 'lower(full_name)', status: 'status', lastLogin: 'last_login_at', created: 'created_at' };
const WORKSPACE_SORTS = { id: 'w.display_no', name: 'lower(w.name)', status: 'w.status', members: 'members', renewals: 'renewals', created: 'w.created_at' };
const NOTIFICATION_SORTS = { id: 'display_no', channel: 'channel', status: 'status', attempts: 'attempts', scheduled: 'scheduled_for', created: 'created_at' };
const AUDIT_SORTS = { id: 'a.id', action: 'a.action', created: 'a.created_at' };

platformRouter.get('/stats', asyncHandler(async (_req, res) => {
  const [u, w, r, n, h] = await Promise.all([
    query(`SELECT count(*) AS total, count(*) FILTER (WHERE status = 'active') AS active, count(*) FILTER (WHERE created_at > now() - interval '7 days') AS new7 FROM users`),
    query(`SELECT count(*) FILTER (WHERE type = 'company') AS companies, count(*) FILTER (WHERE type = 'personal') AS personal,
                  count(*) FILTER (WHERE status = 'suspended') AS suspended FROM workspaces WHERE status <> 'archived'`),
    query(`SELECT count(*) AS total, count(*) FILTER (WHERE status = 'active') AS active FROM renewals`),
    query(`SELECT channel, status, count(*) AS count FROM notifications WHERE channel <> 'in_app' AND created_at > now() - interval '7 days' GROUP BY 1, 2`),
    query(`SELECT now() AS db_time, (SELECT count(*) FROM notifications WHERE status = 'pending' AND next_attempt_at < now() - interval '15 minutes') AS stuck,
                  (SELECT count(*) FROM notifications WHERE status = 'processing' AND locked_at < now() - interval '5 minutes') AS stale`),
  ]);
  ok(res, {
    users: u.rows[0], workspaces: w.rows[0], renewals: r.rows[0],
    notifications7d: n.rows.map((x) => ({ channel: x.channel, status: x.status, count: Number(x.count) })),
    health: { database: 'ok', dbTime: h.rows[0].db_time, overdueQueue: Number(h.rows[0].stuck), staleLocks: Number(h.rows[0].stale) },
  });
}));

platformRouter.get('/users', validate({ query: z.object({ ...pageQuery, ...sortParams(Object.keys(USER_SORTS)), q: z.string().trim().max(100).optional(), status: z.enum(['active', 'suspended', 'deactivated']).optional() }) }),
  asyncHandler(async (req, res) => {
    const params = [];
    let where = '';
    if (req.query.q) { params.push(like(req.query.q)); where = 'WHERE (email ILIKE $1 OR full_name ILIKE $1 OR phone ILIKE $1)'; }
    // tab counts follow the search but not the selected tab, so every tab shows how many it holds
    const counts = await statusCounts('users', where, params);
    if (req.query.status) { params.push(req.query.status); where += `${where ? ' AND' : 'WHERE'} status = $${params.length}`; }
    const { rows, meta } = await pageRows(
      `SELECT id, seq_no, email, full_name, phone, status, email_verified_at, last_login_at, created_at, COUNT(*) OVER() AS total
         FROM users ${where} ${orderBy(USER_SORTS, req.query, { key: 'created', order: 'desc' }, 'id')}`,
      params, req.query,
    );
    ok(res, rows.map((u) => ({ id: u.id, number: u.seq_no, email: u.email, fullName: u.full_name, phone: u.phone, status: u.status, emailVerified: !!u.email_verified_at, lastLoginAt: u.last_login_at, createdAt: u.created_at })),
      { ...meta, counts });
  }));

platformRouter.patch('/users/:id/status',
  validate({ params: z.object({ id: uuid }), body: z.object({ status: z.enum(['active', 'suspended']) }) }),
  asyncHandler(async (req, res) => {
    await withTx(async (db) => {
      const { rows } = await db.query(`UPDATE users SET status = $2 WHERE id = $1 AND status <> 'deactivated' RETURNING id`, [req.params.id, req.body.status]);
      if (!rows[0]) throw notFound('User not found');
      if (req.body.status === 'suspended') await db.query('UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [req.params.id]);
      await audit(db, { actorOperatorId: req.operator.id, action: `platform.user_${req.body.status}`, entityType: 'user', entityId: req.params.id, ip: req.ip });
    });
    ok(res, { updated: true });
  }));

platformRouter.get('/workspaces',
  validate({ query: z.object({ ...pageQuery, ...sortParams(Object.keys(WORKSPACE_SORTS)), q: z.string().trim().max(100).optional(), type: z.enum(['company', 'personal']).default('company'), status: z.enum(['active', 'suspended', 'archived']).optional() }) }),
  asyncHandler(async (req, res) => {
    const params = [req.query.type];
    let where = 'WHERE w.type = $1';
    if (req.query.q) { params.push(like(req.query.q)); where += ` AND w.name ILIKE $${params.length}`; }
    const counts = await statusCounts('workspaces', where, params, 'w.');
    if (req.query.status) { params.push(req.query.status); where += ` AND w.status = $${params.length}`; }
    const { rows, meta } = await pageRows(
      `SELECT w.id, w.display_no, w.name, w.type, w.status, w.timezone, w.default_currency, w.created_at, u.email AS owner_email,
              (SELECT count(*) FROM workspace_members m WHERE m.workspace_id = w.id AND m.status = 'active') AS members,
              (SELECT count(*) FROM renewals r WHERE r.workspace_id = w.id) AS renewals, COUNT(*) OVER() AS total
         FROM (SELECT w0.*, row_number() OVER (PARTITION BY w0.type ORDER BY w0.seq_no) AS display_no FROM workspaces w0) w JOIN users u ON u.id = w.created_by ${where}
        ${orderBy(WORKSPACE_SORTS, req.query, { key: 'created', order: 'desc' }, 'w.id')}`,
      params, req.query,
    );
    ok(res, rows.map((w) => ({ id: w.id, number: w.display_no, name: w.name, type: w.type, status: w.status, timezone: w.timezone, currency: w.default_currency, ownerEmail: w.owner_email, members: Number(w.members), renewals: Number(w.renewals), createdAt: w.created_at })),
      { ...meta, counts });
  }));

platformRouter.patch('/workspaces/:id/status',
  validate({ params: z.object({ id: uuid }), body: z.object({ status: z.enum(['active', 'suspended']), reason: z.string().trim().max(500).optional() }) }),
  asyncHandler(async (req, res) => {
    await withTx(async (db) => {
      const { rows } = await db.query(`UPDATE workspaces SET status = $2 WHERE id = $1 AND status <> 'archived' RETURNING id`, [req.params.id, req.body.status]);
      if (!rows[0]) throw notFound('Workspace not found');
      if (req.body.status === 'suspended') {
        await db.query(`UPDATE notifications SET status = 'cancelled' WHERE workspace_id = $1 AND status = 'pending' AND kind = 'reminder'`, [req.params.id]);
      }
      await audit(db, { workspaceId: req.params.id, actorOperatorId: req.operator.id, action: req.body.status === 'suspended' ? 'workspace.suspended' : 'workspace.reactivated', entityType: 'workspace', entityId: req.params.id, metadata: { reason: req.body.reason ?? null }, ip: req.ip });
    });
    ok(res, { updated: true });
  }));

platformRouter.get('/notifications',
  validate({ query: z.object({ ...pageQuery, ...sortParams(Object.keys(NOTIFICATION_SORTS)), status: z.enum(['pending', 'processing', 'sent', 'failed', 'cancelled', 'skipped']).optional(), channel: z.enum(['email', 'push']).optional() }) }),
  asyncHandler(async (req, res) => {
    const params = [];
    const where = [`channel <> 'in_app'`];
    if (req.query.status) { params.push(req.query.status); where.push(`status = $${params.length}`); }
    if (req.query.channel) { params.push(req.query.channel); where.push(`channel = $${params.length}`); }
    // delivery diagnostics only: no titles, bodies or renewal identifiers
    const { rows, meta } = await pageRows(
      `SELECT id, display_no, workspace_id, channel, kind, status, attempts, last_error, scheduled_for, sent_at, created_at, COUNT(*) OVER() AS total
         FROM (SELECT n.*, row_number() OVER (ORDER BY n.created_at, n.id) AS display_no FROM notifications n WHERE n.channel <> 'in_app') x WHERE ${where.join(' AND ')} ${orderBy(NOTIFICATION_SORTS, req.query, { key: 'id', order: 'desc' }, 'id')}`,
      params, req.query,
    );
    ok(res, rows.map((n) => ({ id: n.id, number: n.display_no, workspaceId: n.workspace_id, channel: n.channel, kind: n.kind, status: n.status, attempts: n.attempts, lastError: n.last_error, scheduledFor: n.scheduled_for, sentAt: n.sent_at })),
      meta);
  }));

platformRouter.get('/audit', validate({ query: z.object({ ...pageQuery, ...sortParams(Object.keys(AUDIT_SORTS)), action: z.string().max(100).optional() }) }),
  asyncHandler(async (req, res) => {
    const params = [];
    let where = 'WHERE true';
    if (req.query.action) { params.push(`${req.query.action}%`); where += ` AND a.action LIKE $1`; }
    const { rows, meta } = await pageRows(
      `SELECT a.id, a.display_no, a.action, a.workspace_id, a.entity_type, a.entity_id, a.created_at, COALESCE(o.email, u.email) AS actor, (o.id IS NOT NULL) AS by_operator, COUNT(*) OVER() AS total
         FROM (SELECT l.*, row_number() OVER (ORDER BY l.id) AS display_no FROM audit_logs l WHERE (l.action LIKE 'platform.%' OR l.action LIKE 'workspace.%' OR l.action LIKE 'user.%' OR l.action LIKE 'auth.%')) a LEFT JOIN users u ON u.id = a.actor_user_id LEFT JOIN operators o ON o.id = a.actor_operator_id ${where}
        ${orderBy(AUDIT_SORTS, req.query, { key: 'id', order: 'desc' })}`,
      params, req.query,
    );
    ok(res, rows.map((r) => ({ id: r.id, number: r.display_no, action: r.action, workspaceId: r.workspace_id, entityType: r.entity_type, entityId: r.entity_id, actor: r.actor, byOperator: r.by_operator, createdAt: r.created_at })),
      meta);
  }));

// ---- legal pages (Privacy Policy, Terms): content shown on the public site
platformRouter.get('/legal', asyncHandler(async (_req, res) => {
  const { rows } = await query(`SELECT l.slug, l.title, l.body, l.updated_at, o.email AS updated_by FROM legal_pages l LEFT JOIN operators o ON o.id = l.updated_by ORDER BY l.slug`);
  ok(res, rows.map((r) => ({ ...legalDto(r), updatedBy: r.updated_by })));
}));

platformRouter.put('/legal/:slug',
  validate({ params: z.object({ slug: z.enum(['privacy', 'terms']) }), body: z.object({ title: z.string().trim().min(1).max(200), body: z.string().max(50000) }) }),
  asyncHandler(async (req, res) => {
    const { rows } = await query(
      `UPDATE legal_pages SET title = $2, body = $3, updated_by = $4, updated_at = now() WHERE slug = $1 RETURNING slug, title, body, updated_at`,
      [req.params.slug, req.body.title, req.body.body, req.operator.id],
    );
    if (!rows[0]) throw notFound('Page not found');
    await audit(null, { actorOperatorId: req.operator.id, action: 'platform.legal_updated', entityType: 'legal_page', entityId: req.params.slug, ip: req.ip });
    ok(res, legalDto(rows[0]));
  }));

// ---- system configuration: default categories and default reminder offsets
platformRouter.get('/config', asyncHandler(async (_req, res) => {
  const [c, d] = await Promise.all([
    query('SELECT id, row_number() OVER (ORDER BY seq_no) AS display_no, name, color, is_active FROM categories WHERE workspace_id IS NULL ORDER BY seq_no'),
    query('SELECT days_before FROM reminder_rules WHERE workspace_id IS NULL AND is_active ORDER BY days_before DESC'),
  ]);
  ok(res, { categories: c.rows.map((x) => ({ id: x.id, number: x.display_no, name: x.name, color: x.color, isActive: x.is_active })), reminderDays: d.rows.map((x) => x.days_before) });
}));

platformRouter.post('/config/categories', validate({ body: z.object({ name: z.string().trim().min(1).max(100) }) }),
  asyncHandler(async (req, res) => {
    const { rows } = await query('INSERT INTO categories(name) VALUES ($1) RETURNING id, name', [req.body.name]);
    await audit(null, { actorOperatorId: req.operator.id, action: 'platform.category_created', entityType: 'category', entityId: rows[0].id, ip: req.ip });
    created(res, rows[0]);
  }));

platformRouter.patch('/config/categories/:id', validate({ params: z.object({ id: uuid }), body: z.object({ isActive: z.boolean() }) }),
  asyncHandler(async (req, res) => {
    const { rowCount } = await query('UPDATE categories SET is_active = $2 WHERE id = $1 AND workspace_id IS NULL', [req.params.id, req.body.isActive]);
    if (!rowCount) throw notFound('Category not found');
    await audit(null, { actorOperatorId: req.operator.id, action: 'platform.category_updated', entityType: 'category', entityId: req.params.id, ip: req.ip });
    ok(res, { updated: true });
  }));

platformRouter.put('/config/reminder-days', validate({ body: z.object({ days: z.array(z.number().int().min(0).max(365)).min(1).max(12) }) }),
  asyncHandler(async (req, res) => {
    const days = [...new Set(req.body.days)];
    await withTx(async (db) => {
      await db.query('DELETE FROM reminder_rules WHERE workspace_id IS NULL');
      for (const d of days) await db.query('INSERT INTO reminder_rules(days_before) VALUES ($1)', [d]);
      await audit(db, { actorOperatorId: req.operator.id, action: 'platform.reminder_defaults_updated', metadata: { days }, ip: req.ip });
    });
    ok(res, { days });
  }));

