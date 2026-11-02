import { pool } from '../config/db.js';
import { logger } from '../utils/logger.js';
import { sendMail as defaultMail } from './mailer.js';
import { ProviderError } from './provider-error.js';
import { reminder as reminderTemplate, link } from './email-templates.js';
import { scheduleForPeriod } from './reminders.js';
import { planAllClientReminders } from './client-schedule.js';
import { workspaceEntitlements } from './entitlements.js';

export const MAX_ATTEMPTS = 5;
const BASE_BACKOFF_SECONDS = 60;
const STALE_LOCK_MINUTES = 5;
const PROVIDER_TIMEOUT_MS = 15000;

const withTimeout = (p, ms) => Promise.race([
  p,
  new Promise((_, rej) => setTimeout(() => rej(new ProviderError('Provider timed out')), ms)),
]);

/** Re-queues rows stranded in 'processing' by a crashed worker. */
export async function recoverStale(db = pool) {
  const r = await db.query(
    `UPDATE notifications SET status = 'pending', locked_at = NULL
      WHERE status = 'processing' AND locked_at < now() - make_interval(mins => $1)`,
    [STALE_LOCK_MINUTES],
  );
  return r.rowCount;
}

/** Atomically claims due rows; SKIP LOCKED lets several workers run safely side by side. */
export async function claimBatch(limit = 25, db = pool) {
  const { rows } = await db.query(
    `UPDATE notifications SET status = 'processing', locked_at = now(), attempts = attempts + 1
      WHERE id IN (SELECT id FROM notifications WHERE status = 'pending' AND next_attempt_at <= now() AND scheduled_for <= now()
                    ORDER BY next_attempt_at LIMIT $1 FOR UPDATE SKIP LOCKED)
      RETURNING *`,
    [limit],
  );
  return rows;
}

const finish = (db, id, status, extra = {}) => db.query(
  `UPDATE notifications SET status = $2::text, locked_at = NULL, provider_response = $3, last_error = $4,
          sent_at = CASE WHEN $2::text = 'sent' THEN now() ELSE sent_at END WHERE id = $1`,
  [id, status, extra.response ?? null, extra.error ?? null],
);

/** Decides whether a claimed notification should still go out; returns a skip reason or null. */
async function skipReason(db, n) {
  const { rows } = await db.query(
    `SELECT u.status AS user_status, u.email, u.email_verified_at, w.status AS ws_status, w.notification_channels,
            (SELECT status FROM workspace_members m WHERE m.workspace_id = n.workspace_id AND m.user_id = n.user_id) AS member_status,
            (SELECT email_enabled FROM notification_preferences p WHERE p.user_id = n.user_id AND p.workspace_id = n.workspace_id) AS pref_email,
            (SELECT push_enabled FROM notification_preferences p WHERE p.user_id = n.user_id AND p.workspace_id = n.workspace_id) AS pref_push,
            r.status AS renewal_status, per.status AS period_status
       FROM notifications n
       JOIN users u ON u.id = n.user_id
       JOIN workspaces w ON w.id = n.workspace_id
       LEFT JOIN renewals r ON r.id = n.renewal_id
       LEFT JOIN renewal_periods per ON per.id = n.renewal_period_id
      WHERE n.id = $1`,
    [n.id],
  );
  const c = rows[0];
  if (!c) return 'missing context';
  if (c.user_status !== 'active') return 'user inactive';
  if (c.member_status !== 'active') return 'user removed from workspace';
  if (c.ws_status !== 'active') return 'workspace not active';
  if (n.kind === 'reminder') {
    if (c.renewal_status !== 'active') return 'renewal no longer active';
    if (c.period_status !== 'current') return 'period no longer current';
  }
  if (n.kind === 'client_reminder') {
    const t = (await db.query(
      `SELECT t.status AS term, s.status AS service, cl.status AS client
         FROM service_renewals t JOIN client_services s ON s.id = t.service_id JOIN clients cl ON cl.id = t.client_id WHERE t.id = $1`,
      [n.service_renewal_id])).rows[0];
    if (!t || t.term !== 'current' || t.service === 'cancelled') return 'client renewal no longer current';
    if (t.client !== 'active') return 'client is inactive';
  }
  // an ended subscription stops reminders; browser alerts also need a plan that includes them
  const ent = await workspaceEntitlements(db, n.workspace_id);
  if (!ent.writable) return 'subscription inactive';
  if (n.channel === 'push' && !ent.features.pushAlerts) return 'plan does not include browser alerts';
  if (n.channel === 'email' && (c.notification_channels.email === false || c.pref_email === false)) return 'email disabled';
  if (n.channel === 'push' && (c.notification_channels.push === false || c.pref_push === false)) return 'push disabled';
  n._email = c.email;
  return null;
}

