import { query, withTx } from '../../config/db.js';
import { assertWithinLimit, usage, workspaceEntitlements } from '../../services/entitlements.js';
import { badRequest, conflict, forbidden, notFound } from '../../utils/errors.js';
import { nextPeriod, todayIn } from '../../utils/dates.js';
import { audit } from '../../services/audit.js';
import { cancelPending, dismissReminders, enqueue, recipientsFor, scheduleForPeriod } from '../../services/reminders.js';
import { insertPayment } from '../payments/service.js';
import { pageRows } from '../../utils/pagination.js';

// Derived, date-based condition (kept separate from the persisted lifecycle status).
// 'renewed' = no open period (one-time item completed) or the next paid period has not started yet.
const COND = `CASE
  WHEN r.status <> 'active' THEN NULL
  WHEN cp.id IS NULL OR cp.period_start > $TODAY THEN 'renewed'
  WHEN r.expiry_date < $TODAY THEN 'expired'
  WHEN r.expiry_date = $TODAY THEN 'due_today'
  ELSE 'upcoming' END`;

export const renewalDto = (r) => ({
  id: r.id, number: r.seq_no, workspaceId: r.workspace_id, categoryId: r.category_id, categoryName: r.category_name ?? null,
  name: r.name, vendor: r.vendor, description: r.description, referenceNumber: r.reference_number,
  startDate: r.start_date, expiryDate: r.expiry_date, frequency: r.frequency,
  customIntervalMonths: r.custom_interval_months, expectedCost: r.expected_cost, currency: r.currency,
  autoRenew: r.auto_renew, assignedUserId: r.assigned_user_id, assignedUserName: r.assigned_name ?? null,
  ownerUserId: r.owner_user_id, contactName: r.contact_name, contactEmail: r.contact_email,
  contactPhone: r.contact_phone, notes: r.notes, status: r.status, condition: r.condition ?? null,
  currentPeriodId: r.current_period_id ?? null, createdBy: r.created_by, createdAt: r.created_at, updatedAt: r.updated_at,
});

const SELECT = `
  SELECT r.*, c.name AS category_name, u.full_name AS assigned_name, cp.id AS current_period_id,
         ${COND.replaceAll('$TODAY', '$2::date')} AS condition
    FROM renewals r
    LEFT JOIN categories c ON c.id = r.category_id
    LEFT JOIN users u ON u.id = r.assigned_user_id
    LEFT JOIN renewal_periods cp ON cp.renewal_id = r.id AND cp.status = 'current'`;

async function assertMember(db, workspaceId, userId, label) {
  if (!userId) return;
  const { rowCount } = await db.query(
    `SELECT 1 FROM workspace_members WHERE workspace_id = $1 AND user_id = $2 AND status = 'active'`,
    [workspaceId, userId],
  );
  if (!rowCount) throw badRequest(`${label} must be an active member of this workspace`);
}

async function assertCategory(db, workspaceId, categoryId) {
  if (!categoryId) return;
  const { rowCount } = await db.query(
    `SELECT 1 FROM categories WHERE id = $1 AND is_active AND (workspace_id = $2 OR workspace_id IS NULL)`,
    [categoryId, workspaceId],
  );
  if (!rowCount) throw badRequest('Unknown category');
}

