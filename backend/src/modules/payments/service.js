import fs from 'node:fs/promises';
import path from 'node:path';
import { query, withTx } from '../../config/db.js';
import { env } from '../../config/env.js';
import { badRequest, conflict, forbidden, notFound } from '../../utils/errors.js';
import { audit } from '../../services/audit.js';
import { likePattern, orderBy, pageRows } from '../../utils/pagination.js';

export const PAYMENT_SORTS = { id: 'p.id', date: 'p.payment_date', amount: 'p.amount', renewal: 'lower(r.name)', created: 'p.created_at' };

export const paymentDto = (p) => ({
  id: p.id, number: p.seq_no, workspaceId: p.workspace_id, renewalId: p.renewal_id, renewalPeriodId: p.renewal_period_id,
  renewalName: p.renewal_name ?? undefined, amount: p.amount, currency: p.currency, paymentDate: p.payment_date,
  method: p.method, transactionRef: p.transaction_ref, hasReceipt: !!p.receipt_path, notes: p.notes,
  status: p.status, correctsPaymentId: p.corrects_payment_id, recordedBy: p.recorded_by, createdAt: p.created_at,
});

/**
 * Inserts a confirmed external payment. The period must belong to the same renewal AND workspace;
 * composite foreign keys enforce this again at the database level.
 */
