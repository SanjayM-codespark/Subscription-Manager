import { pool } from '../config/db.js';
import { logger } from '../utils/logger.js';
import { sendMail as defaultMail } from './mailer.js';
import { ProviderError } from './provider-error.js';
import { workspaceEntitlements } from './entitlements.js';
import { appLink, textToHtml } from './client-email-templates.js';
import { clientEmailAllowed, clientSettings, planAllClientReminders } from './client-schedule.js';

// Delivers rows of client_notification_logs (reminder emails to clients and to our team).
// Same lifecycle as services/dispatcher.js: claim with SKIP LOCKED, back off and retry, record every outcome on the row.

export const MAX_ATTEMPTS = 5;
const BASE_BACKOFF_SECONDS = 60;
const STALE_LOCK_MINUTES = 5;
const PROVIDER_TIMEOUT_MS = 15000;

const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new ProviderError('Provider timed out')), ms))]);

export async function recoverStaleClient(db = pool) {
  const r = await db.query(
    `UPDATE client_notification_logs SET status = 'pending', locked_at = NULL
      WHERE status = 'processing' AND locked_at < now() - make_interval(mins => $1)`, [STALE_LOCK_MINUTES]);
  return r.rowCount;
}

export async function claimClientBatch(limit = 25, db = pool) {
  const { rows } = await db.query(
    `UPDATE client_notification_logs SET status = 'processing', locked_at = now(), attempts = attempts + 1
      WHERE id IN (SELECT id FROM client_notification_logs WHERE status = 'pending' AND next_attempt_at <= now() AND scheduled_for <= now()
                    ORDER BY next_attempt_at LIMIT $1 FOR UPDATE SKIP LOCKED)
      RETURNING *`, [limit]);
  return rows;
}

const finish = (db, id, status, extra = {}) => db.query(
  `UPDATE client_notification_logs SET status = $2::text, locked_at = NULL, provider_response = $3, last_error = $4,
          sent_at = CASE WHEN $2::text = 'sent' THEN now() ELSE sent_at END WHERE id = $1`,
  [id, status, extra.response ?? null, extra.error ?? null]);

/** A queued email still goes out only if the client, service and workspace are still in a state that wants it. */
async function skipReason(db, n) {
  const { rows } = await db.query(
    `SELECT w.status AS ws_status, c.status AS client_status, s.status AS service_status, t.status AS term_status
       FROM client_notification_logs n
       JOIN workspaces w ON w.id = n.workspace_id
       JOIN clients c ON c.id = n.client_id
       LEFT JOIN client_services s ON s.id = n.service_id
       LEFT JOIN service_renewals t ON t.id = n.service_renewal_id
      WHERE n.id = $1`, [n.id]);
  const c = rows[0];
  if (!c) return 'missing context';
  if (c.ws_status !== 'active') return 'workspace not active';
  if (c.client_status !== 'active') return 'client is inactive';
  if (c.service_status === 'cancelled') return 'service cancelled';
  if (c.term_status && c.term_status !== 'current') return 'renewal no longer current';
  const ent = await workspaceEntitlements(db, n.workspace_id);
  if (!ent.writable) return 'subscription inactive';
  const settings = await clientSettings(db, n.workspace_id);
  if (n.audience === 'client' && !(await clientEmailAllowed(db, n.client_id, settings))) return 'client email notifications are off';
  if (n.audience === 'internal' && !settings.notifyInternal) return 'internal notifications are off';
  return null;
}

export async function processClientOne(n, providers = { sendMail: defaultMail }, db = pool) {
  try {
    const reason = await skipReason(db, n);
    if (reason) { await finish(db, n.id, 'skipped', { error: reason }); return 'skipped'; }
    // staff get a button into the app; clients never receive a link to it
    const cta = n.audience === 'internal' ? { label: 'Open client', url: appLink(`/app/business/clients/${n.client_id}`) } : null;
    const res = await withTimeout(providers.sendMail({ to: n.recipient_email, subject: n.subject, text: n.body_text, html: textToHtml(n.subject, n.body_text, cta) }), PROVIDER_TIMEOUT_MS);
    if (res.delivered === false) throw new ProviderError('SMTP is not configured', { permanent: true });
    await finish(db, n.id, 'sent', { response: res });
    return 'sent';
  } catch (e) {
    const permanent = e instanceof ProviderError ? e.permanent : false;
    const message = String(e.message ?? e).slice(0, 500);
    if (permanent || n.attempts >= MAX_ATTEMPTS) {
      await finish(db, n.id, 'failed', { error: message });
      logger.warn({ id: n.id, error: message }, 'client notification failed permanently');
      return 'failed';
    }
    await db.query(
      `UPDATE client_notification_logs SET status = 'pending', locked_at = NULL, last_error = $2, next_attempt_at = now() + make_interval(secs => $3) WHERE id = $1`,
      [n.id, message, BASE_BACKOFF_SECONDS * 2 ** (n.attempts - 1)]);
    return 'retry';
  }
}

export async function dispatchClientDue(providers, limit = 25, db = pool) {
  await recoverStaleClient(db);
  const batch = await claimClientBatch(limit, db);
  const out = { sent: 0, skipped: 0, failed: 0, retry: 0 };
  for (const n of batch) out[await processClientOne(n, providers, db)] += 1;
  return { claimed: batch.length, ...out };
}

export { planAllClientReminders };
