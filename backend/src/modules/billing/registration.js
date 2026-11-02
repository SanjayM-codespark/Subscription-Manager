import crypto from 'node:crypto';
import { z } from 'zod';
import { query, withTx } from '../../config/db.js';
import { randomToken, sha256 } from '../../utils/crypto.js';
import { AppError, notFound } from '../../utils/errors.js';
import { isValidTimezone } from '../../utils/dates.js';
import { email, password, phone } from '../../utils/schemas.js';
import { billingSettings } from '../../services/entitlements.js';
import { audit } from '../../services/audit.js';
import { hashPassword } from '../auth/service.js';
import { planSnapshot, publicQuote, quote } from './pricing.js';

const country = z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/, 'Use a 2-letter country code');

/** The choice the visitor made. Prices are never read from here: the server looks them up. */
export const choice = {
  planCode: z.string().trim().toLowerCase().min(2).max(40),
  interval: z.enum(['month', 'year']),
  countryCode: country,
  expectedTotalMinor: z.number().int().positive().optional(),
  expectedCurrency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/).optional(),
};

export const registerPendingBody = z.object({
  ...choice,
  email, password, confirmPassword: z.string().max(128),
  fullName: z.string().trim().min(1, 'Enter your name').max(200),
  phone,
  timezone: z.string().refine(isValidTimezone, 'Unknown timezone').default('UTC'),
  acceptTerms: z.literal(true, { errorMap: () => ({ message: 'You must accept the Terms and Privacy Policy to continue' }) }),
}).refine((b) => b.password === b.confirmPassword, { path: ['confirmPassword'], message: 'Passwords do not match' });

export const expectedOf = (b) => (b.expectedTotalMinor !== undefined || b.expectedCurrency
  ? { totalMinor: b.expectedTotalMinor, currency: b.expectedCurrency } : undefined);

