import crypto from 'node:crypto';
import { pool, query, withTx } from '../../config/db.js';
import { logger } from '../../utils/logger.js';
import { sha256 } from '../../utils/crypto.js';
import { AppError, badRequest, notFound } from '../../utils/errors.js';
import { formatMinor } from '../../utils/money.js';
import { audit } from '../../services/audit.js';
import { sendMail } from '../../services/mailer.js';
import * as tpl from '../../services/email-templates.js';
import { getProvider, safePaymentMethod, verifyCheckoutSignature, verifyWebhookSignature, webhookConfigured } from '../../services/razorpay.js';
import { billingSettings } from '../../services/entitlements.js';
import { createAccount, createVerificationToken } from '../auth/service.js';
import { INTERVAL_MONTHS, planSnapshot, publicQuote, quote } from './pricing.js';
import { expectedOf, isOpen, loadRegistration } from './registration.js';

const PAID_FINAL = new Set(['paid', 'refunded', 'partially_refunded']);

export function addMonthsUtc(date, n) {
  const d = new Date(date);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + n);
  d.setUTCDate(Math.min(day, new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()));
  return d;
}

export async function recordEvent(db, e) {
  const { rows } = await db.query(
    `INSERT INTO subscription_events(subscription_id, user_id, type, from_status, to_status, plan_id, transaction_id, period_start, period_end, metadata, dedupe_key)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (dedupe_key) DO NOTHING RETURNING id`,
    [e.subscriptionId ?? null, e.userId, e.type, e.from ?? null, e.to ?? null, e.planId ?? null, e.transactionId ?? null, e.periodStart ?? null, e.periodEnd ?? null, e.metadata ?? {}, e.dedupeKey ?? null],
  );
  return rows[0] ?? null;
}

// ------------------------------------------------------------------ creating orders

/** Reuses an unpaid order for the same price, otherwise creates one at the provider and records it. */
async function openOrder(db, { registration, user, q, type, subscriptionId }) {
  const provider = getProvider();
  const owner = registration ? { col: 'registration_id', id: registration.id } : { col: 'user_id', id: user.id };
  const reusable = (await db.query(
    `SELECT * FROM subscription_transactions WHERE ${owner.col} = $1 AND status IN ('created','pending','failed') AND provider_order_id IS NOT NULL
        AND price_id = $2 AND total_minor = $3 AND type = $4 ORDER BY created_at DESC LIMIT 1`,
    [owner.id, q.price.id, q.totalMinor, type],
  )).rows[0];
  let tx = reusable;
  if (!tx) {
    const id = crypto.randomUUID();
    const order = await provider.createOrder({
      amount: q.totalMinor, currency: q.currency, receipt: `tx_${id.replaceAll('-', '').slice(0, 24)}`,
      notes: { transactionId: id, purpose: type }, // no personal data is sent as notes
    });
    if (Number(order.amount) !== q.totalMinor || order.currency !== q.currency) throw new AppError(502, 'PAYMENT_PROVIDER_ERROR', 'The payment provider returned an unexpected order.');
    tx = (await db.query(
      `INSERT INTO subscription_transactions(id, type, registration_id, user_id, subscription_id, customer_email, customer_name, plan_id, plan_snapshot, price_id,
              country_code, currency_code, billing_interval, amount_minor, tax_minor, total_minor, tax_inclusive, provider_order_id, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,'created') RETURNING *`,
      [id, type, registration?.id ?? null, user?.id ?? null, subscriptionId ?? null, registration?.email ?? user.email, registration?.full_name ?? user.full_name,
        q.plan.id, planSnapshot(q.plan), q.price.id, q.market.country_code, q.currency, q.interval, q.amountMinor, q.taxMinor, q.totalMinor, q.taxInclusive, order.id],
    )).rows[0];
  }
  return {
    transactionId: tx.id, orderId: tx.provider_order_id, keyId: await provider.publicKeyId(), amount: Number(tx.total_minor), currency: tx.currency_code,
    description: `${q.plan.name} plan, ${q.interval === 'year' ? 'yearly' : 'monthly'}`,
    prefill: { name: registration?.full_name ?? user.full_name, email: registration?.email ?? user.email, contact: registration?.phone ?? user?.phone ?? undefined },
    quote: publicQuote(q),
  };
}