export async function insertPayment(db, ws, user, d) {
  const per = (await db.query(
    `SELECT id, status, currency FROM renewal_periods WHERE id = $1 AND renewal_id = $2 AND workspace_id = $3`,
    [d.periodId, d.renewalId, ws.id],
  )).rows[0];
  if (!per) throw badRequest('Renewal period not found for this renewal');
  if (per.status === 'cancelled') throw conflict('Cannot record a payment against a cancelled period');
  const { rows } = await db.query(
    `INSERT INTO payments(workspace_id, renewal_id, renewal_period_id, amount, currency, payment_date, method,
       transaction_ref, notes, corrects_payment_id, recorded_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
    [ws.id, d.renewalId, d.periodId, d.amount, d.currency ?? per.currency, d.paymentDate, d.method,
      d.transactionRef ?? null, d.notes ?? null, d.correctsPaymentId ?? null, user.id],
  );
  return paymentDto(rows[0]);
}

async function assertRenewalAccess(db, ws, user, renewalId) {
  const r = (await db.query('SELECT assigned_user_id FROM renewals WHERE id = $1 AND workspace_id = $2', [renewalId, ws.id])).rows[0];
  if (!r) throw notFound('Renewal not found');
  if (ws.assigneeOnly && r.assigned_user_id !== user.id) throw forbidden();
}

export async function record(ws, user, renewalId, d, ip) {
  return withTx(async (db) => {
    await assertRenewalAccess(db, ws, user, renewalId);
    let periodId = d.periodId;
    if (!periodId) {
      // default: the open period, else the most recently completed one
      periodId = (await db.query(
        `SELECT id FROM renewal_periods WHERE renewal_id = $1 AND workspace_id = $2 AND status IN ('current','completed')
          ORDER BY (status = 'current') DESC, period_start DESC LIMIT 1`,
        [renewalId, ws.id],
      )).rows[0]?.id;
      if (!periodId) throw conflict('No period available for this payment');
    }
    const p = await insertPayment(db, ws, user, { ...d, renewalId, periodId });
    await audit(db, { workspaceId: ws.id, actorId: user.id, action: 'payment.recorded', entityType: 'payment', entityId: p.id, metadata: { amount: p.amount, currency: p.currency }, ip });
    return p;
  });
}

export async function getOne(ws, id) {
  const { rows } = await query(
    `SELECT p.*, r.name AS renewal_name FROM payments p JOIN renewals r ON r.id = p.renewal_id
      WHERE p.id = $1 AND p.workspace_id = $2`,
    [id, ws.id],
  );
  if (!rows[0]) throw notFound('Payment not found');
  return paymentDto(rows[0]);
}

export async function list(ws, f) {
  const params = [ws.id];
  const where = ['p.workspace_id = $1'];
  const add = (sql, v) => { params.push(v); where.push(sql.replace('?', `$${params.length}`)); };
  if (f.renewalId) add('p.renewal_id = ?', f.renewalId);
  if (f.from) add('p.payment_date >= ?', f.from);
  if (f.to) add('p.payment_date <= ?', f.to);
  if (f.method) add('p.method = ?', f.method);
  if (f.currency) add('p.currency = ?', f.currency);
  if (f.q) { params.push(likePattern(f.q)); where.push(`(r.name ILIKE $${params.length} OR p.transaction_ref ILIKE $${params.length})`); }
  if (!f.includeVoided) where.push(`p.status = 'confirmed'`);
  const whereSql = where.join(' AND ');
  const order = f.sort ? orderBy(PAYMENT_SORTS, f, { key: 'date', order: 'desc' }, 'p.created_at DESC, p.id') : 'ORDER BY p.payment_date DESC, p.created_at DESC, p.id';
  const { rows, meta } = await pageRows(
    `SELECT p.*, r.name AS renewal_name, COUNT(*) OVER() AS total
       FROM payments p JOIN renewals r ON r.id = p.renewal_id WHERE ${whereSql} ${order}`,
    params, f,
  );
  // totals are per currency (never mixed) and cover all matching confirmed rows, not just this page
  const totals = (await query(
    `SELECT p.currency, SUM(p.amount) AS total, COUNT(*) AS count FROM payments p JOIN renewals r ON r.id = p.renewal_id
      WHERE ${whereSql} AND p.status = 'confirmed' GROUP BY p.currency ORDER BY p.currency`,
    params,
  )).rows.map((t) => ({ currency: t.currency, total: t.total, count: Number(t.count) }));
  return { items: rows.map(paymentDto), totals, meta };
}

/** Audited correction: the original is voided and a replacement linked to it is inserted. */
export async function correct(ws, user, paymentId, d, ip) {
  return withTx(async (db) => {
    const old = (await db.query('SELECT * FROM payments WHERE id = $1 AND workspace_id = $2 FOR UPDATE', [paymentId, ws.id])).rows[0];
    if (!old) throw notFound('Payment not found');
    await assertRenewalAccess(db, ws, user, old.renewal_id);
    if (old.status !== 'confirmed') throw conflict('This payment has already been voided or corrected');
    await db.query(`UPDATE payments SET status = 'voided' WHERE id = $1`, [paymentId]);
    const p = await insertPayment(db, ws, user, {
      renewalId: old.renewal_id, periodId: old.renewal_period_id, currency: old.currency, method: old.method,
      transactionRef: old.transaction_ref, notes: old.notes, amount: old.amount, paymentDate: old.payment_date,
      ...d, correctsPaymentId: paymentId,
    });
    if (old.receipt_path) await db.query('UPDATE payments SET receipt_path = $2 WHERE id = $1', [p.id, old.receipt_path]);
    await audit(db, {
      workspaceId: ws.id, actorId: user.id, action: 'payment.corrected', entityType: 'payment', entityId: p.id,
      metadata: { replaces: paymentId, reason: d.reason ?? null, before: { amount: old.amount, date: old.payment_date, method: old.method } }, ip,
    });
    return p;
  });
}

// ------------------------------------------------------------------ receipts
const SIGNATURES = [
  { mime: 'application/pdf', ext: 'pdf', test: (b) => b.subarray(0, 4).toString('latin1') === '%PDF' },
  { mime: 'image/png', ext: 'png', test: (b) => b.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])) },
  { mime: 'image/jpeg', ext: 'jpg', test: (b) => b.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])) },
];
const MIME_BY_EXT = Object.fromEntries(SIGNATURES.map((s) => [s.ext, s.mime]));
export const RECEIPT_TYPES = SIGNATURES.map((s) => s.mime);

export async function saveReceipt(ws, user, paymentId, buffer, ip) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) throw badRequest('Empty upload');
  const sig = SIGNATURES.find((s) => s.test(buffer));
  if (!sig) throw badRequest('Receipt must be a PDF, PNG or JPEG file');
  const pay = (await query('SELECT * FROM payments WHERE id = $1 AND workspace_id = $2', [paymentId, ws.id])).rows[0];
  if (!pay) throw notFound('Payment not found');
  await assertRenewalAccess({ query }, ws, user, pay.renewal_id);
  const rel = path.join(ws.id, `${paymentId}.${sig.ext}`);
  const abs = path.resolve(env.UPLOAD_DIR, rel);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, buffer);
  await query('UPDATE payments SET receipt_path = $2 WHERE id = $1', [paymentId, rel]);
  await audit(null, { workspaceId: ws.id, actorId: user.id, action: 'payment.receipt_attached', entityType: 'payment', entityId: paymentId, ip });
}

export async function readReceipt(ws, paymentId) {
  const pay = (await query('SELECT receipt_path FROM payments WHERE id = $1 AND workspace_id = $2', [paymentId, ws.id])).rows[0];
  if (!pay?.receipt_path) throw notFound('No receipt on file');
  const abs = path.resolve(env.UPLOAD_DIR, pay.receipt_path);
  if (!abs.startsWith(path.resolve(env.UPLOAD_DIR) + path.sep)) throw notFound('No receipt on file');
  const ext = path.extname(abs).slice(1);
  return { data: await fs.readFile(abs), mime: MIME_BY_EXT[ext] ?? 'application/octet-stream' };
}