const sameHash = (a, b) => {
  const x = Buffer.from(a); const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

/** The registration for this id when the resume token matches; a wrong id or token looks like "not found". */
export async function loadRegistration(db, id, token, { lock = false } = {}) {
  if (!/^[0-9a-f-]{36}$/i.test(String(id ?? '')) || !token) throw notFound('Registration not found');
  const reg = (await db.query(`SELECT * FROM pending_registrations WHERE id = $1 ${lock ? 'FOR UPDATE' : ''}`, [id])).rows[0];
  if (!reg || !sameHash(reg.resume_token_hash, sha256(token))) throw notFound('Registration not found');
  return reg;
}

export const isOpen = (reg) => ['pending_payment', 'payment_failed'].includes(reg.status);

const cancelUnpaidOrders = (db, registrationId) => db.query(
  `UPDATE subscription_transactions SET status = 'cancelled' WHERE registration_id = $1 AND status IN ('created','pending','failed')`, [registrationId]);

/**
 * Step 1 of sign-up: holds the details and the server-side quote. No user exists yet, so nothing here can sign in.
 * A second attempt with the same email refreshes the open registration instead of creating another one.
 */
export async function registerPending(b, ip) {
  const passwordHash = await hashPassword(b.password);
  const settings = await billingSettings({ query });
  const resumeToken = randomToken();
  for (let attempt = 0; ; attempt++) {
    try {
      return await withTx(async (db) => {
        if ((await db.query('SELECT 1 FROM users WHERE email = $1', [b.email])).rowCount) {
          throw new AppError(409, 'EMAIL_EXISTS', 'An account with this email already exists. Sign in instead, or use Subscription in your account to renew.');
        }
        const q = await quote(db, { planCode: b.planCode, interval: b.interval, country: b.countryCode, expected: expectedOf(b) });
        const existing = (await db.query(`SELECT * FROM pending_registrations WHERE email = $1 AND status IN ('pending_payment','payment_failed') FOR UPDATE`, [b.email])).rows[0];
        if (existing) {
          const inFlight = await db.query(`SELECT 1 FROM subscription_transactions WHERE registration_id = $1 AND status IN ('authorized','paid')`, [existing.id]);
          if (inFlight.rowCount) throw new AppError(409, 'PAYMENT_IN_PROGRESS', 'A payment for this email is being confirmed. Please wait a minute, then sign in.');
          await cancelUnpaidOrders(db, existing.id);
        }
        const cols = [q.plan.id, q.price.id, b.countryCode, q.market.country_code, q.currency, q.interval, q.amountMinor, q.taxMinor, q.totalMinor, q.taxInclusive,
          b.fullName, b.phone, passwordHash, sha256(resumeToken), b.timezone, settings.pendingRegistrationHours];
        let row;
        if (existing) {
          row = (await db.query(
            `UPDATE pending_registrations SET status = 'pending_payment', plan_id = $2, price_id = $3, requested_country = $4, country_code = $5, currency_code = $6,
                    billing_interval = $7, amount_minor = $8, tax_minor = $9, total_minor = $10, tax_inclusive = $11, full_name = $12, phone = $13,
                    password_hash = $14, resume_token_hash = $15, timezone = $16, consent_at = now(), expires_at = now() + make_interval(hours => $17)
              WHERE id = $1 RETURNING *`,
            [existing.id, ...cols],
          )).rows[0];
        } else {
          row = (await db.query(
            `INSERT INTO pending_registrations(email, plan_id, price_id, requested_country, country_code, currency_code, billing_interval, amount_minor, tax_minor,
                    total_minor, tax_inclusive, full_name, phone, password_hash, resume_token_hash, timezone, consent_at, expires_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16, now(), now() + make_interval(hours => $17)) RETURNING *`,
            [b.email, ...cols],
          )).rows[0];
        }
        await audit(db, { actorId: null, action: 'registration.started', entityType: 'pending_registration', entityId: row.id, metadata: { plan: q.plan.code, country: q.market.country_code }, ip });
        return { registrationId: row.id, resumeToken, quote: publicQuote(q), expiresAt: row.expires_at };
      });
    } catch (e) {
      if (e.code === '23505' && attempt === 0) continue; // two parallel attempts for the same email: the second refreshes the first
      throw e;
    }
  }
}

/** A new validated quote for an open registration: another country, plan or billing period. Old unpaid orders are voided. */
export async function requote({ registrationId, resumeToken, ...rest }) {
  return withTx(async (db) => {
    const reg = await loadRegistration(db, registrationId, resumeToken, { lock: true });
    if (!isOpen(reg)) throw new AppError(409, 'REGISTRATION_CLOSED', 'This registration can no longer be paid. Please start again.');
    if ((await db.query(`SELECT 1 FROM subscription_transactions WHERE registration_id = $1 AND status IN ('authorized','paid')`, [reg.id])).rowCount) {
      throw new AppError(409, 'PAYMENT_IN_PROGRESS', 'A payment is being confirmed. Please wait a minute.');
    }
    const plan = (await db.query('SELECT code FROM subscription_plans WHERE id = $1', [reg.plan_id])).rows[0];
    const q = await quote(db, {
      planCode: rest.planCode ?? plan.code, interval: rest.interval ?? reg.billing_interval, country: rest.countryCode ?? reg.country_code, expected: expectedOf(rest),
    });
    await cancelUnpaidOrders(db, reg.id);
    await db.query(
      `UPDATE pending_registrations SET status = 'pending_payment', plan_id = $2, price_id = $3, requested_country = $4, country_code = $5, currency_code = $6,
              billing_interval = $7, amount_minor = $8, tax_minor = $9, total_minor = $10, tax_inclusive = $11 WHERE id = $1`,
      [reg.id, q.plan.id, q.price.id, rest.countryCode ?? reg.requested_country, q.market.country_code, q.currency, q.interval, q.amountMinor, q.taxMinor, q.totalMinor, q.taxInclusive],
    );
    return { quote: publicQuote(q) };
  });
}

export { planSnapshot };
