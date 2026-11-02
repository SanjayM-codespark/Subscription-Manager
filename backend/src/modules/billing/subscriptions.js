import { query, withTx } from '../../config/db.js';
import { logger } from '../../utils/logger.js';
import { badRequest } from '../../utils/errors.js';
import { exponentOf } from '../../utils/money.js';
import { pageRows } from '../../utils/pagination.js';
import { sendMail } from '../../services/mailer.js';
import * as tpl from '../../services/email-templates.js';
import { accessFor, billingSettings, planHighlights, SUBSCRIPTION_SQL } from '../../services/entitlements.js';
import { recordEvent } from './payments.js';

export const subscriptionDto = (s, settings, now = new Date()) => {
  if (!s) return null;
  const access = accessFor(s, settings, now);
  return {
    number: s.seq_no, id: s.id,
    plan: { code: s.plan_code, name: s.plan_name, audience: s.audience, highlights: planHighlights({ limits: s.limits, features: s.features }) },
    status: access.status, storedStatus: s.status, accessMode: access.mode,
    billingModel: s.billing_model, billingInterval: s.billing_interval,
    country: s.country_code, currency: s.currency_code, exponent: s.currency_code ? exponentOf(s.currency_code) ?? 2 : null,
    amountMinor: s.amount_minor === null ? null : Number(s.amount_minor), taxMinor: s.tax_minor === null ? null : Number(s.tax_minor), totalMinor: s.total_minor === null ? null : Number(s.total_minor),
    currentPeriodStart: s.current_period_start, currentPeriodEnd: s.current_period_end, graceEndsAt: access.graceEndsAt,
    cancelAtPeriodEnd: s.cancel_at_period_end, cancelledAt: s.cancelled_at, startedAt: s.started_at,
  };
};

export async function getMine(userId) {
  const settings = await billingSettings();
  const s = (await query(`${SUBSCRIPTION_SQL} WHERE s.user_id = $1`, [userId])).rows[0];
  return { subscription: subscriptionDto(s, settings), graceDays: settings.graceDays };
}

export async function history(userId, f) {
  const { rows, meta } = await pageRows(
    `SELECT x.*, COUNT(*) OVER() AS total FROM (
       SELECT e.id, e.type, e.from_status, e.to_status, e.period_start, e.period_end, e.created_at, p.name AS plan_name, t.total_minor, t.currency_code,
              row_number() OVER (ORDER BY e.created_at, e.id) AS display_no
         FROM subscription_events e LEFT JOIN subscription_plans p ON p.id = e.plan_id LEFT JOIN subscription_transactions t ON t.id = e.transaction_id
        WHERE e.user_id = $1 AND e.type NOT IN ('expiry_reminder')) x ORDER BY x.display_no DESC`,
    [userId], f,
  );
  return { items: rows.map((r) => ({ id: r.id, number: Number(r.display_no), type: r.type, fromStatus: r.from_status, toStatus: r.to_status, plan: r.plan_name, periodStart: r.period_start, periodEnd: r.period_end,
    amountMinor: r.total_minor === null ? null : Number(r.total_minor), currency: r.currency_code, createdAt: r.created_at })), meta };
}

export const transactionDto = (t) => ({
  id: t.id, number: t.display_no ?? t.seq_no, type: t.type, status: t.status, plan: t.plan_snapshot?.name, billingInterval: t.billing_interval, country: t.country_code,
  currency: t.currency_code, exponent: exponentOf(t.currency_code) ?? 2, amountMinor: Number(t.amount_minor), taxMinor: Number(t.tax_minor), totalMinor: Number(t.total_minor), taxInclusive: t.tax_inclusive,
  refundedMinor: Number(t.refunded_minor), paymentMethod: t.payment_method, failureReason: t.failure_reason, periodStart: t.period_start, periodEnd: t.period_end, paidAt: t.paid_at, createdAt: t.created_at,
});

