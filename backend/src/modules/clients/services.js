import { query, withTx } from '../../config/db.js';
import { assertWithinLimit, usage, workspaceEntitlements } from '../../services/entitlements.js';
import { badRequest, conflict, notFound } from '../../utils/errors.js';
import { addDays, addMonths, todayIn } from '../../utils/dates.js';
import { likePattern, pageRows } from '../../utils/pagination.js';
import { decryptSecret, encryptSecret } from '../../services/razorpay.js';
import { cancelPendingForTerm, clientSettings, dismissTermAlerts, queueManual, replanService, scheduleForTerm } from '../../services/client-schedule.js';
import { cents, logActivity, serviceCode } from './common.js';

const PERIOD_MONTHS = { monthly: 1, quarterly: 3, half_yearly: 6, yearly: 12 };
export const intervalMonths = (period, custom) => (period === 'custom' ? custom : PERIOD_MONTHS[period]);

// ------------------------------------------------------------------ reading
// $1 workspace, $2 today, $3 "expiring soon" window in days, $4 workspace timezone
const DISPLAY = `CASE
    WHEN s.status = 'cancelled' THEN 'cancelled'
    WHEN s.current_expiry_date < $2::date THEN 'expired'
    WHEN s.status = 'renewal_pending' THEN 'renewal_pending'
    WHEN s.current_expiry_date <= $2::date + $3::int THEN 'expiring_soon'
    WHEN cur.term_no > 1 AND (cur.created_at AT TIME ZONE $4)::date >= $2::date - 30 THEN 'renewed'
    ELSE 'active' END`;

export const SELECT = `SELECT s.*, c.company_name, c.seq_no AS client_no, c.status AS client_status, cat.name AS category_name,
    u.full_name AS responsible_name, ct.name AS contact_name,
    cur.id AS term_id, cur.term_no, cur.total_amount AS term_total, COALESCE(pay.collected, 0) AS collected,
    (s.current_expiry_date - $2::date) AS days_left, ${DISPLAY} AS display_status
  FROM client_services s
  JOIN clients c ON c.id = s.client_id
  LEFT JOIN service_categories cat ON cat.id = s.category_id
  LEFT JOIN users u ON u.id = s.responsible_user_id
  LEFT JOIN client_contacts ct ON ct.id = s.client_contact_id
  LEFT JOIN service_renewals cur ON cur.service_id = s.id AND cur.status = 'current'
  LEFT JOIN LATERAL (SELECT SUM(p.amount) AS collected FROM renewal_payments p
                      WHERE p.service_renewal_id = cur.id AND p.status IN ('paid','partially_paid')) pay ON true
  WHERE s.workspace_id = $1`;

export const serviceDto = (r) => ({
  id: r.id, number: r.seq_no, code: serviceCode(r.seq_no), clientId: r.client_id, clientName: r.company_name, clientNumber: r.client_no,
  name: r.name, categoryId: r.category_id, categoryName: r.category_name ?? null, description: r.description, provider: r.provider,
  domainName: r.domain_name, hasReference: !!r.reference_enc, purchaseDate: r.purchase_date, startDate: r.start_date,
  expiryDate: r.current_expiry_date, renewalPeriod: r.renewal_period, customIntervalMonths: r.custom_interval_months,
  amount: r.renewal_amount, taxAmount: r.tax_amount, totalAmount: r.total_amount, currency: r.currency,
  responsibleUserId: r.responsible_user_id, responsibleName: r.responsible_name ?? null,
  clientContactId: r.client_contact_id, contactName: r.contact_name ?? null,
  clientNotificationEmails: r.client_notification_emails ?? [], internalNotificationEmails: r.internal_notification_emails ?? [],
  autoRenewal: r.auto_renewal, status: r.status, displayStatus: r.display_status, daysLeft: r.days_left == null ? null : Number(r.days_left),
  currentTermId: r.term_id ?? null, currentTermNo: r.term_no ?? null, termTotal: r.term_total ?? null,
  collected: r.collected, balance: r.term_total == null ? null : (cents(r.term_total) - cents(r.collected ?? 0)) / 100,
  notes: r.notes, createdAt: r.created_at, updatedAt: r.updated_at,
});

export async function context(ws, db = { query }) {
  const settings = await clientSettings(db, ws.id);
  return { today: todayIn(ws.timezone), soon: settings.expiringSoonDays, tz: ws.timezone };
}

export async function getOne(ws, id, db = { query }) {
  const c = await context(ws, db);
  const { rows } = await db.query(`${SELECT} AND s.id = $5`, [ws.id, c.today, c.soon, c.tz, id]);
  if (!rows[0]) throw notFound('Service not found');
  return serviceDto(rows[0]);
}