/** Step 2 of sign-up: the order is created from the stored, re-validated quote. */
export async function createRegistrationOrder({ registrationId, resumeToken, expectedTotalMinor, expectedCurrency }) {
  return withTx(async (db) => {
    const reg = await loadRegistration(db, registrationId, resumeToken, { lock: true });
    if (!isOpen(reg)) throw new AppError(409, 'REGISTRATION_CLOSED', reg.status === 'activated' ? 'This account is already active. Please sign in.' : 'This registration can no longer be paid. Please start again.');
    if (!reg.password_hash) throw new AppError(409, 'REGISTRATION_CLOSED', 'This registration expired. Please start again.');
    const plan = (await db.query('SELECT code FROM subscription_plans WHERE id = $1', [reg.plan_id])).rows[0];
    const q = await quote(db, { planCode: plan.code, interval: reg.billing_interval, country: reg.country_code, expected: expectedOf({ expectedTotalMinor, expectedCurrency }) });
    // the price may have changed since the quote was stored: never charge an amount the visitor has not seen
    if (q.price.id !== reg.price_id || q.totalMinor !== Number(reg.total_minor) || q.currency !== reg.currency_code) {
      throw new AppError(409, 'PRICE_CHANGED', 'The price changed. Please review the new amount before paying.', { quote: publicQuote(q) });
    }
    const settings = await billingSettings(db);
    await db.query(`UPDATE pending_registrations SET expires_at = GREATEST(expires_at, now() + make_interval(hours => $2)) WHERE id = $1`, [reg.id, settings.pendingRegistrationHours]);
    return openOrder(db, { registration: reg, q, type: 'initial' });
  });
}

/** Renew, change plan or restart as a signed-in customer. */
export async function createUserOrder(user, { planCode, interval, countryCode, expectedTotalMinor, expectedCurrency }) {
  return withTx(async (db) => {
    const sub = (await db.query('SELECT s.*, p.code AS plan_code FROM subscriptions s JOIN subscription_plans p ON p.id = s.plan_id WHERE s.user_id = $1 FOR UPDATE', [user.id])).rows[0];
    const q = await quote(db, { planCode, interval, country: countryCode ?? sub?.country_code, expected: expectedOf({ expectedTotalMinor, expectedCurrency }) });
    const type = sub && sub.billing_model !== 'complimentary' && sub.plan_id === q.plan.id ? 'renewal' : 'plan_change';
    const full = (await db.query('SELECT phone FROM users WHERE id = $1', [user.id])).rows[0];
    return openOrder(db, { user: { id: user.id, email: user.email, full_name: user.fullName, phone: full?.phone }, q, type, subscriptionId: sub?.id });
  });
}

// ------------------------------------------------------------------ settling a payment

async function applySubscription(db, tx, userId) {
  const now = new Date();
  const sub = (await db.query('SELECT * FROM subscriptions WHERE user_id = $1 FOR UPDATE', [userId])).rows[0];
  const months = INTERVAL_MONTHS[tx.billing_interval];
  // renewing the same paid plan before it ends extends the term; anything else starts a fresh term today
  const extend = sub && sub.billing_model === 'fixed_term' && sub.plan_id === tx.plan_id && sub.current_period_end && new Date(sub.current_period_end) > now && !['expired'].includes(sub.status);
  const start = extend ? new Date(sub.current_period_end) : now;
  const end = addMonthsUtc(start, months);
  const type = !sub ? 'activated' : sub.plan_id !== tx.plan_id ? 'plan_changed' : sub.billing_model === 'complimentary' ? 'plan_changed' : 'renewed';
  let row;
  if (sub) {
    row = (await db.query(
      `UPDATE subscriptions SET plan_id = $2, status = 'active', billing_model = 'fixed_term', billing_interval = $3, country_code = $4, currency_code = $5,
              amount_minor = $6, tax_minor = $7, total_minor = $8, current_period_start = $9, current_period_end = $10,
              cancel_at_period_end = false, cancelled_at = NULL, provider = 'razorpay' WHERE id = $1 RETURNING *`,
      [sub.id, tx.plan_id, tx.billing_interval, tx.country_code, tx.currency_code, tx.amount_minor, tx.tax_minor, tx.total_minor, start, end],
    )).rows[0];
  } else {
    row = (await db.query(
      `INSERT INTO subscriptions(user_id, plan_id, status, billing_model, billing_interval, country_code, currency_code, amount_minor, tax_minor, total_minor,
              current_period_start, current_period_end, provider)
       VALUES ($1,$2,'active','fixed_term',$3,$4,$5,$6,$7,$8,$9,$10,'razorpay') RETURNING *`,
      [userId, tx.plan_id, tx.billing_interval, tx.country_code, tx.currency_code, tx.amount_minor, tx.tax_minor, tx.total_minor, start, end],
    )).rows[0];
  }
  await recordEvent(db, {
    subscriptionId: row.id, userId, type, from: sub?.status ?? null, to: 'active', planId: tx.plan_id, transactionId: tx.id, periodStart: start, periodEnd: end,
    metadata: { interval: tx.billing_interval, previousPlanId: sub?.plan_id ?? null }, dedupeKey: `paid:${tx.id}`,
  });
  return { subscription: row, start, end, type };
}

