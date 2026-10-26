import { Router } from 'express';
import { z } from 'zod';
import { query, withTx } from '../../config/db.js';
import { validate } from '../../middleware/validate.js';
import { requireAuth } from '../../middleware/auth.js';
import { workspaceAccess } from '../../middleware/workspace.js';
import { asyncHandler, ok, created } from '../../utils/http.js';
import { notFound } from '../../utils/errors.js';
import { pageQuery, uuid } from '../../utils/schemas.js';
import { optionalPageQuery, pageRows } from '../../utils/pagination.js';
import { audit } from '../../services/audit.js';
import { enqueue, rescheduleWorkspace, ruleOffsets } from '../../services/reminders.js';
import { randomToken } from '../../utils/crypto.js';

const notifDto = (n) => ({
  id: n.id, number: n.display_no ?? n.seq_no, workspaceId: n.workspace_id, renewalId: n.renewal_id, kind: n.kind, channel: n.channel, title: n.title,
  body: n.body, link: n.link, status: n.status, scheduledFor: n.scheduled_for, sentAt: n.sent_at,
  readAt: n.read_at, createdAt: n.created_at, lastError: n.last_error ?? undefined, attempts: n.attempts,
});

// ------------------------------------------------ /notifications (per user)
export const notificationRouter = Router();
notificationRouter.use(requireAuth);

// In-app inbox: due, still-relevant rows across every workspace the user actively belongs to.
const INBOX = `FROM notifications n
  JOIN workspace_members m ON m.workspace_id = n.workspace_id AND m.user_id = n.user_id AND m.status = 'active'
 WHERE n.user_id = $1 AND n.channel = 'in_app' AND n.status IN ('pending','processing','sent') AND n.scheduled_for <= now()`;

notificationRouter.get('/', validate({ query: z.object({ ...pageQuery, unread: z.enum(['true', 'false']).optional() }) }),
  asyncHandler(async (req, res) => {
    // the number is the position in the user's whole inbox (oldest = 1), assigned before the unread filter so it never changes
    const unread = req.query.unread === 'true' ? 'WHERE x.read_at IS NULL' : '';
    const { rows, meta } = await pageRows(
      `SELECT x.*, COUNT(*) OVER() AS total FROM (SELECT n.*, row_number() OVER (ORDER BY n.scheduled_for, n.id) AS display_no ${INBOX}) x ${unread} ORDER BY x.display_no DESC`,
      [req.user.id], req.query,
    );
    const unreadCount = Number((await query(`SELECT COUNT(*) AS c ${INBOX} AND n.read_at IS NULL`, [req.user.id])).rows[0].c);
    ok(res, { items: rows.map(notifDto), unreadCount }, meta);
  }));

notificationRouter.post('/read-all', asyncHandler(async (req, res) => {
  await query(`UPDATE notifications SET read_at = now() WHERE user_id = $1 AND channel = 'in_app' AND read_at IS NULL`, [req.user.id]);
  ok(res, { done: true });
}));

notificationRouter.post('/:id/read', validate({ params: z.object({ id: uuid }) }), asyncHandler(async (req, res) => {
  const { rowCount } = await query(
    `UPDATE notifications SET read_at = COALESCE(read_at, now()) WHERE id = $1 AND user_id = $2 AND channel = 'in_app'`,
    [req.params.id, req.user.id],
  );
  if (!rowCount) throw notFound('Notification not found');
  ok(res, { read: true });
}));

// ------------------------------------------------------------- /devices
export const deviceRouter = Router();
deviceRouter.use(requireAuth);

const deviceDto = (d) => ({ id: d.id, number: d.display_no ?? d.seq_no, platform: d.platform, isActive: d.is_active, lastSeenAt: d.last_seen_at, createdAt: d.created_at });

// Without ?page the full (small) list is returned for callers that need every device; with it, one page.
deviceRouter.get('/', validate({ query: z.object({ page: optionalPageQuery.page, pageSize: pageQuery.pageSize }) }), asyncHandler(async (req, res) => {
  if (!req.query.page) {
    const { rows } = await query('SELECT d.*, row_number() OVER (ORDER BY d.created_at, d.id) AS display_no FROM devices d WHERE d.user_id = $1 AND d.is_active ORDER BY d.created_at DESC', [req.user.id]);
    return ok(res, rows.map(deviceDto));
  }
  const { rows, meta } = await pageRows('SELECT x.*, COUNT(*) OVER() AS total FROM (SELECT d.*, row_number() OVER (ORDER BY d.created_at, d.id) AS display_no FROM devices d WHERE d.user_id = $1 AND d.is_active) x ORDER BY x.created_at DESC, x.id', [req.user.id], req.query);
  ok(res, rows.map(deviceDto), meta);
}));

// A token belongs to exactly one user: re-registering on a shared handset reassigns it.
deviceRouter.post('/', validate({ body: z.object({ platform: z.enum(['android', 'ios', 'web']), token: z.string().min(20).max(4096) }) }),
  asyncHandler(async (req, res) => {
    const { rows } = await query(
      `INSERT INTO devices(user_id, platform, token) VALUES ($1,$2,$3)
       ON CONFLICT (token) DO UPDATE SET user_id = EXCLUDED.user_id, platform = EXCLUDED.platform, is_active = true, last_seen_at = now()
       RETURNING *`,
      [req.user.id, req.body.platform, req.body.token],
    );
    created(res, deviceDto(rows[0]));
  }));

deviceRouter.put('/:id', validate({ params: z.object({ id: uuid }), body: z.object({ token: z.string().min(20).max(4096) }) }),
  asyncHandler(async (req, res) => {
    const { rows } = await query(
      `UPDATE devices SET token = $3, is_active = true, last_seen_at = now() WHERE id = $1 AND user_id = $2 RETURNING *`,
      [req.params.id, req.user.id, req.body.token],
    );
    if (!rows[0]) throw notFound('Device not found');
    ok(res, deviceDto(rows[0]));
  }));