export const SERVICE_SORTS = { expiry: 'current_expiry_date', name: 'lower(name)', client: 'lower(company_name)', amount: 'total_amount', created: 'created_at', number: 'seq_no' };
const WINDOWS = { overdue: (t) => ['current_expiry_date < ?', t], today: (t) => ['current_expiry_date = ?', t] };

export async function list(ws, f) {
  const c = await context(ws);
  const params = [ws.id, c.today, c.soon, c.tz];
  const where = [];
  const add = (sql, v) => { params.push(v); where.push(sql.replaceAll('?', `$${params.length}`)); };
  if (f.q) { params.push(likePattern(f.q)); const n = params.length; where.push(`(name ILIKE $${n} OR domain_name ILIKE $${n} OR provider ILIKE $${n} OR company_name ILIKE $${n})`); }
  if (f.clientId) add('client_id = ?', f.clientId);
  if (f.categoryId) add('category_id = ?', f.categoryId);
  if (f.assignedUserId) add('responsible_user_id = ?', f.assignedUserId);
  if (f.status) add('display_status = ?', f.status);
  if (f.window === 'overdue') { where.push(`status <> 'cancelled'`); add('current_expiry_date < ?', c.today); }
  else if (f.window === 'today') { where.push(`status <> 'cancelled'`); add('current_expiry_date = ?', c.today); }
  else if (f.window === '7' || f.window === '30') { where.push(`status <> 'cancelled'`); add('current_expiry_date >= ?', c.today); add('current_expiry_date <= ?', addDays(c.today, Number(f.window))); }
  if (f.expiryFrom) add('current_expiry_date >= ?', f.expiryFrom);
  if (f.expiryTo) add('current_expiry_date <= ?', f.expiryTo);
  const sql = `SELECT *, COUNT(*) OVER() AS total FROM (${SELECT}) x ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
     ORDER BY ${SERVICE_SORTS[f.sort]} ${f.order === 'desc' ? 'DESC' : 'ASC'}, seq_no`;
  const { rows, meta } = await pageRows(sql, params, f);
  return { items: rows.map(serviceDto), meta };
}

/** Everything expiring in one month, for the calendar. Bounded by a month, so no paging. */
export async function calendar(ws, month) {
  const c = await context(ws);
  const from = `${month}-01`;
  const to = addDays(addMonths(from, 1), -1);
  const { rows } = await query(
    `SELECT * FROM (${SELECT}) x WHERE status <> 'cancelled' AND current_expiry_date BETWEEN $5::date AND $6::date ORDER BY current_expiry_date, lower(company_name), seq_no LIMIT 500`,
    [ws.id, c.today, c.soon, c.tz, from, to]);
  return rows.map(serviceDto);
}

// ------------------------------------------------------------------ writing
async function assertCategory(db, ws, categoryId) {
  if (!categoryId) return;
  const { rowCount } = await db.query(`SELECT 1 FROM service_categories WHERE id = $1 AND is_active AND (workspace_id = $2 OR workspace_id IS NULL)`, [categoryId, ws.id]);
  if (!rowCount) throw badRequest('Unknown service category');
}

async function assertResponsible(db, ws, userId) {
  if (!userId) return;
  const { rowCount } = await db.query(`SELECT 1 FROM workspace_members WHERE workspace_id = $1 AND user_id = $2 AND status = 'active'`, [ws.id, userId]);
  if (!rowCount) throw badRequest('The responsible person must be an active member of this workspace');
}

async function assertContact(db, ws, clientId, contactId) {
  if (!contactId) return;
  const { rowCount } = await db.query(`SELECT 1 FROM client_contacts WHERE id = $1 AND client_id = $2 AND workspace_id = $3 AND is_active`, [contactId, clientId, ws.id]);
  if (!rowCount) throw badRequest('The contact person must belong to this client');
}

const dupService = (e) => (e.code === '23505' && /uq_client_service_dup/.test(e.constraint ?? '')
  ? conflict('This client already has this service (same name and domain). Edit the existing one instead.') : e);