/** The customer's own payments. Order ids and payment ids stay out of this view; admins see them. */
export async function myPayments(userId, f) {
  const { rows, meta } = await pageRows(
    `SELECT x.*, COUNT(*) OVER() AS total FROM (SELECT t.*, row_number() OVER (ORDER BY t.created_at, t.id) AS display_no FROM subscription_transactions t
        WHERE t.user_id = $1 AND t.status <> 'cancelled') x ORDER BY x.display_no DESC`,
    [userId], f,
  );
  return { items: rows.map(transactionDto), meta };
}

/** Stop renewing: access continues until the paid term ends. Nothing is refunded and no payment history is touched. */
export async function cancel(userId) {
  const sent = await withTx(async (db) => {
    const s = (await db.query(`${SUBSCRIPTION_SQL} WHERE s.user_id = $1 FOR UPDATE OF s`, [userId])).rows[0];
    if (!s) throw badRequest('You do not have a subscription');
    if (s.billing_model === 'complimentary') throw badRequest('This subscription was granted by the platform team and is not billed, so there is nothing to cancel.');
    const settings = await billingSettings(db);
    if (accessFor(s, settings).mode === 'restricted') throw badRequest('This subscription has already ended.');
    if (s.cancel_at_period_end) return null;
    await db.query(`UPDATE subscriptions SET cancel_at_period_end = true, cancelled_at = now(), status = 'cancelled' WHERE id = $1`, [s.id]);
    await recordEvent(db, { subscriptionId: s.id, userId, type: 'cancelled', from: s.status, to: 'cancelled', planId: s.plan_id, periodEnd: s.current_period_end, dedupeKey: `cancel:${s.id}:${new Date(s.current_period_end).toISOString()}` });
    return s;
  });
  if (sent) {
    const u = (await query('SELECT email, full_name FROM users WHERE id = $1', [userId])).rows[0];
    await sendMail({ to: u.email, ...tpl.subscriptionCancelled(u.full_name, { plan: sent.plan_name, periodEnd: sent.current_period_end }) }).catch((e) => logger.warn({ err: e.message }, 'cancel email failed'));
  }
}

/** Undo a cancellation while the paid term is still running. */
export async function resume(userId) {
  await withTx(async (db) => {
    const s = (await db.query(`${SUBSCRIPTION_SQL} WHERE s.user_id = $1 FOR UPDATE OF s`, [userId])).rows[0];
    if (!s || !s.cancel_at_period_end) throw badRequest('There is no cancellation to undo');
    if (new Date(s.current_period_end) < new Date()) throw badRequest('This subscription has ended. Renew it instead.');
    await db.query(`UPDATE subscriptions SET cancel_at_period_end = false, cancelled_at = NULL, status = 'active' WHERE id = $1`, [s.id]);
    await recordEvent(db, { subscriptionId: s.id, userId, type: 'resumed', from: 'cancelled', to: 'active', planId: s.plan_id, periodEnd: s.current_period_end });
  });
}

// ------------------------------------------------------------------ lifecycle (run by the worker; every step is repeatable)

const iso = (d) => new Date(d).toISOString();

/** Inserts the dedupe row first and mails only if this run created it, so repeated runs never email twice. */
async function once(userId, sub, type, dedupeKey, send, extra = {}) {
  const row = await withTx((db) => recordEvent(db, { subscriptionId: sub.id, userId, type, planId: sub.plan_id, periodEnd: sub.current_period_end, dedupeKey, metadata: extra }));
  if (!row) return false;
  try { await send(); } catch (e) {
    await query('DELETE FROM subscription_events WHERE id = $1', [row.id]); // try again on the next run
    logger.warn({ err: e.message, type }, 'subscription email failed');
    return false;
  }
  return true;
}