deviceRouter.delete('/:id', validate({ params: z.object({ id: uuid }) }), asyncHandler(async (req, res) => {
  const { rowCount } = await query('UPDATE devices SET is_active = false WHERE id = $1 AND user_id = $2', [req.params.id, req.user.id]);
  if (!rowCount) throw notFound('Device not found');
  ok(res, { removed: true });
}));

// --------------------------------------- /workspaces/:id (rules, prefs, test)
export const reminderRouter = Router({ mergeParams: true });
reminderRouter.use(requireAuth);

async function rulesDto(ws) {
  const own = (await query('SELECT 1 FROM reminder_rules WHERE workspace_id = $1 LIMIT 1', [ws.id])).rowCount > 0;
  const days = await query('SELECT days_before FROM reminder_rules WHERE workspace_id = $1 AND is_active ORDER BY days_before DESC', [ws.id]);
  const channels = (await query('SELECT notification_channels FROM workspaces WHERE id = $1', [ws.id])).rows[0].notification_channels;
  return { days: own ? days.rows.map((r) => r.days_before) : await ruleOffsets({ query }, ws.id), customised: own, channels };
}

reminderRouter.get('/reminder-rules', workspaceAccess('renewal.read'), asyncHandler(async (req, res) => ok(res, await rulesDto(req.workspace))));

reminderRouter.put('/reminder-rules', workspaceAccess('reminders.manage'),
  validate({ body: z.object({
    days: z.array(z.number().int().min(0).max(365)).min(1).max(12),
    channels: z.object({ email: z.boolean(), push: z.boolean() }).optional(),
  }) }),
  asyncHandler(async (req, res) => {
    const days = [...new Set(req.body.days)];
    await withTx(async (db) => {
      await db.query('DELETE FROM reminder_rules WHERE workspace_id = $1', [req.workspace.id]);
      for (const d of days) await db.query('INSERT INTO reminder_rules(workspace_id, days_before) VALUES ($1,$2)', [req.workspace.id, d]);
      if (req.body.channels) await db.query('UPDATE workspaces SET notification_channels = $2 WHERE id = $1', [req.workspace.id, req.body.channels]);
      await rescheduleWorkspace(db, req.workspace.id);
      await audit(db, { workspaceId: req.workspace.id, actorId: req.user.id, action: 'reminder_rules.updated', metadata: { days, channels: req.body.channels }, ip: req.ip });
    });
    ok(res, await rulesDto(req.workspace));
  }));

reminderRouter.get('/notification-preferences', workspaceAccess('renewal.read'), asyncHandler(async (req, res) => {
  const p = (await query('SELECT email_enabled, push_enabled FROM notification_preferences WHERE user_id = $1 AND workspace_id = $2', [req.user.id, req.workspace.id])).rows[0];
  const channels = (await query('SELECT notification_channels FROM workspaces WHERE id = $1', [req.workspace.id])).rows[0].notification_channels;
  ok(res, { emailEnabled: p?.email_enabled ?? true, pushEnabled: p?.push_enabled ?? true, workspaceAllows: channels });
}));

reminderRouter.put('/notification-preferences', workspaceAccess('renewal.read'),
  validate({ body: z.object({ emailEnabled: z.boolean(), pushEnabled: z.boolean() }) }),
  asyncHandler(async (req, res) => {
    await query(
      `INSERT INTO notification_preferences(user_id, workspace_id, email_enabled, push_enabled) VALUES ($1,$2,$3,$4)
       ON CONFLICT (user_id, workspace_id) DO UPDATE SET email_enabled = EXCLUDED.email_enabled, push_enabled = EXCLUDED.push_enabled, updated_at = now()`,
      [req.user.id, req.workspace.id, req.body.emailEnabled, req.body.pushEnabled],
    );
    ok(res, { emailEnabled: req.body.emailEnabled, pushEnabled: req.body.pushEnabled });
  }));

// Queues a test message to the caller on all channels; the worker delivers it like any other.
reminderRouter.post('/notifications/test', workspaceAccess('renewal.read'), asyncHandler(async (req, res) => {
  const batch = randomToken(8);
  for (const channel of ['in_app', 'email', 'push']) {
    await enqueue({ query }, {
      workspaceId: req.workspace.id, userId: req.user.id, kind: 'test', channel, title: 'Test notification',
      body: `This is a test from ${req.workspace.name}.`, link: '/notifications', dedupeKey: `test:${batch}:${channel}`,
    });
  }
  created(res, { queued: true });
}));

// Delivery log for workspace admins (email/push outcomes incl. failures)
reminderRouter.get('/notifications/deliveries', workspaceAccess('reminders.manage'),
  validate({ query: z.object({ ...pageQuery, status: z.enum(['pending', 'processing', 'sent', 'failed', 'cancelled', 'skipped']).optional() }) }),
  asyncHandler(async (req, res) => {
    const params = [req.workspace.id];
    let st = '';
    if (req.query.status) { params.push(req.query.status); st = ' AND status = $2'; }
    const { rows, meta } = await pageRows(
      `SELECT x.*, COUNT(*) OVER() AS total
         FROM (SELECT n.*, row_number() OVER (ORDER BY n.created_at, n.id) AS display_no FROM notifications n WHERE n.workspace_id = $1 AND n.channel <> 'in_app') x
        WHERE true${st} ORDER BY x.display_no DESC`,
      params, req.query,
    );
    ok(res, rows.map(notifDto), meta);
  }));