export async function create(ws, user, d, ip) {
  try {
    return await withTx(async (db) => {
      // serialise creates per workspace so parallel requests cannot pass the plan limit together
      await db.query('SELECT 1 FROM workspaces WHERE id = $1 FOR UPDATE', [ws.id]);
      assertWithinLimit(await workspaceEntitlements(db, ws.id), 'maxActiveRenewals', await usage.activeRenewals(db, ws.id));
      const client = (await db.query('SELECT id, status FROM clients WHERE id = $1 AND workspace_id = $2', [d.clientId, ws.id])).rows[0];
      if (!client) throw badRequest('Unknown client');
      if (client.status !== 'active') throw conflict('This client is inactive. Make it active before adding services.');
      await assertCategory(db, ws, d.categoryId);
      await assertResponsible(db, ws, d.responsibleUserId);
      await assertContact(db, ws, d.clientId, d.clientContactId);
      const s = (await db.query(
        `INSERT INTO client_services(workspace_id, client_id, name, category_id, description, provider, domain_name, reference_enc, purchase_date,
           start_date, current_expiry_date, renewal_period, custom_interval_months, renewal_amount, currency, tax_amount, responsible_user_id,
           client_contact_id, client_notification_emails, internal_notification_emails, auto_renewal, notes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23) RETURNING *`,
        [ws.id, d.clientId, d.name, d.categoryId ?? null, d.description ?? null, d.provider ?? null, d.domainName ?? null,
          d.reference ? encryptSecret(d.reference) : null, d.purchaseDate ?? null, d.startDate, d.expiryDate, d.renewalPeriod,
          d.customIntervalMonths ?? null, d.amount, (d.currency ?? ws.currency), d.taxAmount ?? '0', d.responsibleUserId ?? null,
          d.clientContactId ?? null, d.clientNotificationEmails ?? [], d.internalNotificationEmails ?? [], d.autoRenewal ?? false,
          d.notes ?? null, user.id],
      )).rows[0];
      const term = (await db.query(
        `INSERT INTO service_renewals(workspace_id, client_id, service_id, term_no, period_start, period_end, amount, tax_amount, currency, created_by)
         VALUES ($1,$2,$3,1,$4,$5,$6,$7,$8,$9) RETURNING id`,
        [ws.id, s.client_id, s.id, s.start_date, s.current_expiry_date, s.renewal_amount, s.tax_amount, s.currency, user.id],
      )).rows[0];
      await scheduleForTerm(db, term.id);
      await logActivity(db, { workspaceId: ws.id, clientId: s.client_id, serviceId: s.id, termId: term.id, actorId: user.id, action: 'service.created', details: { name: s.name, expiryDate: s.current_expiry_date } });
      return getOne(ws, s.id, db);
    });
  } catch (e) { throw dupService(e); }
}

const COLS = {
  name: 'name', categoryId: 'category_id', description: 'description', provider: 'provider', domainName: 'domain_name',
  purchaseDate: 'purchase_date', startDate: 'start_date', renewalPeriod: 'renewal_period', customIntervalMonths: 'custom_interval_months',
  amount: 'renewal_amount', currency: 'currency', taxAmount: 'tax_amount', responsibleUserId: 'responsible_user_id',
  clientContactId: 'client_contact_id', clientNotificationEmails: 'client_notification_emails',
  internalNotificationEmails: 'internal_notification_emails', autoRenewal: 'auto_renewal', notes: 'notes',
};