export async function create(ws, user, d, ip) {
  return withTx(async (db) => {
    // serialise creates per workspace so parallel requests cannot pass the plan limit together
    await db.query('SELECT 1 FROM workspaces WHERE id = $1 FOR UPDATE', [ws.id]);
    assertWithinLimit(await workspaceEntitlements(db, ws.id), 'maxActiveRenewals', await usage.activeRenewals(db, ws.id));
    await assertCategory(db, ws.id, d.categoryId);
    await assertMember(db, ws.id, d.assignedUserId, 'Assigned employee');
    await assertMember(db, ws.id, d.ownerUserId, 'Responsible user');
    const currency = d.currency ?? ws.currency;
    const r = (await db.query(
      `INSERT INTO renewals(workspace_id, category_id, name, vendor, description, reference_number, start_date, expiry_date,
         frequency, custom_interval_months, expected_cost, currency, auto_renew, assigned_user_id, owner_user_id,
         contact_name, contact_email, contact_phone, notes, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) RETURNING *`,
      [ws.id, d.categoryId ?? null, d.name, d.vendor ?? null, d.description ?? null, d.referenceNumber ?? null, d.startDate,
        d.expiryDate, d.frequency, d.customIntervalMonths ?? null, d.expectedCost ?? '0', currency, d.autoRenew ?? false,
        d.assignedUserId ?? null, d.ownerUserId ?? null, d.contactName ?? null, d.contactEmail ?? null,
        d.contactPhone ?? null, d.notes ?? null, user.id],
    )).rows[0];
    const p = (await db.query(
      `INSERT INTO renewal_periods(renewal_id, workspace_id, period_start, period_end, cost, currency)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [r.id, ws.id, r.start_date, r.expiry_date, r.expected_cost, r.currency],
    )).rows[0];
    await scheduleForPeriod(db, p.id);
    await audit(db, { workspaceId: ws.id, actorId: user.id, action: 'renewal.created', entityType: 'renewal', entityId: r.id, ip });
    return getOne(ws, r.id, db);
  });
}

export async function getOne(ws, id, db = { query }) {
  const today = todayIn(ws.timezone);
  const { rows } = await db.query(`${SELECT} WHERE r.workspace_id = $1 AND r.id = $3`, [ws.id, today, id]);
  if (!rows[0]) throw notFound('Renewal not found');
  return renewalDto(rows[0]);
}

const SORTS = { expiry: 'expiry_date', name: 'lower(name)', cost: 'expected_cost', created: 'created_at' };

export async function list(ws, f) {
  const today = todayIn(ws.timezone);
  const params = [ws.id, today];
  const where = [];
  const add = (sql, v) => { params.push(v); where.push(sql.replace('?', `$${params.length}`)); };
  if (f.q) {
    params.push(`%${f.q.replace(/[%_\\]/g, '\\$&')}%`);
    const n = params.length;
    where.push(`(name ILIKE $${n} OR vendor ILIKE $${n} OR reference_number ILIKE $${n})`);
  }
  if (f.categoryId) add('category_id = ?', f.categoryId);
  if (f.assignedUserId) add('assigned_user_id = ?', f.assignedUserId);
  if (f.status) add('status = ?', f.status); else where.push(`status <> 'archived'`);
  if (f.condition) add('condition = ?', f.condition);
  if (f.expiryFrom) add('expiry_date >= ?', f.expiryFrom);
  if (f.expiryTo) add('expiry_date <= ?', f.expiryTo);
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const sql = `SELECT *, COUNT(*) OVER() AS total FROM (${SELECT} WHERE r.workspace_id = $1) x ${whereSql}
     ORDER BY ${SORTS[f.sort]} ${f.order === 'desc' ? 'DESC' : 'ASC'}, id`;
  const { rows, meta } = await pageRows(sql, params, f);
  return { items: rows.map(renewalDto), meta };
}

async function lockRenewal(db, ws, id) {
  const r = (await db.query('SELECT * FROM renewals WHERE id = $1 AND workspace_id = $2 FOR UPDATE', [id, ws.id])).rows[0];
  if (!r) throw notFound('Renewal not found');
  return r;
}

const COLS = {
  categoryId: 'category_id', name: 'name', vendor: 'vendor', description: 'description', referenceNumber: 'reference_number',
  startDate: 'start_date', expiryDate: 'expiry_date', frequency: 'frequency', customIntervalMonths: 'custom_interval_months',
  expectedCost: 'expected_cost', currency: 'currency', autoRenew: 'auto_renew', assignedUserId: 'assigned_user_id',
  ownerUserId: 'owner_user_id', contactName: 'contact_name', contactEmail: 'contact_email', contactPhone: 'contact_phone', notes: 'notes',
};

export async function update(ws, user, id, patch, ip) {
  return withTx(async (db) => {
    const cur = await lockRenewal(db, ws, id);
    if (cur.status !== 'active') throw conflict('Only active renewals can be edited');
    if (patch.categoryId !== undefined) await assertCategory(db, ws.id, patch.categoryId);
    if (patch.assignedUserId !== undefined) await assertMember(db, ws.id, patch.assignedUserId, 'Assigned employee');
    if (patch.ownerUserId !== undefined) await assertMember(db, ws.id, patch.ownerUserId, 'Responsible user');
    const merged = {
      startDate: cur.start_date, expiryDate: cur.expiry_date, frequency: cur.frequency,
      customIntervalMonths: cur.custom_interval_months, ...patch,
    };
    if (merged.expiryDate < merged.startDate) throw badRequest('Expiry date cannot be before the start date');
    if (merged.frequency === 'custom' && !merged.customIntervalMonths) throw badRequest('Custom frequency needs an interval in months');
    if (merged.frequency !== 'custom') patch.customIntervalMonths = null;
    const sets = [];
    const vals = [id, ws.id];
    for (const [k, col] of Object.entries(COLS)) {
      if (patch[k] === undefined && !(k === 'customIntervalMonths' && merged.frequency !== 'custom')) continue;
      vals.push(patch[k] ?? null);
      sets.push(`${col} = $${vals.length}`);
    }
    if (!sets.length) return getOne(ws, id, db);
    await db.query(`UPDATE renewals SET ${sets.join(', ')} WHERE id = $1 AND workspace_id = $2`, vals);
    // keep the open period in sync with edited dates/cost, then re-plan its reminders
    const after = (await db.query('SELECT * FROM renewals WHERE id = $1', [id])).rows[0];
    const per = (await db.query(`SELECT id FROM renewal_periods WHERE renewal_id = $1 AND status = 'current'`, [id])).rows[0];
    if (per) {
      await db.query(
        `UPDATE renewal_periods SET period_end = $2, cost = $3, currency = $4,
                period_start = LEAST(period_start, $2::date) WHERE id = $1`,
        [per.id, after.expiry_date, after.expected_cost, after.currency],
      );
      await cancelPending(db, { periodId: per.id });
      await scheduleForPeriod(db, per.id);
    }
    await audit(db, { workspaceId: ws.id, actorId: user.id, action: 'renewal.updated', entityType: 'renewal', entityId: id, metadata: { fields: Object.keys(patch) }, ip });
    return getOne(ws, id, db);
  });
}

async function setLifecycle(ws, user, id, status, ip) {
  return withTx(async (db) => {
    const cur = await lockRenewal(db, ws, id);
    if (cur.status === status) return getOne(ws, id, db);
    if (cur.status === 'archived') throw conflict('Archived renewals cannot change state');
    await db.query('UPDATE renewals SET status = $3 WHERE id = $1 AND workspace_id = $2', [id, ws.id, status]);
    if (status === 'cancelled') {
      await db.query(`UPDATE renewal_periods SET status = 'cancelled' WHERE renewal_id = $1 AND status = 'current'`, [id]);
    }
    await cancelPending(db, { renewalId: id });
    await dismissReminders(db, { renewalId: id });
    await audit(db, { workspaceId: ws.id, actorId: user.id, action: `renewal.${status}`, entityType: 'renewal', entityId: id, ip });
    return getOne(ws, id, db);
  });
}
export const cancel = (ws, user, id, ip) => setLifecycle(ws, user, id, 'cancelled', ip);
export const archive = (ws, user, id, ip) => setLifecycle(ws, user, id, 'archived', ip);

/**
 * Completes the current period, optionally records the payment, and opens the next period,
 * all in one transaction. The previous period is preserved as history.
 */
export async function complete(ws, user, id, input, ip) {
  return withTx(async (db) => {
    const r = await lockRenewal(db, ws, id);
    if (ws.assigneeOnly && r.assigned_user_id !== user.id) throw forbidden();
    if (r.status !== 'active') throw conflict('Only active renewals can be completed');
    const cur = (await db.query(
      `SELECT * FROM renewal_periods WHERE renewal_id = $1 AND workspace_id = $2 AND status = 'current' FOR UPDATE`,
      [id, ws.id],
    )).rows[0];
    if (!cur) throw conflict('This renewal has no open period to complete');

    await db.query(`UPDATE renewal_periods SET status = 'completed', completed_at = now() WHERE id = $1`, [cur.id]);
    let payment = null;
    if (input.payment) {
      payment = await insertPayment(db, ws, user, { renewalId: id, periodId: cur.id, currency: cur.currency, ...input.payment });
    }
    await cancelPending(db, { periodId: cur.id });
    await dismissReminders(db, { periodId: cur.id });

    const next = nextPeriod(cur.period_end, r.frequency, r.custom_interval_months);
    let nextId = null;
    if (next) {
      const cost = input.nextCost ?? r.expected_cost;
      nextId = (await db.query(
        `INSERT INTO renewal_periods(renewal_id, workspace_id, period_start, period_end, cost, currency)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
        [id, ws.id, next.start, next.end, cost, r.currency],
      )).rows[0].id;
      await db.query('UPDATE renewals SET expiry_date = $3, expected_cost = $4 WHERE id = $1 AND workspace_id = $2', [id, ws.id, next.end, cost]);
      await scheduleForPeriod(db, nextId);
    }
    for (const uid of await recipientsFor(db, r)) {
      await enqueue(db, {
        workspaceId: ws.id, userId: uid, renewalId: id, periodId: cur.id, kind: 'completion', channel: 'in_app',
        title: `${r.name} renewed`, body: next ? `Next period ends ${next.end}.` : 'Marked complete (one-time item).',
        link: `/renewals/${id}`, dedupeKey: `done:${cur.id}:${uid}:in_app`,
      });
    }
    await audit(db, {
      workspaceId: ws.id, actorId: user.id, action: 'renewal.completed', entityType: 'renewal', entityId: id,
      metadata: { periodId: cur.id, nextPeriodId: nextId, paymentId: payment?.id ?? null }, ip,
    });
    return { renewal: await getOne(ws, id, db), completedPeriodId: cur.id, nextPeriodId: nextId, payment };
  });
}

