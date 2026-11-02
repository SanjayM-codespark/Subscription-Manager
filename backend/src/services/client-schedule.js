import { randomUUID } from 'node:crypto';
import { addDays, diffDays, todayIn } from '../utils/dates.js';
import { conflict, notFound } from '../utils/errors.js';
import { clientReminder, internalReminder, longDate } from './client-email-templates.js';

// Reminder planning for client services. Mirrors services/reminders.js (idempotent rows, a dedupe key per recipient)
// but recipients here are the CLIENT's contacts and OUR team, not workspace members only.
//   client email     -> client_notification_logs (audience 'client')
//   internal email   -> client_notification_logs (audience 'internal')
//   internal in-app / browser alerts -> the existing per-user `notifications` table (kind 'client_reminder')

export const DEFAULT_DAYS = [30, 15, 7, 3, 1, 0, -1];

/** Unique whole numbers between -365 and 365, latest first (30, 15 ... 0, -1). */
export const normalizeDays = (arr) => [...new Set((arr ?? []).map(Number).filter((n) => Number.isInteger(n) && n >= -365 && n <= 365))].sort((a, b) => b - a);

export async function clientSettings(db, workspaceId) {
  const r = (await db.query('SELECT * FROM client_settings WHERE workspace_id = $1', [workspaceId])).rows[0];
  return {
    clientReminderDays: normalizeDays(r?.client_reminder_days ?? DEFAULT_DAYS),
    internalReminderDays: normalizeDays(r?.internal_reminder_days ?? DEFAULT_DAYS),
    internalEmails: r?.internal_emails ?? [],
    notifyClients: r?.notify_clients ?? true,
    notifyInternal: r?.notify_internal ?? true,
    expiringSoonDays: r?.expiring_soon_days ?? 30,
    senderName: r?.sender_name ?? null,
    emailSignature: r?.email_signature ?? null,
  };
}

/** Client-level consent. No row = email on. */
export async function clientEmailAllowed(db, clientId, settings) {
  if (!settings.notifyClients) return false;
  const p = (await db.query('SELECT email_enabled FROM client_notification_preferences WHERE client_id = $1', [clientId])).rows[0];
  return p ? p.email_enabled : true;
}

const lower = (e) => String(e).trim().toLowerCase();
const uniqueEmails = (list) => [...new Set(list.filter(Boolean).map(lower))];

async function loadTerm(db, termId) {
  return (await db.query(
    `SELECT t.id AS term_id, t.workspace_id, t.period_end, t.total_amount, t.currency, t.status AS term_status,
            s.id AS service_id, s.name AS service_name, s.domain_name, s.status AS service_status, s.responsible_user_id,
            s.client_contact_id, s.client_notification_emails, s.internal_notification_emails,
            c.id AS client_id, c.company_name, c.primary_email, c.status AS client_status,
            w.timezone, w.reminder_time, w.status AS ws_status,
            ru.full_name AS responsible_name, ru.email AS responsible_email
       FROM service_renewals t
       JOIN client_services s ON s.id = t.service_id
       JOIN clients c ON c.id = t.client_id
       JOIN workspaces w ON w.id = t.workspace_id
       LEFT JOIN users ru ON ru.id = s.responsible_user_id
      WHERE t.id = $1`,
    [termId],
  )).rows[0];
}

/** The client's own addresses: primary, the extras chosen on the service, and contacts who opted in. */
async function clientEmails(db, ctx) {
  const contacts = (await db.query(
    `SELECT email FROM client_contacts WHERE client_id = $1 AND is_active AND (receives_renewal_emails OR id = $2)`,
    [ctx.client_id, ctx.client_contact_id],
  )).rows.map((r) => r.email);
  return uniqueEmails([ctx.primary_email, ...(ctx.client_notification_emails ?? []), ...contacts]);
}

async function internalEmails(db, ctx, settings) {
  return uniqueEmails([...settings.internalEmails, ...(ctx.internal_notification_emails ?? []), ctx.responsible_email]);
}

/** People who get in-app and browser alerts: the responsible person, plus the owner and admins. */
async function internalUsers(db, ctx) {
  const { rows } = await db.query(
    `SELECT user_id FROM workspace_members
      WHERE workspace_id = $1 AND status = 'active' AND (role IN ('owner','admin') OR user_id = $2)`,
    [ctx.workspace_id, ctx.responsible_user_id],
  );
  return [...new Set(rows.map((r) => r.user_id))];
}

const messageContext = (ctx, settings, days) => ({
  clientName: ctx.company_name, serviceName: ctx.service_name, domain: ctx.domain_name, expiry: ctx.period_end,
  amount: ctx.total_amount, currency: ctx.currency, assignedName: ctx.responsible_name, clientEmail: ctx.primary_email,
  signature: settings.emailSignature || settings.senderName, days,
  path: `/app/business/clients/${ctx.client_id}`,
});