export async function update(ws, user, id, patch, ip) {
  try {
    return await withTx(async (db) => {
      const cur = (await db.query('SELECT * FROM client_services WHERE id = $1 AND workspace_id = $2 FOR UPDATE', [id, ws.id])).rows[0];
      if (!cur) throw notFound('Service not found');
      if (cur.status === 'cancelled') throw conflict('Cancelled services cannot be edited. Reactivate the service first.');
      if (patch.categoryId !== undefined) await assertCategory(db, ws, patch.categoryId);
      if (patch.responsibleUserId !== undefined) await assertResponsible(db, ws, patch.responsibleUserId);
      if (patch.clientContactId !== undefined) await assertContact(db, ws, cur.client_id, patch.clientContactId);
      const merged = {
        renewalPeriod: cur.renewal_period, customIntervalMonths: cur.custom_interval_months, startDate: cur.start_date,
        expiryDate: cur.current_expiry_date, ...patch,
      };
      if ((merged.renewalPeriod === 'custom') !== (merged.customIntervalMonths != null)) throw badRequest('Custom months are needed for a custom period, and only then');
      if (merged.expiryDate < merged.startDate) throw badRequest('The expiry date cannot be before the start date');

      const sets = [];
      const params = [id, ws.id];
      const set = (col, v) => { params.push(v); sets.push(`${col} = $${params.length}`); };
      for (const k of Object.keys(COLS)) if (patch[k] !== undefined) set(COLS[k], patch[k]);
      if (patch.reference !== undefined) set('reference_enc', patch.reference ? encryptSecret(patch.reference) : null);
      if (patch.expiryDate !== undefined) set('current_expiry_date', patch.expiryDate);
      if (patch.renewalPeriod !== undefined && patch.renewalPeriod !== 'custom' && patch.customIntervalMonths === undefined) set('custom_interval_months', null);
      if (!sets.length) return getOne(ws, id, db);
      await db.query(`UPDATE client_services SET ${sets.join(', ')} WHERE id = $1 AND workspace_id = $2`, params);

      const term = (await db.query(`SELECT * FROM service_renewals WHERE service_id = $1 AND status = 'current' FOR UPDATE`, [id])).rows[0];
      if (term) {
        // a date correction moves the current term; every change is recorded
        if (patch.expiryDate !== undefined && patch.expiryDate !== cur.current_expiry_date) {
          if (patch.expiryDate < term.period_start) throw badRequest('The expiry date cannot be before this term started');
          await db.query('UPDATE service_renewals SET period_end = $2 WHERE id = $1', [term.id, patch.expiryDate]);
          await logActivity(db, { workspaceId: ws.id, clientId: cur.client_id, serviceId: id, termId: term.id, actorId: user.id, action: 'service.expiry_changed', details: { from: cur.current_expiry_date, to: patch.expiryDate } });
        }
        // the price entered here is the price of the NEXT renewal; a term that already has payments keeps what was charged
        if (['amount', 'taxAmount', 'currency'].some((k) => patch[k] !== undefined)) {
          const paid = (await db.query('SELECT 1 FROM renewal_payments WHERE service_renewal_id = $1 LIMIT 1', [term.id])).rowCount;
          if (!paid) {
            await db.query('UPDATE service_renewals SET amount = COALESCE($2, amount), tax_amount = COALESCE($3, tax_amount), currency = COALESCE($4, currency) WHERE id = $1',
              [term.id, patch.amount ?? null, patch.taxAmount ?? null, patch.currency ?? null]);
          }
          await logActivity(db, { workspaceId: ws.id, clientId: cur.client_id, serviceId: id, termId: term.id, actorId: user.id, action: 'service.amount_changed', details: { amount: patch.amount, taxAmount: patch.taxAmount, currency: patch.currency } });
        }
      }
      const fields = Object.keys(patch).filter((k) => !['expiryDate', 'amount', 'taxAmount', 'currency'].includes(k));
      if (fields.length) await logActivity(db, { workspaceId: ws.id, clientId: cur.client_id, serviceId: id, actorId: user.id, action: 'service.updated', details: { fields: fields.map((f) => (f === 'reference' ? 'reference (value not logged)' : f)) } });
      await replanService(db, id);
      return getOne(ws, id, db);
    });
  } catch (e) { throw dupService(e); }
}

async function lockService(db, ws, id) {
  const s = (await db.query('SELECT * FROM client_services WHERE id = $1 AND workspace_id = $2 FOR UPDATE', [id, ws.id])).rows[0];
  if (!s) throw notFound('Service not found');
  return s;
}

export async function cancel(ws, user, id, ip) {
  return withTx(async (db) => {
    const s = await lockService(db, ws, id);
    if (s.status === 'cancelled') return getOne(ws, id, db);
    const t = (await db.query(`SELECT id FROM service_renewals WHERE service_id = $1 AND status = 'current'`, [id])).rows[0];
    await db.query(`UPDATE client_services SET status = 'cancelled' WHERE id = $1`, [id]);
    if (t) {
      await db.query(`UPDATE service_renewals SET status = 'cancelled' WHERE id = $1`, [t.id]);
      await cancelPendingForTerm(db, t.id);
      await dismissTermAlerts(db, t.id);
    }
    await logActivity(db, { workspaceId: ws.id, clientId: s.client_id, serviceId: id, termId: t?.id, actorId: user.id, action: 'service.cancelled' });
    return getOne(ws, id, db);
  });
}

export async function reactivate(ws, user, id) {
  try {
    return await withTx(async (db) => {
      const s = await lockService(db, ws, id);
      if (s.status !== 'cancelled') throw conflict('This service is not cancelled');
      const t = (await db.query(`SELECT id FROM service_renewals WHERE service_id = $1 AND status = 'cancelled' ORDER BY term_no DESC LIMIT 1`, [id])).rows[0];
      await db.query(`UPDATE client_services SET status = 'active' WHERE id = $1`, [id]);
      if (t) { await db.query(`UPDATE service_renewals SET status = 'current' WHERE id = $1`, [t.id]); await scheduleForTerm(db, t.id); }
      await logActivity(db, { workspaceId: ws.id, clientId: s.client_id, serviceId: id, termId: t?.id, actorId: user.id, action: 'service.reactivated' });
      return getOne(ws, id, db);
    });
  } catch (e) { throw dupService(e); }
}