export async function listPeriods(ws, id) {
  await getOne(ws, id);
  const { rows } = await query(
    `SELECT p.*, COALESCE(SUM(pay.amount) FILTER (WHERE pay.status = 'confirmed'), 0) AS paid_total,
            COUNT(pay.id) FILTER (WHERE pay.status = 'confirmed') AS payment_count
       FROM renewal_periods p LEFT JOIN payments pay ON pay.renewal_period_id = p.id
      WHERE p.renewal_id = $1 AND p.workspace_id = $2 GROUP BY p.id ORDER BY p.period_start DESC`,
    [id, ws.id],
  );
  return rows.map((p) => ({
    id: p.id, number: p.seq_no, renewalId: p.renewal_id, periodStart: p.period_start, periodEnd: p.period_end, cost: p.cost,
    currency: p.currency, status: p.status, completedAt: p.completed_at, paidTotal: p.paid_total,
    paymentCount: Number(p.payment_count), createdAt: p.created_at,
  }));
}

export async function bulk(ws, user, { ids, action }, ip) {
  const done = [];
  for (const id of ids) {
    try {
      await (action === 'cancel' ? cancel : archive)(ws, user, id, ip);
      done.push(id);
    } catch (e) {
      if (e.status !== 404 && e.status !== 409) throw e;
    }
  }
  return { processed: done.length, skipped: ids.length - done.length };
}