async function deliver(db, n, providers) {
  if (n.channel === 'in_app') return { provider: 'in_app' };
  if (n.channel === 'email') {
    const tpl = reminderTemplate(n.title, n.body, n.link ?? '/');
    const res = await withTimeout(providers.sendMail({ to: n._email, ...tpl }), PROVIDER_TIMEOUT_MS);
    if (res.delivered === false) throw new ProviderError('SMTP is not configured', { permanent: true });
    return res;
  }
  // Browser alerts need no outside service: the signed-in browser fetches this row from GET /notifications/alerts
  // and shows it itself. "Sent" means the alert is ready for the user's registered browsers to pick up.
  const { rowCount } = await db.query('SELECT 1 FROM devices WHERE user_id = $1 AND is_active', [n.user_id]);
  if (!rowCount) return { provider: 'browser', skipped: 'no browser registered for alerts' };
  return { provider: 'browser', browsers: rowCount };
}

/** Processes one claimed notification. Never throws: every outcome is recorded on the row. */
export async function processOne(n, providers = { sendMail: defaultMail }, db = pool) {
  try {
    const reason = await skipReason(db, n);
    if (reason) { await finish(db, n.id, 'skipped', { error: reason }); return 'skipped'; }
    const response = await deliver(db, n, providers);
    if (response.skipped) { await finish(db, n.id, 'skipped', { response, error: response.skipped }); return 'skipped'; }
    await finish(db, n.id, 'sent', { response });
    return 'sent';
  } catch (e) {
    const permanent = e instanceof ProviderError ? e.permanent : false;
    const message = String(e.message ?? e).slice(0, 500);
    if (permanent || n.attempts >= MAX_ATTEMPTS) {
      await finish(db, n.id, 'failed', { error: message });
      logger.warn({ id: n.id, channel: n.channel, error: message }, 'notification failed permanently');
      return 'failed';
    }
    const delay = BASE_BACKOFF_SECONDS * 2 ** (n.attempts - 1); // 1m, 2m, 4m, 8m
    await db.query(
      `UPDATE notifications SET status = 'pending', locked_at = NULL, last_error = $2,
              next_attempt_at = now() + make_interval(secs => $3) WHERE id = $1`,
      [n.id, message, delay],
    );
    return 'retry';
  }
}

export async function dispatchDue(providers, limit = 25, db = pool) {
  await recoverStale(db);
  const batch = await claimBatch(limit, db);
  const out = { sent: 0, skipped: 0, failed: 0, retry: 0 };
  for (const n of batch) out[await processOne(n, providers, db)] += 1;
  return { claimed: batch.length, ...out };
}

/** Idempotent safety net: plans reminders for every open period (new rules, missed runs). */
export async function planAllReminders(db = pool) {
  const { rows } = await db.query(
    `SELECT p.id FROM renewal_periods p JOIN renewals r ON r.id = p.renewal_id
       JOIN workspaces w ON w.id = p.workspace_id
      WHERE p.status = 'current' AND r.status = 'active' AND w.status = 'active' AND p.period_end >= current_date - 1`,
  );
  let created = 0;
  for (const p of rows) created += await scheduleForPeriod(db, p.id);
  created += await planAllClientReminders(db);
  return created;
}

export { link };