/** "The client agreed to renew, payment is awaited." Only a label for staff; reminders carry on. */
export async function setPending(ws, user, id, pending) {
  return withTx(async (db) => {
    const s = await lockService(db, ws, id);
    if (s.status === 'cancelled') throw conflict('This service is cancelled');
    const next = pending ? 'renewal_pending' : 'active';
    if (s.status !== next) {
      await db.query('UPDATE client_services SET status = $2 WHERE id = $1', [id, next]);
      await logActivity(db, { workspaceId: ws.id, clientId: s.client_id, serviceId: id, actorId: user.id, action: 'service.status_changed', details: { from: s.status, to: next } });
    }
    return getOne(ws, id, db);
  });
}

/** The stored reference is never in a list or detail response; reading it is a deliberate, logged action. */
export async function revealReference(ws, user, id) {
  const s = (await query('SELECT reference_enc, client_id FROM client_services WHERE id = $1 AND workspace_id = $2', [id, ws.id])).rows[0];
  if (!s) throw notFound('Service not found');
  await logActivity({ query }, { workspaceId: ws.id, clientId: s.client_id, serviceId: id, actorId: user.id, action: 'service.reference_viewed' });
  if (!s.reference_enc) return { reference: null };
  const value = decryptSecret(s.reference_enc);
  if (value == null) throw conflict('The saved reference cannot be read with the current encryption key');
  return { reference: value };
}

export const resend = (ws, user, id, audience) => withTx(async (db) => {
  const s = await lockService(db, ws, id);
  const out = await queueManual(db, { workspaceId: ws.id, serviceId: id, audience, userId: user.id });
  await logActivity(db, { workspaceId: ws.id, clientId: s.client_id, serviceId: id, actorId: user.id, action: 'reminder.resent', details: { audience, queued: out.queued } });
  return out;
});

// ------------------------------------------------------------------ payments
export const paymentDto = (r) => ({
  id: r.id, number: r.seq_no, clientId: r.client_id, clientName: r.company_name, serviceId: r.service_id, serviceName: r.service_name,
  termId: r.service_renewal_id, termNo: r.term_no, paymentDate: r.payment_date, amount: r.amount, currency: r.currency, method: r.method,
  transactionRef: r.transaction_ref, invoiceNumber: r.invoice_number, status: r.status, notes: r.notes, recordedBy: r.recorded_by,
  recordedByName: r.recorded_name ?? null, createdAt: r.created_at,
});

const PAID_STATES = ['paid', 'partially_paid'];

/** A term can never collect more than it costs, "Paid" must settle it, and "Partially paid" must leave a balance. */
async function assertCollected(db, term, status, amount, excludeId = null) {
  if (!PAID_STATES.includes(status)) return;
  const have = (await db.query(
    `SELECT COALESCE(SUM(amount), 0) AS s FROM renewal_payments WHERE service_renewal_id = $1 AND status IN ('paid','partially_paid') AND ($2::uuid IS NULL OR id <> $2)`,
    [term.id, excludeId])).rows[0].s;
  const after = cents(have) + cents(amount);
  const total = cents(term.total_amount);
  if (after > total) throw badRequest(`This would collect more than the renewal total (${term.total_amount} ${term.currency}). Already collected: ${have}.`);
  if (status === 'paid' && after < total) throw badRequest(`The amount does not cover the renewal total (${term.total_amount} ${term.currency}). Choose "Partially paid" for a part payment.`);
  if (status === 'partially_paid' && after >= total) throw badRequest('This payment settles the renewal in full. Choose "Paid".');
  if (status === 'partially_paid' && cents(amount) === 0) throw badRequest('A part payment needs an amount');
}