/** Creates the account for a first payment. Returns { userId, created } or { userId: null } when the email was taken meanwhile. */
async function activateRegistration(db, reg, tx) {
  if (reg.status === 'activated') return { userId: reg.user_id, created: false };
  if (!reg.password_hash) return { userId: null, created: false, problem: 'registration_expired' };
  try {
    const user = await createAccount(db, {
      email: reg.email, passwordHash: reg.password_hash, fullName: reg.full_name, phone: reg.phone,
      timezone: reg.timezone, currency: tx.currency_code, emailVerified: false,
    });
    await db.query(`UPDATE pending_registrations SET status = 'activated', user_id = $2, activated_at = now(), password_hash = NULL WHERE id = $1`, [reg.id, user.id]);
    return { userId: user.id, created: true };
  } catch (e) {
    if (e.status === 409 || e.code === '23505') return { userId: null, created: false, problem: 'email_taken' };
    throw e;
  }
}

/**
 * The single place a provider payment is checked and applied, used by the checkout verification and by webhooks.
 * Checks order, amount and currency against the stored snapshot; applies each payment at most once; never lets a late
 * failure overwrite a success. All database changes happen in one transaction.
 */
export async function applyProviderPayment(transactionId, payment, source) {
  const done = await withTx(async (db) => {
    const tx = (await db.query('SELECT * FROM subscription_transactions WHERE id = $1 FOR UPDATE', [transactionId])).rows[0];
    if (!tx) throw notFound('Payment not found');
    if (payment.order_id !== tx.provider_order_id) throw new AppError(400, 'PAYMENT_MISMATCH', 'This payment does not belong to the order.');
    if (Number(payment.amount) !== Number(tx.total_minor) || String(payment.currency).toUpperCase() !== tx.currency_code) {
      await audit(db, { action: 'payment.amount_mismatch', entityType: 'subscription_transaction', entityId: tx.id, metadata: { source, expected: Number(tx.total_minor), got: Number(payment.amount) } });
      throw new AppError(400, 'PAYMENT_MISMATCH', 'The paid amount does not match the order.');
    }
    if (PAID_FINAL.has(tx.status)) return { tx, status: tx.status, already: true };

    if (payment.status === 'captured') {
      let problem = null;
      let userId = tx.user_id;
      let created = false;
      if (tx.registration_id) {
        const reg = (await db.query('SELECT * FROM pending_registrations WHERE id = $1 FOR UPDATE', [tx.registration_id])).rows[0];
        const r = await activateRegistration(db, reg, tx);
        userId = r.userId; created = r.created; problem = r.problem ?? null;
      }
      let period = null;
      if (userId) period = await applySubscription(db, tx, userId);
      const upd = (await db.query(
        `UPDATE subscription_transactions SET status = 'paid', provider_payment_id = $2, payment_method = $3, paid_at = now(), failure_code = $4, failure_reason = $5,
                user_id = $6, subscription_id = $7, period_start = $8, period_end = $9
          WHERE id = $1 RETURNING *`,
        [tx.id, payment.id, safePaymentMethod(payment), problem, problem === 'email_taken' ? 'Paid, but the email address was registered by someone else meanwhile. Contact the customer and refund or merge.' : problem === 'registration_expired' ? 'Paid after the registration expired. Contact the customer and refund or recreate the account.' : null,
          userId, period?.subscription.id ?? null, period?.start ?? null, period?.end ?? null],
      )).rows[0];
      await audit(db, { actorId: userId, action: 'payment.paid', entityType: 'subscription_transaction', entityId: tx.id, metadata: { source, created, problem } });
      return { tx: upd, status: 'paid', created, problem, userId };
    }

    if (payment.status === 'failed') {
      const upd = (await db.query(
        `UPDATE subscription_transactions SET status = 'failed', failure_code = $2, failure_reason = $3, payment_method = COALESCE($4, payment_method) WHERE id = $1 RETURNING *`,
        [tx.id, payment.error_code ?? 'payment_failed', payment.error_description ?? payment.error_reason ?? 'The payment was declined', safePaymentMethod(payment)],
      )).rows[0];
      if (tx.registration_id) await db.query(`UPDATE pending_registrations SET status = 'payment_failed' WHERE id = $1 AND status = 'pending_payment'`, [tx.registration_id]);
      return { tx: upd, status: 'failed' };
    }

    const status = payment.status === 'authorized' ? 'authorized' : 'pending';
    const upd = (await db.query(
      `UPDATE subscription_transactions SET status = $2 WHERE id = $1 AND status IN ('created','pending','authorized','failed') RETURNING *`, [tx.id, status])).rows[0];
    return { tx: upd ?? tx, status };
  });
  await afterSettle(done).catch((e) => logger.warn({ err: e.message }, 'post-payment email failed'));
  return done;
}

