import { query, withTx } from '../../config/db.js';
import { addDays, addMonths, todayIn } from '../../utils/dates.js';
import { conflict, notFound } from '../../utils/errors.js';
import { likePattern, pageRows } from '../../utils/pagination.js';
import { clientSettings, normalizeDays, replanScope } from '../../services/client-schedule.js';
import { SELECT, context, serviceDto, paymentDto, termDto } from './services.js';
import { cents, logActivity } from './common.js';

const sumByCurrency = (rows, key = 'amount') => rows.map((r) => ({ currency: r.currency, amount: r[key] }));

// ------------------------------------------------------------------ dashboard
/** Filters shared by every dashboard figure: client, category, status, expiry range, assigned employee. */
function filterSql(f, params) {
  const where = [];
  const add = (sql, v) => { params.push(v); where.push(sql.replaceAll('?', `$${params.length}`)); };
  if (f.clientId) add('client_id = ?', f.clientId);
  if (f.categoryId) add('category_id = ?', f.categoryId);
  if (f.assignedUserId) add('responsible_user_id = ?', f.assignedUserId);
  if (f.status) add('display_status = ?', f.status);
  if (f.from) add('current_expiry_date >= ?', f.from);
  if (f.to) add('current_expiry_date <= ?', f.to);
  return where.length ? ` AND ${where.join(' AND ')}` : '';
}

