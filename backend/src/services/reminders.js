import { addDays, todayIn } from '../utils/dates.js';

const CHANNELS = ['email', 'push', 'in_app'];
export const DEFAULT_REMINDER_TIME = '09:00'; // workspaces.reminder_time defaults to this, in the workspace's own timezone

/** Workspace rules if it has any, otherwise system defaults. Returns sorted unique day offsets. */
export async function ruleOffsets(db, workspaceId) {
  const own = await db.query(
    'SELECT days_before FROM reminder_rules WHERE workspace_id = $1 AND is_active ORDER BY days_before DESC',
    [workspaceId],
  );
  const hasOwn = (await db.query('SELECT 1 FROM reminder_rules WHERE workspace_id = $1 LIMIT 1', [workspaceId])).rowCount > 0;
  if (hasOwn) return own.rows.map((r) => r.days_before);
  const sys = await db.query('SELECT days_before FROM reminder_rules WHERE workspace_id IS NULL AND is_active ORDER BY days_before DESC');
  return sys.rows.map((r) => r.days_before);
}

/** Active workspace members responsible for a renewal; falls back to the workspace owner. */
export async function recipientsFor(db, renewal) {
  const ids = [renewal.assigned_user_id, renewal.owner_user_id].filter(Boolean);
  let rows = [];
  if (ids.length) {
    rows = (await db.query(
      `SELECT user_id FROM workspace_members WHERE workspace_id = $1 AND status = 'active' AND user_id = ANY($2::uuid[])`,
      [renewal.workspace_id, ids],
    )).rows;
  }
  if (!rows.length) {
    rows = (await db.query(
      `SELECT user_id FROM workspace_members WHERE workspace_id = $1 AND status = 'active' AND role = 'owner'`,
      [renewal.workspace_id],
    )).rows;
  }
  return [...new Set(rows.map((r) => r.user_id))];
}

/**
 * Idempotently creates reminder notification rows for a period. Rows exist for every channel;
 * the worker resolves user/workspace preferences at send time. Past reminder dates are skipped.
 */
export async function scheduleForPeriod(db, periodId, now = new Date()) {
  const { rows } = await db.query(
    `SELECT p.id AS period_id, p.period_end, r.*, w.timezone, w.reminder_time
       FROM renewal_periods p
       JOIN renewals r ON r.id = p.renewal_id AND r.workspace_id = p.workspace_id
       JOIN workspaces w ON w.id = p.workspace_id
      WHERE p.id = $1 AND p.status = 'current' AND r.status = 'active'`,
    [periodId],
  );
  const r = rows[0];
  if (!r) return 0;
  const today = todayIn(r.timezone, now);
  const offsets = await ruleOffsets(db, r.workspace_id);
  const users = await recipientsFor(db, r);
  let created = 0;
  for (const days of offsets) {
    const date = addDays(r.period_end, -days);
    if (date < today) continue;
    const title = days === 0 ? `${r.name} expires today` : `${r.name} expires in ${days} day${days === 1 ? '' : 's'}`;
    const body = days === 0
      ? `${r.name}${r.vendor ? ` (${r.vendor})` : ''} expires today (${r.period_end}).`
      : `${r.name}${r.vendor ? ` (${r.vendor})` : ''} expires on ${r.period_end}.`;
    for (const userId of users) {
      for (const channel of CHANNELS) {
        const key = `rem:${periodId}:${days}:${date}:${userId}:${channel}`;
        const res = await db.query(
          `INSERT INTO notifications(workspace_id, user_id, renewal_id, renewal_period_id, kind, channel, title, body, link, dedupe_key, scheduled_for, next_attempt_at)
           SELECT $1,$2,$3,$4,'reminder',$5,$6,$7,$8,$9, s.at, s.at
             FROM (SELECT GREATEST((($10::date + $11::time) AT TIME ZONE $12), $13::timestamptz) AS at) s
           ON CONFLICT (dedupe_key) DO UPDATE
             SET status = 'pending', attempts = 0, last_error = NULL, locked_at = NULL,
                 scheduled_for = EXCLUDED.scheduled_for, next_attempt_at = EXCLUDED.next_attempt_at
           WHERE notifications.status = 'cancelled'`,
          [r.workspace_id, userId, r.id, periodId, channel, title, body, `/renewals/${r.id}`, key, date, r.reminder_time, r.timezone, now.toISOString()],
        );
        created += res.rowCount;
      }
    }
  }
  return created;
}

/** Cancels not-yet-sent reminders for a period (e.g. completed, cancelled, expiry changed). */
export async function cancelPending(db, { periodId, renewalId }) {
  await db.query(
    `UPDATE notifications SET status = 'cancelled'
      WHERE status IN ('pending') AND kind = 'reminder'
        AND ($1::uuid IS NULL OR renewal_period_id = $1) AND ($2::uuid IS NULL OR renewal_id = $2)`,
    [periodId ?? null, renewalId ?? null],
  );
}

/**
 * Reminders already delivered for a renewal that has been completed or cancelled are marked read, so they
 * stop counting as unread and are never shown as a browser alert.
 */
export async function dismissReminders(db, { periodId, renewalId }) {
  await db.query(
    `UPDATE notifications SET read_at = COALESCE(read_at, now())
      WHERE kind = 'reminder' AND channel = 'in_app'
        AND ($1::uuid IS NULL OR renewal_period_id = $1) AND ($2::uuid IS NULL OR renewal_id = $2)`,
    [periodId ?? null, renewalId ?? null],
  );
}

/** Re-plans every current period in a workspace (after reminder rules change). */
export async function rescheduleWorkspace(db, workspaceId) {
  await db.query(
    `UPDATE notifications SET status = 'cancelled' WHERE workspace_id = $1 AND kind = 'reminder' AND status = 'pending'`,
    [workspaceId],
  );
  const { rows } = await db.query(
    `SELECT p.id FROM renewal_periods p JOIN renewals r ON r.id = p.renewal_id
      WHERE p.workspace_id = $1 AND p.status = 'current' AND r.status = 'active'`,
    [workspaceId],
  );
  for (const p of rows) await scheduleForPeriod(db, p.id);
}

/** Enqueues a one-off notification (completion confirmations, tests). Idempotent per key. */
export async function enqueue(db, n) {
  const res = await db.query(
    `INSERT INTO notifications(workspace_id, user_id, renewal_id, renewal_period_id, kind, channel, title, body, link, dedupe_key)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (dedupe_key) DO NOTHING`,
    [n.workspaceId, n.userId, n.renewalId ?? null, n.periodId ?? null, n.kind, n.channel, n.title, n.body, n.link ?? null, n.dedupeKey],
  );
  return res.rowCount;
}