/** Emails after the commit, at most once per transaction even if a webhook is retried. */
async function afterSettle(done) {
  const { tx } = done;
  if (done.status === 'paid' && !done.already) {
    const claimed = (await query(`UPDATE subscription_transactions SET receipt_sent_at = now() WHERE id = $1 AND receipt_sent_at IS NULL RETURNING *`, [tx.id])).rows[0];
    if (!claimed || !claimed.user_id) return;
    const plan = tx.plan_snapshot.name;
    const base = { plan, amount: formatMinor(tx.total_minor, tx.currency_code), interval: tx.billing_interval, periodEnd: tx.period_end };
    try {
      if (done.created) await sendMail({ to: tx.customer_email, ...tpl.paidAndActivated(tx.customer_name, { ...base, verifyToken: await createVerificationToken(tx.user_id) }) });
      else await sendMail({ to: tx.customer_email, ...tpl.paymentReceipt(tx.customer_name, { ...base, renewal: tx.type !== 'initial' }) });
    } catch (e) { await query('UPDATE subscription_transactions SET receipt_sent_at = NULL WHERE id = $1', [tx.id]); throw e; }
  }
  if (done.status === 'failed') {
    const claimed = (await query(`UPDATE subscription_transactions SET failure_notice_sent_at = now() WHERE id = $1 AND failure_notice_sent_at IS NULL RETURNING *`, [tx.id])).rows[0];
    if (!claimed) return;
    try { await sendMail({ to: tx.customer_email, ...tpl.paymentFailed(tx.customer_name, { plan: tx.plan_snapshot.name, amount: formatMinor(tx.total_minor, tx.currency_code), reason: tx.failure_reason }) }); }
    catch (e) { await query('UPDATE subscription_transactions SET failure_notice_sent_at = NULL WHERE id = $1', [tx.id]); throw e; }
  }
}

/** Authorized payments are captured with the exact stored amount; the result is what gets applied. */
async function settleFromProvider(tx, payment, source) {
  let p = payment;
  if (p.status === 'authorized') p = await getProvider().capturePayment(p.id, Number(tx.total_minor), tx.currency_code);
  return applyProviderPayment(tx.id, p, source);
}

// ------------------------------------------------------------------ the browser reports back

/**
 * The browser says "paid" with an order id, payment id and signature. None of it is trusted on its own:
 * the signature is checked, then the payment is read back from Razorpay and compared with what we quoted.
 */
export async function verifyCheckout({ orderId, paymentId, signature }, authorise) {
  const tx = (await query('SELECT * FROM subscription_transactions WHERE provider_order_id = $1', [String(orderId ?? '')])).rows[0];
  if (!tx) throw notFound('Payment not found');
  await authorise(tx);
  if (!(await verifyCheckoutSignature({ orderId, paymentId, signature }))) {
    await audit(null, { action: 'payment.signature_rejected', entityType: 'subscription_transaction', entityId: tx.id });
    throw new AppError(400, 'PAYMENT_VERIFICATION_FAILED', 'We could not verify this payment. Your account was not activated.');
  }
  const payment = await getProvider().fetchPayment(paymentId);
  if (!payment || payment.order_id !== tx.provider_order_id) throw new AppError(400, 'PAYMENT_MISMATCH', 'This payment does not belong to the order.');
  const done = await settleFromProvider(tx, payment, 'checkout');
  if (done.status === 'failed') throw new AppError(402, 'PAYMENT_FAILED', done.tx.failure_reason || 'The payment was not completed.', { retry: true });
  return { status: done.status === 'paid' || PAID_FINAL.has(done.status) ? 'paid' : 'processing', activated: !!done.tx.user_id, transactionId: tx.id };
}

/** For the processing screen: where is this registration right now? Only the holder of the resume token can ask. */
export async function registrationStatus({ registrationId, resumeToken }) {
  const reg = await loadRegistration({ query }, registrationId, resumeToken);
  const tx = (await query(`SELECT status, failure_reason FROM subscription_transactions WHERE registration_id = $1 ORDER BY created_at DESC LIMIT 1`, [reg.id])).rows[0];
  return { registration: reg.status, activated: reg.status === 'activated', payment: tx?.status ?? null, failureReason: tx?.failure_reason ?? null };
}