export async function dashboard(ws, f) {
  const c = await context(ws);
  const base = [ws.id, c.today, c.soon, c.tz];
  const in7 = addDays(c.today, 7);
  const in30 = addDays(c.today, 30);
  const monthStart = `${c.today.slice(0, 7)}-01`;
  const nextMonth = addMonths(monthStart, 1);

  // server-made dates (never user input), written into the SQL so each query only carries the parameters it uses
  const lit = (d) => `'${d}'::date`;
  const inService = (cols, tail = '') => {
    const params = [...base];
    const filters = filterSql(f, params);
    const text = `SELECT ${cols} FROM (${SELECT}) x WHERE true${filters} ${tail}`;
    return query(text.replaceAll(':in7', lit(in7)).replaceAll(':in30', lit(in30)), params);
  };

  const [counts, clients, upcomingAmt, overdueAmt, upcoming, overdue] = await Promise.all([
    inService(`count(*) FILTER (WHERE status <> 'cancelled') AS active,
               count(*) FILTER (WHERE status <> 'cancelled' AND current_expiry_date = $2::date) AS due_today,
               count(*) FILTER (WHERE status <> 'cancelled' AND current_expiry_date >= $2::date AND current_expiry_date <= :in7) AS due7,
               count(*) FILTER (WHERE status <> 'cancelled' AND current_expiry_date >= $2::date AND current_expiry_date <= :in30) AS due30,
               count(*) FILTER (WHERE status <> 'cancelled' AND current_expiry_date < $2::date) AS overdue`),
    query(`SELECT count(*) AS total, count(*) FILTER (WHERE status = 'active') AS active FROM clients WHERE workspace_id = $1`, [ws.id]),
    inService(`currency, SUM(total_amount) AS amount`, `AND status <> 'cancelled' AND current_expiry_date >= $2::date AND current_expiry_date <= :in30 GROUP BY currency ORDER BY currency`),
    inService(`currency, SUM(total_amount) AS amount`, `AND status <> 'cancelled' AND current_expiry_date < $2::date GROUP BY currency ORDER BY currency`),
    inService('*', `AND status <> 'cancelled' AND current_expiry_date >= $2::date ORDER BY current_expiry_date, seq_no LIMIT 8`),
    inService('*', `AND status <> 'cancelled' AND current_expiry_date < $2::date ORDER BY current_expiry_date, seq_no LIMIT 8`),
  ]);

  // Outstanding = renewals past their date and not renewed + the unpaid balance on terms that were only part paid.
  const partial = (await query(
    `SELECT t.currency, SUM(t.total_amount - pay.collected) AS amount
       FROM service_renewals t JOIN client_services s ON s.id = t.service_id
       JOIN LATERAL (SELECT COALESCE(SUM(p.amount), 0) AS collected FROM renewal_payments p WHERE p.service_renewal_id = t.id AND p.status IN ('paid','partially_paid')) pay ON true
      WHERE t.workspace_id = $1 AND s.status <> 'cancelled' AND t.status <> 'cancelled' AND pay.collected > 0 AND pay.collected < t.total_amount
        ${f.clientId ? 'AND t.client_id = $2' : ''} GROUP BY t.currency`, f.clientId ? [ws.id, f.clientId] : [ws.id])).rows;
  const outstanding = new Map();
  for (const r of [...overdueAmt.rows, ...partial]) outstanding.set(r.currency, (outstanding.get(r.currency) ?? 0) + cents(r.amount));

  const cl = f.clientId ? ' AND client_id = $2' : '';
  const clp = f.clientId ? [ws.id, f.clientId] : [ws.id];
  const [completedMonth, renewed, payments, notes, summary] = await Promise.all([
    query(`SELECT count(*) AS c FROM service_renewals WHERE workspace_id = $1 AND term_no > 1 AND (created_at AT TIME ZONE $${clp.length + 1})::date >= $${clp.length + 2}::date AND (created_at AT TIME ZONE $${clp.length + 1})::date < $${clp.length + 3}::date${cl}`,
      [...clp, ws.timezone, monthStart, nextMonth]),
    query(`SELECT t.*, s.name AS service_name, c.company_name, '0.00' AS collected, 0 AS payments FROM service_renewals t JOIN client_services s ON s.id = t.service_id JOIN clients c ON c.id = t.client_id
            WHERE t.workspace_id = $1 AND t.term_no > 1${cl.replace('client_id', 't.client_id')} ORDER BY t.created_at DESC LIMIT 8`, clp),
    query(`SELECT p.*, c.company_name, s.name AS service_name, t.term_no, u.full_name AS recorded_name FROM renewal_payments p JOIN clients c ON c.id = p.client_id
             JOIN client_services s ON s.id = p.service_id JOIN service_renewals t ON t.id = p.service_renewal_id LEFT JOIN users u ON u.id = p.recorded_by
            WHERE p.workspace_id = $1${cl.replace('client_id', 'p.client_id')} ORDER BY p.created_at DESC, p.seq_no DESC LIMIT 8`, clp),
    query(`SELECT n.*, c.company_name, s.name AS service_name FROM client_notification_logs n JOIN clients c ON c.id = n.client_id LEFT JOIN client_services s ON s.id = n.service_id
            WHERE n.workspace_id = $1${cl.replace('client_id', 'n.client_id')} ORDER BY n.created_at DESC, n.seq_no DESC LIMIT 8`, clp),
    clientSummary(ws, c, f),
  ]);

  const n = counts.rows[0];
  return {
    metrics: {
      totalClients: Number(clients.rows[0].total), activeClients: Number(clients.rows[0].active), activeServices: Number(n.active),
      dueToday: Number(n.due_today), dueIn7Days: Number(n.due7), dueIn30Days: Number(n.due30), overdue: Number(n.overdue),
      renewedThisMonth: Number(completedMonth.rows[0].c),
      upcomingAmount: sumByCurrency(upcomingAmt.rows),
      outstandingAmount: [...outstanding].sort(([a], [b]) => a.localeCompare(b)).map(([currency, v]) => ({ currency, amount: (v / 100).toFixed(2) })),
    },
    upcoming: upcoming.rows.map(serviceDto),
    overdue: overdue.rows.map(serviceDto),
    recentlyRenewed: renewed.rows.map(termDto),
    recentPayments: payments.rows.map(paymentDto),
    recentNotifications: notes.rows.map(notificationDto),
    clientSummary: summary,
  };
}