async function insertPayment(db, ws, user, term, p) {
  if (p.currency && p.currency !== term.currency) throw badRequest(`Payments for this renewal are in ${term.currency}`);
  await assertCollected(db, term, p.status, p.amount);
  const r = (await db.query(
    `INSERT INTO renewal_payments(workspace_id, client_id, service_id, service_renewal_id, payment_date, amount, currency, method,
       transaction_ref, invoice_number, status, notes, recorded_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
    [ws.id, term.client_id, term.service_id, term.id, p.paymentDate, p.amount, term.currency, p.method, p.transactionRef ?? null,
      p.invoiceNumber ?? null, p.status, p.notes ?? null, user.id])).rows[0];
  await logActivity(db, { workspaceId: ws.id, clientId: term.client_id, serviceId: term.service_id, termId: term.id, actorId: user.id, action: 'payment.recorded',
    details: { paymentId: r.id, amount: r.amount, currency: r.currency, status: r.status, method: r.method } });
  return r;
}

async function lockTerm(db, ws, termId) {
  const t = (await db.query('SELECT * FROM service_renewals WHERE id = $1 AND workspace_id = $2 FOR UPDATE', [termId, ws.id])).rows[0];
  if (!t) throw notFound('Renewal not found');
  return t;
}

/** Records a payment against any term (a balance paid later, a refund, a failed attempt). */
export async function recordPayment(ws, user, termId, p) {
  return withTx(async (db) => {
    const term = await lockTerm(db, ws, termId);
    const r = await insertPayment(db, ws, user, term, p);
    return paymentDto({ ...r, term_no: term.term_no });
  });
}

export async function updatePayment(ws, user, paymentId, patch) {
  return withTx(async (db) => {
    const cur = (await db.query('SELECT * FROM renewal_payments WHERE id = $1 AND workspace_id = $2 FOR UPDATE', [paymentId, ws.id])).rows[0];
    if (!cur) throw notFound('Payment not found');
    const term = await lockTerm(db, ws, cur.service_renewal_id);
    const status = patch.status ?? cur.status;
    if (patch.status && patch.status !== cur.status) await assertCollected(db, term, status, cur.amount, cur.id);
    const r = (await db.query(
      `UPDATE renewal_payments SET status = $2, notes = COALESCE($3, notes), transaction_ref = COALESCE($4, transaction_ref),
              invoice_number = COALESCE($5, invoice_number) WHERE id = $1 RETURNING *`,
      [paymentId, status, patch.notes ?? null, patch.transactionRef ?? null, patch.invoiceNumber ?? null])).rows[0];
    await logActivity(db, { workspaceId: ws.id, clientId: cur.client_id, serviceId: cur.service_id, termId: cur.service_renewal_id, actorId: user.id, action: 'payment.updated',
      details: { paymentId, from: cur.status, to: r.status } });
    return paymentDto({ ...r, term_no: term.term_no });
  });
}

const PAY_BASE = `SELECT p.*, c.company_name, s.name AS service_name, t.term_no, u.full_name AS recorded_name
    FROM renewal_payments p JOIN clients c ON c.id = p.client_id JOIN client_services s ON s.id = p.service_id
    JOIN service_renewals t ON t.id = p.service_renewal_id LEFT JOIN users u ON u.id = p.recorded_by
   WHERE p.workspace_id = $1`;

const PAY_SORTS = { date: 'payment_date', amount: 'amount', created: 'created_at', client: 'lower(company_name)', number: 'seq_no' };

export async function listPayments(ws, f) {
  const params = [ws.id];
  const where = [];
  const add = (sql, v) => { params.push(v); where.push(sql.replaceAll('?', `$${params.length}`)); };
  if (f.q) { params.push(likePattern(f.q)); const n = params.length; where.push(`(transaction_ref ILIKE $${n} OR invoice_number ILIKE $${n} OR company_name ILIKE $${n} OR service_name ILIKE $${n})`); }
  if (f.clientId) add('client_id = ?', f.clientId);
  if (f.serviceId) add('service_id = ?', f.serviceId);
  if (f.status) add('status = ?', f.status);
  if (f.method) add('method = ?', f.method);
  if (f.from) add('payment_date >= ?', f.from);
  if (f.to) add('payment_date <= ?', f.to);
  const filter = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const sql = `SELECT *, COUNT(*) OVER() AS total FROM (${PAY_BASE}) x ${filter}
     ORDER BY ${PAY_SORTS[f.sort]} ${f.order === 'asc' ? 'ASC' : 'DESC'}, seq_no DESC`;
  const { rows, meta } = await pageRows(sql, params, f);
  // totals cover every matching row, not just this page
  const totals = (await query(
    `SELECT currency, SUM(amount) FILTER (WHERE status IN ('paid','partially_paid')) AS collected FROM (${PAY_BASE}) x ${filter} GROUP BY currency ORDER BY currency`, params)).rows;
  return { items: rows.map(paymentDto), meta, totals: totals.map((t) => ({ currency: t.currency, amount: t.collected ?? '0.00' })) };
}

// --------------------------------------------------------------- renewal terms
export const termDto = (r) => {
  const total = cents(r.total_amount);
  const got = cents(r.collected ?? 0);
  return {
    id: r.id, number: r.seq_no, serviceId: r.service_id, serviceName: r.service_name, clientId: r.client_id, clientName: r.company_name,
    termNo: r.term_no, periodStart: r.period_start, periodEnd: r.period_end, amount: r.amount, taxAmount: r.tax_amount,
    totalAmount: r.total_amount, currency: r.currency, status: r.status, renewedAt: r.renewed_at, createdAt: r.created_at,
    collected: r.collected ?? '0.00', balance: (total - got) / 100,
    paymentStatus: got === 0 && total > 0 ? 'unpaid' : got >= total ? 'paid' : 'partial', payments: Number(r.payments ?? 0),
  };
};

const TERM_SELECT = `SELECT t.*, s.name AS service_name, c.company_name, COALESCE(pay.collected, 0) AS collected, COALESCE(pay.n, 0) AS payments
  FROM service_renewals t JOIN client_services s ON s.id = t.service_id JOIN clients c ON c.id = t.client_id
  LEFT JOIN LATERAL (SELECT SUM(p.amount) FILTER (WHERE p.status IN ('paid','partially_paid')) AS collected, count(*) AS n
                       FROM renewal_payments p WHERE p.service_renewal_id = t.id) pay ON true
 WHERE t.workspace_id = $1`;

const TERM_SORTS = { start: 'period_start', end: 'period_end', amount: 'total_amount', client: 'lower(company_name)', number: 'seq_no' };

export async function listTerms(ws, f) {
  const params = [ws.id];
  const where = [];
  const add = (sql, v) => { params.push(v); where.push(sql.replaceAll('?', `$${params.length}`)); };
  if (f.q) { params.push(likePattern(f.q)); const n = params.length; where.push(`(service_name ILIKE $${n} OR company_name ILIKE $${n})`); }
  if (f.clientId) add('client_id = ?', f.clientId);
  if (f.serviceId) add('service_id = ?', f.serviceId);
  if (f.status) add('status = ?', f.status);
  const sql = `SELECT *, COUNT(*) OVER() AS total FROM (${TERM_SELECT}) x ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
     ORDER BY ${TERM_SORTS[f.sort]} ${f.order === 'asc' ? 'ASC' : 'DESC'}, service_name, term_no DESC`;
  const { rows, meta } = await pageRows(sql, params, f);
  return { items: rows.map(termDto), meta };
}

export async function serviceHistory(ws, serviceId) {
  const { rows } = await query(`${TERM_SELECT} AND t.service_id = $2 ORDER BY t.term_no DESC`, [ws.id, serviceId]);
  if (!rows.length) {
    const exists = (await query('SELECT 1 FROM client_services WHERE id = $1 AND workspace_id = $2', [serviceId, ws.id])).rowCount;
    if (!exists) throw notFound('Service not found');
  }
  const terms = rows.map(termDto);
  const pays = await query(
    `SELECT p.*, c.company_name, s.name AS service_name, t.term_no, u.full_name AS recorded_name
       FROM renewal_payments p JOIN clients c ON c.id = p.client_id JOIN client_services s ON s.id = p.service_id
       JOIN service_renewals t ON t.id = p.service_renewal_id LEFT JOIN users u ON u.id = p.recorded_by
      WHERE p.service_id = $1 AND p.workspace_id = $2 ORDER BY p.payment_date DESC, p.seq_no DESC`, [serviceId, ws.id]);
  return { terms, payments: pays.rows.map(paymentDto) };
}

// --------------------------------------------------------------------- renew
/**
 * Staff confirm the client has paid. In ONE transaction: the current term is closed (kept as history), the next term is
 * created, the service moves to the new expiry date, the payment is recorded and the next reminders are planned.
 * `expectedExpiryDate` makes a double click or a stale screen harmless: if the service was already renewed, nothing happens.
 */
export async function renew(ws, user, id, d, ip) {
  return withTx(async (db) => {
    const s = await lockService(db, ws, id);
    if (s.status === 'cancelled') throw conflict('This service is cancelled. Reactivate it before renewing.');
    if (d.expectedExpiryDate && d.expectedExpiryDate !== s.current_expiry_date) {
      throw conflict(`This service has changed since you opened it (it now expires on ${s.current_expiry_date}). Reload and check before renewing.`);
    }
    const cur = (await db.query(`SELECT * FROM service_renewals WHERE service_id = $1 AND status = 'current' FOR UPDATE`, [id])).rows[0];
    if (!cur) throw conflict('This service has no open renewal term');
    const months = intervalMonths(s.renewal_period, s.custom_interval_months);
    const start = d.startDate ?? s.current_expiry_date;
    const end = d.newExpiryDate ?? addMonths(start, months);
    if (end <= start) throw badRequest('The new expiry date must be after the new term starts');
    if (start < cur.period_start) throw badRequest('The new term cannot start before the current one');
    const amount = d.amount ?? s.renewal_amount;
    const tax = d.taxAmount ?? s.tax_amount;

    await db.query(`UPDATE service_renewals SET status = 'renewed', renewed_at = now() WHERE id = $1`, [cur.id]);
    const term = (await db.query(
      `INSERT INTO service_renewals(workspace_id, client_id, service_id, term_no, period_start, period_end, amount, tax_amount, currency, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
      [ws.id, s.client_id, id, cur.term_no + 1, start, end, amount, tax, s.currency, user.id])).rows[0];
    await db.query(`UPDATE client_services SET current_expiry_date = $2, renewal_amount = $3, tax_amount = $4, status = 'active' WHERE id = $1`, [id, end, amount, tax]);

    const pay = await insertPayment(db, ws, user, term, d.payment);
    await cancelPendingForTerm(db, cur.id);
    await dismissTermAlerts(db, cur.id);
    await scheduleForTerm(db, term.id);
    await logActivity(db, { workspaceId: ws.id, clientId: s.client_id, serviceId: id, termId: term.id, actorId: user.id, action: 'service.renewed',
      details: { termNo: term.term_no, previousExpiry: cur.period_end, newStart: start, newExpiry: end, amount, taxAmount: tax, paymentId: pay.id } });
    return { service: await getOne(ws, id, db), term: termDto({ ...term, service_name: s.name, collected: PAID_STATES.includes(pay.status) ? pay.amount : '0.00', payments: 1 }), payment: paymentDto({ ...pay, term_no: term.term_no }) };
  });
}