const LOG_INSERT = `INSERT INTO client_notification_logs(workspace_id, client_id, service_id, service_renewal_id, audience, template, days_before,
    recipient_email, recipient_user_id, subject, body_text, dedupe_key, origin, triggered_by, scheduled_for, next_attempt_at)
  SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14, s.at, s.at
    FROM (SELECT GREATEST((($15::date + $16::time) AT TIME ZONE $17), $18::timestamptz) AS at) s
  ON CONFLICT (dedupe_key) DO UPDATE
    SET status = 'pending', attempts = 0, last_error = NULL, locked_at = NULL, subject = EXCLUDED.subject, body_text = EXCLUDED.body_text,
        scheduled_for = EXCLUDED.scheduled_for, next_attempt_at = EXCLUDED.next_attempt_at
  WHERE client_notification_logs.status = 'cancelled'`;

const USER_INSERT = `INSERT INTO notifications(workspace_id, user_id, service_renewal_id, kind, channel, title, body, link, dedupe_key, scheduled_for, next_attempt_at)
  SELECT $1,$2,$3,'client_reminder',$4,$5,$6,$7,$8, s.at, s.at
    FROM (SELECT GREATEST((($9::date + $10::time) AT TIME ZONE $11), $12::timestamptz) AS at) s
  ON CONFLICT (dedupe_key) DO UPDATE
    SET status = 'pending', attempts = 0, last_error = NULL, locked_at = NULL, title = EXCLUDED.title, body = EXCLUDED.body,
        scheduled_for = EXCLUDED.scheduled_for, next_attempt_at = EXCLUDED.next_attempt_at
  WHERE notifications.status = 'cancelled'`;

/**
 * Idempotently plans every reminder for a service's current term. Safe to call again after any change:
 * a row exists once per term, date, audience, recipient and channel, and only cancelled rows are brought back.
 * Dates already in the past are skipped. Returns how many rows were created or revived.
 */
export async function scheduleForTerm(db, termId, now = new Date()) {
  const ctx = await loadTerm(db, termId);
  if (!ctx || ctx.term_status !== 'current' || ctx.service_status === 'cancelled' || ctx.client_status !== 'active' || ctx.ws_status !== 'active') return 0;
  const settings = await clientSettings(db, ctx.workspace_id);
  const today = todayIn(ctx.timezone, now);
  const time = ctx.reminder_time;
  let created = 0;

  if (await clientEmailAllowed(db, ctx.client_id, settings)) {
    const emails = await clientEmails(db, ctx);
    for (const days of settings.clientReminderDays) {
      const date = addDays(ctx.period_end, -days);
      if (date < today) continue;
      const msg = clientReminder(messageContext(ctx, settings, days));
      for (const to of emails) {
        created += (await db.query(LOG_INSERT, [ctx.workspace_id, ctx.client_id, ctx.service_id, ctx.term_id, 'client', 'client_reminder', days, to, null,
          msg.subject, msg.text, `cs:${ctx.term_id}:${days}:${date}:client:${to}`, 'schedule', null, date, time, ctx.timezone, now.toISOString()])).rowCount;
      }
    }
  }

  if (settings.notifyInternal) {
    const emails = await internalEmails(db, ctx, settings);
    const users = await internalUsers(db, ctx);
    for (const days of settings.internalReminderDays) {
      const date = addDays(ctx.period_end, -days);
      if (date < today) continue;
      const msg = internalReminder(messageContext(ctx, settings, days));
      for (const to of emails) {
        created += (await db.query(LOG_INSERT, [ctx.workspace_id, ctx.client_id, ctx.service_id, ctx.term_id, 'internal', 'internal_reminder', days, to,
          to === lower(ctx.responsible_email ?? '') ? ctx.responsible_user_id : null,
          msg.subject, msg.text, `cs:${ctx.term_id}:${days}:${date}:internal:${to}`, 'schedule', null, date, time, ctx.timezone, now.toISOString()])).rowCount;
      }
      const title = days === 0 ? `${ctx.service_name} (${ctx.company_name}) is due today`
        : days < 0 ? `${ctx.service_name} (${ctx.company_name}) is overdue`
          : `${ctx.service_name} (${ctx.company_name}) expires in ${days} day${days === 1 ? '' : 's'}`;
      const body = `Expiry ${longDate(ctx.period_end)}. Follow up with ${ctx.company_name}.`;
      for (const userId of users) {
        for (const channel of ['in_app', 'push']) {
          created += (await db.query(USER_INSERT, [ctx.workspace_id, userId, ctx.term_id, channel, title, body, `/app/business/clients/${ctx.client_id}`,
            `cs:${ctx.term_id}:${days}:${date}:user:${userId}:${channel}`, date, time, ctx.timezone, now.toISOString()])).rowCount;
        }
      }
    }
  }
  return created;
}