async function clientSummary(ws, c, f) {
  const params = [ws.id, c.today, c.soon, c.tz];
  const filters = filterSql(f, params);
  const { rows } = await query(
    `SELECT client_id, company_name, client_no, currency, count(*) FILTER (WHERE status <> 'cancelled') AS active,
            count(*) FILTER (WHERE status <> 'cancelled' AND current_expiry_date < $2::date) AS overdue,
            min(current_expiry_date) FILTER (WHERE status <> 'cancelled' AND current_expiry_date >= $2::date) AS next_expiry,
            SUM(total_amount) FILTER (WHERE status <> 'cancelled') AS amount
       FROM (${SELECT}) x WHERE true${filters} GROUP BY client_id, company_name, client_no, currency`, params);
  const byClient = new Map();
  for (const r of rows) {
    const e = byClient.get(r.client_id) ?? { clientId: r.client_id, number: r.client_no, companyName: r.company_name, services: 0, overdue: 0, nextExpiry: null, renewalAmount: [] };
    e.services += Number(r.active);
    e.overdue += Number(r.overdue);
    if (r.next_expiry && (!e.nextExpiry || r.next_expiry < e.nextExpiry)) e.nextExpiry = r.next_expiry;
    if (Number(r.active)) e.renewalAmount.push({ currency: r.currency, amount: r.amount });
    byClient.set(r.client_id, e);
  }
  return [...byClient.values()].filter((e) => e.services > 0)
    .sort((a, b) => b.overdue - a.overdue || String(a.nextExpiry ?? '9').localeCompare(String(b.nextExpiry ?? '9')) || a.companyName.localeCompare(b.companyName)).slice(0, 10);
}

// ------------------------------------------------------------- notification log
export const notificationDto = (r) => ({
  id: r.id, number: r.seq_no, clientId: r.client_id, clientName: r.company_name ?? null, serviceId: r.service_id, serviceName: r.service_name ?? null,
  audience: r.audience, channel: r.channel, template: r.template, daysBefore: r.days_before, recipient: r.recipient_email,
  subject: r.subject, status: r.status, attempts: r.attempts, lastError: r.last_error, origin: r.origin,
  scheduledFor: r.scheduled_for, sentAt: r.sent_at, createdAt: r.created_at,
});

const NOTE_SORTS = { created: 'created_at', status: 'status', client: 'lower(company_name)', number: 'seq_no' };

export async function listNotifications(ws, user, canSeeAll, f) {
  if (f.channel === 'push' || f.channel === 'in_app') {
    // our own team's browser / in-app alerts live in the per-user table
    const params = [ws.id, f.channel];
    const where = [];
    if (!canSeeAll) { params.push(user.id); where.push(`n.user_id = $${params.length}`); }
    if (f.status) { params.push(f.status); where.push(`n.status = $${params.length}`); }
    if (f.q) { params.push(likePattern(f.q)); where.push(`(n.title ILIKE $${params.length} OR u.full_name ILIKE $${params.length})`); }
    const { rows, meta } = await pageRows(
      `SELECT n.*, u.full_name, u.email, row_number() OVER (ORDER BY n.created_at, n.id) AS display_no, COUNT(*) OVER() AS total
         FROM notifications n JOIN users u ON u.id = n.user_id
        WHERE n.workspace_id = $1 AND n.kind = 'client_reminder' AND n.channel = $2 ${where.length ? `AND ${where.join(' AND ')}` : ''}
        ORDER BY n.created_at DESC, n.id`, params, f);
    return {
      items: rows.map((r) => ({
        id: r.id, number: r.display_no, clientId: null, clientName: null, serviceId: null, serviceName: null, audience: 'internal', channel: r.channel,
        template: 'internal_alert', daysBefore: null, recipient: r.full_name, subject: r.title, status: r.status, attempts: r.attempts,
        lastError: r.last_error, origin: 'schedule', scheduledFor: r.scheduled_for, sentAt: r.sent_at, createdAt: r.created_at,
      })),
      meta,
    };
  }
  const params = [ws.id];
  const where = [];
  const add = (sql, v) => { params.push(v); where.push(sql.replaceAll('?', `$${params.length}`)); };
  if (f.audience) add('audience = ?', f.audience);
  if (f.status) add('status = ?', f.status);
  if (f.clientId) add('client_id = ?', f.clientId);
  if (f.serviceId) add('service_id = ?', f.serviceId);
  if (f.q) { params.push(likePattern(f.q)); const n = params.length; where.push(`(recipient_email ILIKE $${n} OR subject ILIKE $${n} OR company_name ILIKE $${n})`); }
  const sql = `SELECT *, COUNT(*) OVER() AS total FROM (
      SELECT n.*, c.company_name, s.name AS service_name FROM client_notification_logs n JOIN clients c ON c.id = n.client_id
        LEFT JOIN client_services s ON s.id = n.service_id WHERE n.workspace_id = $1) x ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
     ORDER BY ${NOTE_SORTS[f.sort]} ${f.order === 'asc' ? 'ASC' : 'DESC'}, seq_no DESC`;
  const { rows, meta } = await pageRows(sql, params, f);
  return { items: rows.map(notificationDto), meta };
}