// ---------------------------------------------------------------- categories
export const categoryDto = (r) => ({ id: r.id, number: r.display_no, name: r.name, isSystem: r.workspace_id === null, isActive: r.is_active, services: Number(r.services ?? 0) });

export async function listCategories(ws, { includeInactive = false } = {}) {
  const { rows } = await query(
    `SELECT *, (SELECT count(*) FROM client_services s WHERE s.category_id = x.id AND s.workspace_id = $1) AS services FROM (
       SELECT c.*, row_number() OVER (ORDER BY c.workspace_id IS NULL DESC, c.seq_no, c.name) AS display_no
         FROM service_categories c WHERE c.workspace_id = $1 OR c.workspace_id IS NULL) x
      WHERE ($2 OR is_active) ORDER BY display_no`, [ws.id, includeInactive]);
  return rows.map(categoryDto);
}

const catClash = (e) => (e.code === '23505' ? conflict('A service category with this name already exists') : e);

export async function createCategory(ws, user, name) {
  try {
    const clash = await query(`SELECT 1 FROM service_categories WHERE lower(name) = lower($2) AND (workspace_id = $1 OR workspace_id IS NULL)`, [ws.id, name]);
    if (clash.rowCount) throw conflict('A service category with this name already exists');
    const r = (await query('INSERT INTO service_categories(workspace_id, name) VALUES ($1,$2) RETURNING *', [ws.id, name])).rows[0];
    await logActivity({ query }, { workspaceId: ws.id, actorId: user.id, action: 'service_category.created', details: { name } });
    return { id: r.id, name: r.name, isSystem: false, isActive: true };
  } catch (e) { throw catClash(e); }
}