// ------------------------------------------------------------------ webhooks

const entityOf = (event, key) => event?.payload?.[key]?.entity;
const txByOrder = async (orderId) => (orderId ? (await query('SELECT * FROM subscription_transactions WHERE provider_order_id = $1', [orderId])).rows[0] : null);

async function recordRefund(refund) {
  const tx = refund?.payment_id ? (await query('SELECT * FROM subscription_transactions WHERE provider_payment_id = $1', [refund.payment_id])).rows[0] : null;
  if (!tx) return 'ignored';
  await withTx(async (db) => {
    const locked = (await db.query('SELECT * FROM subscription_transactions WHERE id = $1 FOR UPDATE', [tx.id])).rows[0];
    await db.query(
      `INSERT INTO subscription_refunds(transaction_id, provider_refund_id, amount_minor, currency_code, status, reason) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (provider_refund_id) DO UPDATE SET status = EXCLUDED.status, amount_minor = EXCLUDED.amount_minor`,
      [tx.id, refund.id, Number(refund.amount), locked.currency_code, refund.status ?? 'created', refund.notes?.reason ?? null],
    );
    const sum = Number((await db.query(`SELECT COALESCE(SUM(amount_minor),0) AS s FROM subscription_refunds WHERE transaction_id = $1 AND status = 'processed'`, [tx.id])).rows[0].s);
    const refunded = Math.min(sum, Number(locked.total_minor));
    const status = refunded >= Number(locked.total_minor) ? 'refunded' : refunded > 0 ? 'partially_refunded' : 'paid';
    if (['paid', 'partially_refunded', 'refunded'].includes(locked.status)) {
      await db.query('UPDATE subscription_transactions SET refunded_minor = $2, status = $3 WHERE id = $1', [tx.id, refunded, status]);
      if (locked.user_id) await recordEvent(db, { userId: locked.user_id, subscriptionId: locked.subscription_id, type: 'refund', transactionId: tx.id, metadata: { refundId: refund.id, status: refund.status, amount: Number(refund.amount) }, dedupeKey: `refund:${refund.id}:${refund.status}` });
    }
  });
  return 'processed';
}

async function dispatchEvent(event) {
  switch (event.event) {
    case 'payment.captured': case 'payment.authorized': case 'payment.failed': case 'order.paid': {
      const payment = entityOf(event, 'payment');
      const tx = await txByOrder(payment?.order_id);
      if (!tx) return 'ignored';
      await settleFromProvider(tx, payment, 'webhook');
      return 'processed';
    }
    case 'refund.created': case 'refund.processed': case 'refund.failed': return recordRefund(entityOf(event, 'refund'));
    default: return 'ignored';
  }
}

/** Raw body in, outcome out. Throws for an invalid signature (400) and for processing errors (500, so Razorpay retries). */
export async function handleWebhook(rawBody, signature, eventIdHeader) {
  if (!(await webhookConfigured())) throw new AppError(503, 'WEBHOOK_NOT_CONFIGURED', 'Webhook secret is not configured');
  if (!(await verifyWebhookSignature(rawBody, signature))) throw new AppError(400, 'INVALID_SIGNATURE', 'Invalid webhook signature');
  let event;
  try { event = JSON.parse(rawBody.toString('utf8')); } catch { throw badRequest('Invalid JSON'); }
  const eventId = eventIdHeader || `body:${sha256(rawBody)}`;
  const { rows } = await pool.query(
    `INSERT INTO payment_webhook_events(event_id, event_type, payload) VALUES ($1,$2,$3)
     ON CONFLICT (provider, event_id) DO UPDATE SET attempts = payment_webhook_events.attempts + 1
     RETURNING id, status`,
    [eventId, String(event.event ?? 'unknown').slice(0, 100), event],
  );
  const row = rows[0];
  if (row.status === 'processed' || row.status === 'ignored') return { duplicate: true };
  try {
    const outcome = await dispatchEvent(event);
    await pool.query(`UPDATE payment_webhook_events SET status = $2, processed_at = now(), error = NULL WHERE id = $1`, [row.id, outcome]);
    return { duplicate: false, outcome };
  } catch (e) {
    await pool.query(`UPDATE payment_webhook_events SET status = 'failed', error = $2 WHERE id = $1`, [row.id, String(e.message).slice(0, 500)]);
    // a rejected (mismatched) payment will never succeed on retry: acknowledge it so Razorpay stops resending
    if (e instanceof AppError && e.status < 500 && e.code !== 'NOT_FOUND') return { duplicate: false, outcome: 'rejected' };
    throw e;
  }
}