export async function retryNotification(ws, user, id) {
  return withTx(async (db) => {
    const n = (await db.query('SELECT * FROM client_notification_logs WHERE id = $1 AND workspace_id = $2 FOR UPDATE', [id, ws.id])).rows[0];
    if (!n) throw notFound('Notification not found');
    if (!['failed', 'skipped'].includes(n.status)) throw conflict('Only failed or skipped notifications can be retried');
    await db.query(
      `UPDATE client_notification_logs SET status = 'pending', attempts = 0, last_error = NULL, locked_at = NULL, next_attempt_at = now(), scheduled_for = now() WHERE id = $1`, [id]);
    await logActivity(db, { workspaceId: ws.id, clientId: n.client_id, serviceId: n.service_id, termId: n.service_renewal_id, actorId: user.id, action: 'notification.retried', details: { notificationId: id } });
    return { retried: true };
  });
}

// ------------------------------------------------------------------ settings
export async function getSettings(ws) {
  return clientSettings({ query }, ws.id);
}

export async function saveSettings(ws, user, d) {
  return withTx(async (db) => {
    await db.query(
      `INSERT INTO client_settings(workspace_id, client_reminder_days, internal_reminder_days, internal_emails, notify_clients, notify_internal,
         expiring_soon_days, sender_name, email_signature, updated_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (workspace_id) DO UPDATE SET client_reminder_days = EXCLUDED.client_reminder_days, internal_reminder_days = EXCLUDED.internal_reminder_days,
         internal_emails = EXCLUDED.internal_emails, notify_clients = EXCLUDED.notify_clients, notify_internal = EXCLUDED.notify_internal,
         expiring_soon_days = EXCLUDED.expiring_soon_days, sender_name = EXCLUDED.sender_name, email_signature = EXCLUDED.email_signature,
         updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [ws.id, normalizeDays(d.clientReminderDays), normalizeDays(d.internalReminderDays), d.internalEmails, d.notifyClients, d.notifyInternal,
        d.expiringSoonDays, d.senderName ?? null, d.emailSignature ?? null, user.id]);
    await logActivity(db, { workspaceId: ws.id, actorId: user.id, action: 'settings.reminders_changed', details: { clientReminderDays: d.clientReminderDays, internalReminderDays: d.internalReminderDays } });
    // new intervals and recipients apply to everything not yet sent
    await replanScope(db, { workspaceId: ws.id });
    return clientSettings(db, ws.id);
  });
}

// -------------------------------------------------------------------- reports
const money = (v) => v ?? '0.00';

/** Each report: title, columns, and a builder returning { sql, params } (rows are arrays in column order). */
export const REPORTS = {
  client_wise: {
    title: 'Client-wise renewals',
    columns: ['Client', 'Services', 'Active services', 'Next expiry', 'Overdue', 'Renewal value', 'Currency'],
    build: (f, today, ws) => ({
      sql: `SELECT c.company_name, count(s.id), count(s.id) FILTER (WHERE s.status <> 'cancelled'),
                   min(s.current_expiry_date) FILTER (WHERE s.status <> 'cancelled' AND s.current_expiry_date >= $2::date),
                   count(s.id) FILTER (WHERE s.status <> 'cancelled' AND s.current_expiry_date < $2::date),
                   SUM(s.total_amount) FILTER (WHERE s.status <> 'cancelled'), s.currency
              FROM clients c JOIN client_services s ON s.client_id = c.id
             WHERE c.workspace_id = $1 {{filters}} GROUP BY c.company_name, s.currency ORDER BY lower(c.company_name), s.currency`,
      params: [ws.id, today], map: { client: 'c.id', category: 's.category_id', currency: 's.currency', assigned: 's.responsible_user_id', date: 's.current_expiry_date' },
    }),
  },
  service_wise: {
    title: 'Service-wise renewals',
    columns: ['Service category', 'Services', 'Active', 'Due in 30 days', 'Overdue', 'Renewal value', 'Currency'],
    build: (f, today, ws) => ({
      sql: `SELECT COALESCE(cat.name, 'Uncategorised'), count(*), count(*) FILTER (WHERE s.status <> 'cancelled'),
                   count(*) FILTER (WHERE s.status <> 'cancelled' AND s.current_expiry_date BETWEEN $2::date AND $3::date),
                   count(*) FILTER (WHERE s.status <> 'cancelled' AND s.current_expiry_date < $2::date),
                   SUM(s.total_amount) FILTER (WHERE s.status <> 'cancelled'), s.currency
              FROM client_services s LEFT JOIN service_categories cat ON cat.id = s.category_id
             WHERE s.workspace_id = $1 {{filters}} GROUP BY 1, s.currency ORDER BY 1, s.currency`,
      params: [ws.id, today, addDays(today, 30)], map: { client: 's.client_id', category: 's.category_id', currency: 's.currency', assigned: 's.responsible_user_id', date: 's.current_expiry_date' },
    }),
  },
  upcoming: {
    title: 'Upcoming renewals',
    columns: ['Client', 'Service', 'Category', 'Domain', 'Expiry date', 'Days left', 'Amount', 'Currency', 'Responsible', 'Client email'],
    build: (f, today, ws) => ({
      sql: `SELECT c.company_name, s.name, cat.name, s.domain_name, s.current_expiry_date, (s.current_expiry_date - $2::date), s.total_amount, s.currency, u.full_name, c.primary_email
              FROM client_services s JOIN clients c ON c.id = s.client_id LEFT JOIN service_categories cat ON cat.id = s.category_id LEFT JOIN users u ON u.id = s.responsible_user_id
             WHERE s.workspace_id = $1 AND s.status <> 'cancelled' AND s.current_expiry_date >= $2::date {{filters}} ORDER BY s.current_expiry_date, lower(c.company_name)`,
      params: [ws.id, today], map: { client: 's.client_id', category: 's.category_id', currency: 's.currency', assigned: 's.responsible_user_id', date: 's.current_expiry_date' },
    }),
  },
  overdue: {
    title: 'Overdue renewals',
    columns: ['Client', 'Service', 'Category', 'Domain', 'Expiry date', 'Days overdue', 'Amount', 'Currency', 'Responsible', 'Client email'],
    build: (f, today, ws) => ({
      sql: `SELECT c.company_name, s.name, cat.name, s.domain_name, s.current_expiry_date, ($2::date - s.current_expiry_date), s.total_amount, s.currency, u.full_name, c.primary_email
              FROM client_services s JOIN clients c ON c.id = s.client_id LEFT JOIN service_categories cat ON cat.id = s.category_id LEFT JOIN users u ON u.id = s.responsible_user_id
             WHERE s.workspace_id = $1 AND s.status <> 'cancelled' AND s.current_expiry_date < $2::date {{filters}} ORDER BY s.current_expiry_date, lower(c.company_name)`,
      params: [ws.id, today], map: { client: 's.client_id', category: 's.category_id', currency: 's.currency', assigned: 's.responsible_user_id', date: 's.current_expiry_date' },
    }),
  },
  monthly_revenue: {
    title: 'Monthly renewal revenue',
    columns: ['Month', 'Payments', 'Collected', 'Currency'],
    build: (f, today, ws) => ({
      sql: `SELECT to_char(p.payment_date, 'YYYY-MM'), count(*), SUM(p.amount), p.currency FROM renewal_payments p JOIN client_services s ON s.id = p.service_id
             WHERE p.workspace_id = $1 AND p.status IN ('paid','partially_paid') {{filters}} GROUP BY 1, p.currency ORDER BY 1 DESC, p.currency`,
      params: [ws.id], map: { client: 'p.client_id', category: 's.category_id', currency: 'p.currency', assigned: 's.responsible_user_id', date: 'p.payment_date' },
      defaultFrom: addMonths(`${today.slice(0, 7)}-01`, -11),
    }),
  },
  yearly_revenue: {
    title: 'Yearly renewal revenue',
    columns: ['Year', 'Payments', 'Collected', 'Currency'],
    build: (f, today, ws) => ({
      sql: `SELECT to_char(p.payment_date, 'YYYY'), count(*), SUM(p.amount), p.currency FROM renewal_payments p JOIN client_services s ON s.id = p.service_id
             WHERE p.workspace_id = $1 AND p.status IN ('paid','partially_paid') {{filters}} GROUP BY 1, p.currency ORDER BY 1 DESC, p.currency`,
      params: [ws.id], map: { client: 'p.client_id', category: 's.category_id', currency: 'p.currency', assigned: 's.responsible_user_id', date: 'p.payment_date' },
    }),
  },
  payment_collection: {
    title: 'Payment collection',
    columns: ['Payment date', 'Client', 'Service', 'Amount', 'Currency', 'Method', 'Reference', 'Invoice', 'Status', 'Recorded by'],
    build: (f, today, ws) => ({
      sql: `SELECT p.payment_date, c.company_name, s.name, p.amount, p.currency, p.method, p.transaction_ref, p.invoice_number, p.status, u.full_name
              FROM renewal_payments p JOIN clients c ON c.id = p.client_id JOIN client_services s ON s.id = p.service_id LEFT JOIN users u ON u.id = p.recorded_by
             WHERE p.workspace_id = $1 {{filters}} ORDER BY p.payment_date DESC, p.seq_no DESC`,
      params: [ws.id], map: { client: 'p.client_id', category: 's.category_id', currency: 'p.currency', assigned: 's.responsible_user_id', date: 'p.payment_date' },
    }),
  },
  client_history: {
    title: 'Client renewal history',
    columns: ['Client', 'Service', 'Term', 'Start date', 'Expiry date', 'Amount', 'Collected', 'Balance', 'Currency', 'Status'],
    build: (f, today, ws) => ({
      sql: `SELECT c.company_name, s.name, t.term_no, t.period_start, t.period_end, t.total_amount, COALESCE(pay.collected, 0), t.total_amount - COALESCE(pay.collected, 0), t.currency,
                   CASE t.status WHEN 'current' THEN 'Current' WHEN 'renewed' THEN 'Renewed' ELSE 'Cancelled' END
              FROM service_renewals t JOIN client_services s ON s.id = t.service_id JOIN clients c ON c.id = t.client_id
              LEFT JOIN LATERAL (SELECT SUM(p.amount) AS collected FROM renewal_payments p WHERE p.service_renewal_id = t.id AND p.status IN ('paid','partially_paid')) pay ON true
             WHERE t.workspace_id = $1 {{filters}} ORDER BY lower(c.company_name), s.name, t.term_no DESC`,
      params: [ws.id], map: { client: 't.client_id', category: 's.category_id', currency: 't.currency', assigned: 's.responsible_user_id', date: 't.period_end' },
    }),
  },
};

export const reportCatalog = () => Object.entries(REPORTS).map(([type, d]) => ({ type, title: d.title }));

const fmtCell = (v) => (v instanceof Date ? v.toISOString() : v);

export async function runReport(ws, type, f) {
  const def = REPORTS[type];
  const today = todayIn(ws.timezone);
  const spec = def.build(f, today, ws);
  const params = [...spec.params];
  const clauses = [];
  const add = (col, op, v) => { params.push(v); clauses.push(`${col} ${op} $${params.length}`); };
  if (f.clientId) add(spec.map.client, '=', f.clientId);
  if (f.categoryId) add(spec.map.category, '=', f.categoryId);
  if (f.currency) add(spec.map.currency, '=', f.currency);
  if (f.assignedUserId) add(spec.map.assigned, '=', f.assignedUserId);
  const from = f.from ?? spec.defaultFrom;
  if (from) add(spec.map.date, '>=', from);
  if (f.to) add(spec.map.date, '<=', f.to);
  const sql = spec.sql.replace('{{filters}}', clauses.length ? `AND ${clauses.join(' AND ')}` : '');
  const res = await query({ text: sql, values: params, rowMode: 'array' });
  return {
    type, title: def.title, generatedAt: new Date().toISOString(), filters: { ...f, from },
    columns: def.columns, rows: res.rows.map((r) => r.map(fmtCell)),
  };
}

export { money };