/** Stops everything not yet sent for a term (renewed, cancelled, dates or recipients changed). */
export async function cancelPendingForTerm(db, termId) {
  await db.query(`UPDATE client_notification_logs SET status = 'cancelled' WHERE service_renewal_id = $1 AND status = 'pending' AND origin = 'schedule'`, [termId]);
  await db.query(`UPDATE notifications SET status = 'cancelled' WHERE service_renewal_id = $1 AND status = 'pending'`, [termId]);
}

/** Alerts already delivered for a term that has been renewed no longer count as unread. */
export async function dismissTermAlerts(db, termId) {
  await db.query(`UPDATE notifications SET read_at = COALESCE(read_at, now()) WHERE service_renewal_id = $1 AND channel = 'in_app'`, [termId]);
}

/** Re-plans the current term of one service (after the service or its recipients were edited). */
export async function replanService(db, serviceId) {
  const t = (await db.query(`SELECT id FROM service_renewals WHERE service_id = $1 AND status = 'current'`, [serviceId])).rows[0];
  if (!t) return 0;
  await cancelPendingForTerm(db, t.id);
  return scheduleForTerm(db, t.id);
}

/** Re-plans every current term of a client, or of the whole workspace (after settings or consent changed). */
export async function replanScope(db, { workspaceId, clientId = null }) {
  const { rows } = await db.query(
    `SELECT t.id FROM service_renewals t JOIN client_services s ON s.id = t.service_id
      WHERE t.workspace_id = $1 AND t.status = 'current' AND s.status <> 'cancelled' AND ($2::uuid IS NULL OR t.client_id = $2)`,
    [workspaceId, clientId],
  );
  let n = 0;
  for (const t of rows) { await cancelPendingForTerm(db, t.id); n += await scheduleForTerm(db, t.id); }
  return n;
}

/**
 * Safety net for the worker: plans open terms that have no reminders at all (a missed run, a term created by an import).
 * Edits and settings changes re-plan their own scope immediately, so this does not need to revisit terms already planned.
 */
export async function planAllClientReminders(db) {
  const { rows } = await db.query(
    `SELECT t.id FROM service_renewals t
       JOIN client_services s ON s.id = t.service_id JOIN clients c ON c.id = t.client_id JOIN workspaces w ON w.id = t.workspace_id
      WHERE t.status = 'current' AND s.status <> 'cancelled' AND c.status = 'active' AND w.status = 'active'
        AND t.period_end >= current_date - 30
        AND NOT EXISTS (SELECT 1 FROM client_notification_logs l WHERE l.service_renewal_id = t.id)`,
  );
  let n = 0;
  for (const t of rows) n += await scheduleForTerm(db, t.id);
  return n;
}

/**
 * Staff asked for a reminder to go out now. audience: 'client' | 'internal' | 'both'.
 * Each press creates new rows (a deliberate resend), subject to the same consent rules as scheduled ones.
 */
export async function queueManual(db, { workspaceId, serviceId, audience, userId, now = new Date() }) {
  const t = (await db.query(`SELECT id FROM service_renewals WHERE service_id = $1 AND workspace_id = $2 AND status = 'current'`, [serviceId, workspaceId])).rows[0];
  if (!t) throw notFound('Service not found');
  const ctx = await loadTerm(db, t.id);
  if (ctx.service_status === 'cancelled') throw conflict('This service is cancelled');
  const settings = await clientSettings(db, workspaceId);
  const today = todayIn(ctx.timezone, now);
  const days = diffDays(ctx.period_end, today);
  const mc = messageContext(ctx, settings, days);
  const run = randomUUID();
  let queued = 0;
  const insert = async (aud, template, to, userRef, msg) => {
    await db.query(LOG_INSERT, [workspaceId, ctx.client_id, ctx.service_id, ctx.term_id, aud, template, days, to, userRef, msg.subject, msg.text,
      `manual:${run}:${aud}:${to}`, 'manual', userId, today, '00:00', ctx.timezone, now.toISOString()]);
    queued += 1;
  };
  if (audience === 'client' || audience === 'both') {
    if (!(await clientEmailAllowed(db, ctx.client_id, settings))) throw conflict('Email reminders are switched off for this client');
    const msg = clientReminder(mc);
    for (const to of await clientEmails(db, ctx)) await insert('client', 'client_reminder', to, null, msg);
  }
  if (audience === 'internal' || audience === 'both') {
    const msg = internalReminder(mc);
    for (const to of await internalEmails(db, ctx, settings)) await insert('internal', 'internal_reminder', to, null, msg);
  }
  if (!queued) throw conflict('There is nobody to send this reminder to. Add a notification email first.');
  return { queued };
}