export async function runLifecycle(now = new Date()) {
  const settings = await billingSettings();
  const out = { registrationsExpired: 0, pastDue: 0, expired: 0, reminders: 0 };

  // 1. unpaid registrations past their time: keep the row for the record, discard the password hash
  const exp = await query(
    `UPDATE pending_registrations r SET status = 'expired', password_hash = NULL
      WHERE r.status IN ('pending_payment','payment_failed') AND r.expires_at < $1
        AND NOT EXISTS (SELECT 1 FROM subscription_transactions t WHERE t.registration_id = r.id AND t.status IN ('authorized','paid'))
      RETURNING r.id`, [now]);
  out.registrationsExpired = exp.rowCount;
  if (exp.rowCount) await query(`UPDATE subscription_transactions SET status = 'cancelled' WHERE registration_id = ANY($1::uuid[]) AND status IN ('created','pending','failed')`, [exp.rows.map((r) => r.id)]);

  // 2. subscriptions whose paid term has ended
  const subs = (await query(`${SUBSCRIPTION_SQL} JOIN users u ON u.id = s.user_id WHERE s.current_period_end IS NOT NULL AND s.current_period_end < $1 AND s.status IN ('active','past_due','cancelled') AND s.billing_model = 'fixed_term'`, [now])).rows;
  for (const s of subs) {
    const access = accessFor(s, settings, now);
    const user = (await query('SELECT email, full_name FROM users WHERE id = $1', [s.user_id])).rows[0];
    if (access.status === 'past_due' && s.status === 'active') {
      await query(`UPDATE subscriptions SET status = 'past_due' WHERE id = $1`, [s.id]);
      await withTx((db) => recordEvent(db, { subscriptionId: s.id, userId: s.user_id, type: 'past_due', from: 'active', to: 'past_due', planId: s.plan_id, periodEnd: s.current_period_end, dedupeKey: `pastdue:${s.id}:${iso(s.current_period_end)}` }));
      out.pastDue += 1;
    } else if (access.mode === 'restricted') {
      if (s.status !== 'expired') {
        await query(`UPDATE subscriptions SET status = 'expired' WHERE id = $1 AND status <> 'expired'`, [s.id]);
        await withTx((db) => recordEvent(db, { subscriptionId: s.id, userId: s.user_id, type: 'expired', from: s.status, to: 'expired', planId: s.plan_id, periodEnd: s.current_period_end, dedupeKey: `expired:${s.id}:${iso(s.current_period_end)}` }));
        await once(s.user_id, s, 'expired_notice', `expired-mail:${s.id}:${iso(s.current_period_end)}`, () => sendMail({ to: user.email, ...tpl.subscriptionExpired(user.full_name, { plan: s.plan_name }) }));
        out.expired += 1;
      }
    }
  }

  // 3. reminders before the term ends: one per configured threshold, each inside its own window
  const days = [...settings.expiryReminderDays].sort((a, b) => b - a);
  const soon = (await query(
    `${SUBSCRIPTION_SQL} WHERE s.status = 'active' AND s.billing_model = 'fixed_term' AND NOT s.cancel_at_period_end AND s.current_period_end > $1 AND s.current_period_end <= $1::timestamptz + make_interval(days => $2)`,
    [now, days[0] ?? 0])).rows;
  for (const s of soon) {
    const left = (new Date(s.current_period_end) - now) / 86400000;
    const idx = days.findIndex((d, i) => left <= d && left > (days[i + 1] ?? 0));
    if (idx < 0) continue;
    const d = days[idx];
    const user = (await query('SELECT email, full_name FROM users WHERE id = $1', [s.user_id])).rows[0];
    const sent = await once(s.user_id, s, 'expiry_reminder', `expiring:${s.id}:${iso(s.current_period_end)}:${d}`,
      () => sendMail({ to: user.email, ...tpl.subscriptionExpiring(user.full_name, { plan: s.plan_name, periodEnd: s.current_period_end, days: d }) }), { days: d });
    if (sent) out.reminders += 1;
  }
  return out;
}