export async function updateCategory(ws, user, id, patch) {
  try {
    const { rows } = await query(
      `UPDATE service_categories SET name = COALESCE($3, name), is_active = COALESCE($4, is_active) WHERE id = $1 AND workspace_id = $2 RETURNING *`,
      [id, ws.id, patch.name ?? null, patch.isActive ?? null]);
    if (!rows[0]) throw notFound('Category not found (default categories cannot be changed here)');
    await logActivity({ query }, { workspaceId: ws.id, actorId: user.id, action: 'service_category.updated', details: { id, ...patch } });
    return { id: rows[0].id, name: rows[0].name, isSystem: false, isActive: rows[0].is_active };
  } catch (e) { throw catClash(e); }
}

export async function removeCategory(ws, user, id) {
  const used = (await query('SELECT 1 FROM client_services WHERE category_id = $1 AND workspace_id = $2 LIMIT 1', [id, ws.id])).rowCount;
  const sql = used
    ? 'UPDATE service_categories SET is_active = false WHERE id = $1 AND workspace_id = $2 RETURNING id'
    : 'DELETE FROM service_categories WHERE id = $1 AND workspace_id = $2 RETURNING id';
  const { rowCount } = await query(sql, [id, ws.id]);
  if (!rowCount) throw notFound('Category not found (default categories cannot be removed here)');
  await logActivity({ query }, { workspaceId: ws.id, actorId: user.id, action: 'service_category.removed', details: { id, deactivated: !!used } });
  return { removed: true, deactivated: !!used };
}

