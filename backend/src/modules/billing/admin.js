import { Router } from 'express';
import { z } from 'zod';
import { query, withTx } from '../../config/db.js';
import { env } from '../../config/env.js';
import { validate } from '../../middleware/validate.js';
import { asyncHandler, ok, created } from '../../utils/http.js';
import { badRequest, conflict, notFound } from '../../utils/errors.js';
import { isoDate, pageQuery, uuid } from '../../utils/schemas.js';
import { likePattern, orderBy, pageRows } from '../../utils/pagination.js';
import { exponentOf, isSupportedCurrency, minorToDecimal } from '../../utils/money.js';
import { audit } from '../../services/audit.js';
import { credentials, modeOf } from '../../services/razorpay.js';
import { billingSettings, DEFAULT_BILLING_SETTINGS, FEATURES, LIMITS, normalizeFeatures, normalizeLimits, planHighlights, SUBSCRIPTION_SQL, accessFor } from '../../services/entitlements.js';
import { COUNTRIES, countryByCode } from '../../utils/countries.js';
import { toCsv } from '../reports/service.js';
import { subscriptionDto, transactionDto } from './subscriptions.js';

/** Mounted inside the operator area (/platform-admin/billing): requireOperator has already run. */
export const billingAdminRouter = Router();

const sortParams = (keys) => ({ sort: z.enum(keys).optional(), order: z.enum(['asc', 'desc']).optional() });
const num = (v) => (v === null || v === undefined ? v : Number(v));
const act = (req, action, entity, id, metadata) => ({ actorOperatorId: req.operator.id, action, entityType: entity, entityId: id, metadata, ip: req.ip });

// ------------------------------------------------------------------ overview
billingAdminRouter.get('/overview', asyncHandler(async (_req, res) => {
  const [byStatus, byPlan, regs, money, hooks] = await Promise.all([
    query(`SELECT status, billing_model, count(*) AS n FROM subscriptions GROUP BY 1, 2`),
    query(`SELECT p.name, count(*) FILTER (WHERE s.billing_model = 'fixed_term' AND s.status IN ('active','cancelled','past_due')) AS paying, count(s.id) AS total
             FROM subscription_plans p LEFT JOIN subscriptions s ON s.plan_id = p.id GROUP BY p.id ORDER BY p.sort_order`),
    query(`SELECT status, count(*) AS n FROM pending_registrations GROUP BY 1`),
    query(`SELECT currency_code AS currency,
                  COALESCE(SUM(total_minor) FILTER (WHERE status IN ('paid','partially_refunded','refunded') AND paid_at > now() - interval '30 days'), 0) AS gross30,
                  COALESCE(SUM(total_minor) FILTER (WHERE status IN ('paid','partially_refunded','refunded')), 0) AS gross,
                  COALESCE(SUM(refunded_minor), 0) AS refunded,
                  count(*) FILTER (WHERE status = 'failed' AND created_at > now() - interval '30 days') AS failed30
             FROM subscription_transactions GROUP BY 1 ORDER BY 1`),
    query(`SELECT count(*) FILTER (WHERE status = 'failed') AS failed, count(*) AS total FROM payment_webhook_events WHERE received_at > now() - interval '7 days'`),
  ]);
  const creds = await credentials();
  ok(res, {
    subscriptions: byStatus.rows.map((r) => ({ status: r.status, billingModel: r.billing_model, count: Number(r.n) })),
    plans: byPlan.rows.map((r) => ({ name: r.name, paying: Number(r.paying), total: Number(r.total) })),
    registrations: Object.fromEntries(regs.rows.map((r) => [r.status, Number(r.n)])),
    revenue: money.rows.map((r) => ({ currency: r.currency, exponent: exponentOf(r.currency) ?? 2, gross30Minor: Number(r.gross30), grossMinor: Number(r.gross), refundedMinor: Number(r.refunded), netMinor: Number(r.gross) - Number(r.refunded), failed30: Number(r.failed30) })),
    webhooks7d: { total: Number(hooks.rows[0].total), failed: Number(hooks.rows[0].failed) },
    provider: { razorpayConfigured: !!(creds.keyId && creds.keySecret), webhookConfigured: !!creds.webhookSecret, mode: modeOf(creds.keyId), keySource: creds.source, billingModel: 'fixed_term' },
  });
}));

// ------------------------------------------------------------------ plans
const limitsSchema = z.object(Object.fromEntries(Object.keys(LIMITS).map((k) => [k, z.number().int().min(0).max(1_000_000).nullable().optional()]))).strict();
const featuresSchema = z.object(Object.fromEntries(Object.keys(FEATURES).map((k) => [k, z.boolean().optional()]))).strict();
const minorAmount = z.number().int().min(1).max(99_999_999_999).nullable();
// one row per country: its monthly and yearly price (null = not offered), and whether the price already includes tax
const priceRowSchema = z.object({ countryCode: z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/), monthMinor: minorAmount, yearMinor: minorAmount, taxInclusive: z.boolean().default(true) });
const withDefault = (schema, value, on) => (on ? schema.default(value) : schema.optional());
const required = (schema, on) => (on ? schema : schema.optional());
const planFields = (on) => ({
  name: required(z.string().trim().min(1).max(60), on), description: withDefault(z.string().trim().max(300), '', on),
  audience: required(z.enum(['personal', 'business']), on), limits: withDefault(limitsSchema, {}, on), features: withDefault(featuresSchema, {}, on),
  billingIntervals: required(z.array(z.enum(['month', 'year'])).min(1).max(2), on), isPublished: withDefault(z.boolean(), false, on),
  isRecommended: withDefault(z.boolean(), false, on), sortOrder: withDefault(z.number().int().min(0).max(10000), 100, on),
  prices: z.array(priceRowSchema).max(60).optional(),
});
const PLAN_SORTS = { id: 'p.seq_no', name: 'lower(p.name)', order: 'p.sort_order', created: 'p.created_at' };

const planRow = (p) => ({
  id: p.id, number: Number(p.seq_no), code: p.code, name: p.name, description: p.description, audience: p.audience,
  limits: normalizeLimits(p.limits), features: normalizeFeatures(p.features), billingIntervals: p.billing_intervals,
  isPublished: p.is_published, isRecommended: p.is_recommended, sortOrder: p.sort_order, highlights: planHighlights(p),
  prices: p.prices === undefined ? undefined : Number(p.prices), subscribers: p.subscribers === undefined ? undefined : Number(p.subscribers), updatedAt: p.updated_at, createdAt: p.created_at,
});

/** The plan's active prices grouped one row per country, the shape the admin form edits. */
async function priceRowsFor(db, planIds) {
  if (!planIds.length) return new Map();
  const { rows } = await db.query(
    `SELECT x.plan_id, x.country_code, x.currency_code, x.billing_interval, x.amount_minor, x.tax_inclusive, m.name AS country_name
       FROM plan_prices x JOIN billing_markets m ON m.country_code = x.country_code
      WHERE x.is_active AND x.plan_id = ANY($1::uuid[]) ORDER BY m.sort_order, m.name`, [planIds]);
  const out = new Map(planIds.map((id) => [id, new Map()]));
  for (const r of rows) {
    const byCountry = out.get(r.plan_id);
    const row = byCountry.get(r.country_code) ?? { countryCode: r.country_code, countryName: r.country_name, currency: r.currency_code, exponent: exponentOf(r.currency_code) ?? 2, monthMinor: null, yearMinor: null, taxInclusive: r.tax_inclusive };
    row[r.billing_interval === 'month' ? 'monthMinor' : 'yearMinor'] = Number(r.amount_minor);
    byCountry.set(r.country_code, row);
  }
  return new Map([...out].map(([id, m]) => [id, [...m.values()]]));
}

/**
 * Makes the plan's active prices match the rows in the form: new countries are added (their market is created from the
 * country list, with that country's currency), changed amounts are updated, and anything removed or switched off is
 * deactivated, never deleted, because past payments point at it.
 */
async function syncPrices(db, req, plan, rows) {
  const seen = new Set();
  for (const r of rows) {
    if (seen.has(r.countryCode)) throw badRequest(`${r.countryCode} is listed twice`);
    seen.add(r.countryCode);
    if (!countryByCode(r.countryCode)) throw badRequest(`${r.countryCode} is not a supported country`);
  }
  const keep = [];
  for (const r of rows) {
    const known = countryByCode(r.countryCode);
    let market = (await db.query('SELECT * FROM billing_markets WHERE country_code = $1', [r.countryCode])).rows[0];
    if (!market) {
      market = (await db.query(
        `INSERT INTO billing_markets(country_code, name, currency_code, calling_code, is_active, is_default, sort_order) VALUES ($1,$2,$3,$4,true,false,100) RETURNING *`,
        [known.code, known.name, known.currency, known.calling],
      )).rows[0];
    } else if (!market.is_active) {
      await db.query('UPDATE billing_markets SET is_active = true WHERE country_code = $1', [r.countryCode]);
    }
    for (const interval of ['month', 'year']) {
      const amount = interval === 'month' ? r.monthMinor : r.yearMinor;
      const active = (await db.query('SELECT * FROM plan_prices WHERE plan_id = $1 AND country_code = $2 AND billing_interval = $3 AND is_active FOR UPDATE', [plan.id, r.countryCode, interval])).rows[0];
      if (amount === null || amount === undefined || !plan.billing_intervals.includes(interval)) {
        if (active) await db.query('UPDATE plan_prices SET is_active = false, updated_by = $2 WHERE id = $1', [active.id, req.operator.id]);
        continue;
      }
      keep.push(`${r.countryCode}:${interval}`);
      if (!active) {
        const p = (await db.query(
          'INSERT INTO plan_prices(plan_id, country_code, currency_code, billing_interval, amount_minor, tax_inclusive, updated_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id',
          [plan.id, r.countryCode, market.currency_code, interval, amount, r.taxInclusive, req.operator.id])).rows[0];
        await audit(db, act(req, 'platform.price_created', 'plan_price', p.id, { plan: plan.code, country: r.countryCode, interval, amountMinor: amount, currency: market.currency_code }));
      } else if (Number(active.amount_minor) !== amount || active.tax_inclusive !== r.taxInclusive) {
        await db.query('UPDATE plan_prices SET amount_minor = $2, tax_inclusive = $3, updated_by = $4 WHERE id = $1', [active.id, amount, r.taxInclusive, req.operator.id]);
        await audit(db, act(req, 'platform.price_updated', 'plan_price', active.id, { before: { amountMinor: Number(active.amount_minor), taxInclusive: active.tax_inclusive }, after: { amountMinor: amount, taxInclusive: r.taxInclusive } }));
      }
    }
  }
  // countries taken out of the form lose their active prices
  const actives = (await db.query('SELECT id, country_code, billing_interval FROM plan_prices WHERE plan_id = $1 AND is_active', [plan.id])).rows;
  for (const a of actives) {
    if (!keep.includes(`${a.country_code}:${a.billing_interval}`)) await db.query('UPDATE plan_prices SET is_active = false, updated_by = $2 WHERE id = $1', [a.id, req.operator.id]);
  }
}

const withPrices = async (db, plan) => ({ ...planRow(plan), priceRows: (await priceRowsFor(db, [plan.id])).get(plan.id) });

const cleanLimits = (l) => Object.fromEntries(Object.entries(l).filter(([, v]) => v !== null && v !== undefined));

billingAdminRouter.get('/plans', validate({ query: z.object({ ...pageQuery, ...sortParams(Object.keys(PLAN_SORTS)), q: z.string().trim().max(100).optional() }) }),
  asyncHandler(async (req, res) => {
    const params = []; let where = '';
    if (req.query.q) { params.push(likePattern(req.query.q)); where = 'WHERE (p.name ILIKE $1 OR p.code ILIKE $1)'; }
    const { rows, meta } = await pageRows(
      `SELECT p.*, (SELECT count(*) FROM plan_prices x WHERE x.plan_id = p.id AND x.is_active) AS prices, (SELECT count(*) FROM subscriptions s WHERE s.plan_id = p.id) AS subscribers, COUNT(*) OVER() AS total
         FROM subscription_plans p ${where} ${orderBy(PLAN_SORTS, req.query, { key: 'order', order: 'asc' }, 'p.id')}`, params, req.query);
    const priced = await priceRowsFor({ query }, rows.map((r) => r.id));
    ok(res, rows.map((r) => ({ ...planRow(r), priceRows: priced.get(r.id) })), meta);
  }));

billingAdminRouter.get('/plans/:id', validate({ params: z.object({ id: uuid }) }), asyncHandler(async (req, res) => {
  const p = (await query('SELECT * FROM subscription_plans WHERE id = $1', [req.params.id])).rows[0];
  if (!p) throw notFound('Plan not found');
  ok(res, await withPrices({ query }, p));
}));

/** The countries the price rows can use, each with its currency (the form shows the currency when a country is chosen). */
billingAdminRouter.get('/countries', (_req, res) => ok(res, COUNTRIES.map((c) => ({ code: c.code, name: c.name, currency: c.currency, exponent: exponentOf(c.currency) ?? 2 }))));

billingAdminRouter.get('/catalog', (_req, res) => ok(res, {
  limits: Object.entries(LIMITS).map(([key, d]) => ({ key, label: d.label })),
  features: Object.entries(FEATURES).map(([key, d]) => ({ key, label: d.label })),
}));

async function onlyOneRecommended(db, planId) { await db.query('UPDATE subscription_plans SET is_recommended = false WHERE id <> $1 AND is_recommended', [planId]); }

billingAdminRouter.post('/plans', validate({ body: z.object({ code: z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9_-]{1,39}$/, 'Use 2-40 lowercase letters, numbers, - or _'), ...planFields(true) }) }),
  asyncHandler(async (req, res) => {
    const b = req.body;
    const plan = await withTx(async (db) => {
      if ((await db.query('SELECT 1 FROM subscription_plans WHERE code = $1', [b.code])).rowCount) throw conflict('A plan with this code already exists');
      const p = (await db.query(
        `INSERT INTO subscription_plans(code, name, description, audience, limits, features, billing_intervals, is_published, is_recommended, sort_order)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
        [b.code, b.name, b.description, b.audience, cleanLimits(b.limits), normalizeFeatures(b.features), [...new Set(b.billingIntervals)], b.isPublished, b.isRecommended, b.sortOrder],
      )).rows[0];
      if (b.isRecommended) await onlyOneRecommended(db, p.id);
      if (b.prices) await syncPrices(db, req, p, b.prices);
      await audit(db, act(req, 'platform.plan_created', 'subscription_plan', p.id, { code: b.code }));
      return p;
    });
    created(res, await withPrices({ query }, plan));
  }));

billingAdminRouter.patch('/plans/:id', validate({ params: z.object({ id: uuid }), body: z.object(planFields(false)).strict() }),
  asyncHandler(async (req, res) => {
    const b = req.body;
    const plan = await withTx(async (db) => {
      const cur = (await db.query('SELECT * FROM subscription_plans WHERE id = $1 FOR UPDATE', [req.params.id])).rows[0];
      if (!cur) throw notFound('Plan not found');
      // unpublishing never touches people who already pay: they keep the plan, new buyers just cannot choose it
      const p = (await db.query(
        `UPDATE subscription_plans SET name = $2, description = $3, audience = $4, limits = $5, features = $6, billing_intervals = $7, is_published = $8, is_recommended = $9, sort_order = $10
          WHERE id = $1 RETURNING *`,
        [cur.id, b.name ?? cur.name, b.description ?? cur.description, b.audience ?? cur.audience, b.limits ? cleanLimits(b.limits) : cur.limits,
          b.features ? normalizeFeatures({ ...cur.features, ...b.features }) : cur.features, b.billingIntervals ? [...new Set(b.billingIntervals)] : cur.billing_intervals,
          b.isPublished ?? cur.is_published, b.isRecommended ?? cur.is_recommended, b.sortOrder ?? cur.sort_order],
      )).rows[0];
      if (p.is_recommended) await onlyOneRecommended(db, p.id);
      // a billing period switched off on the plan also switches off its prices; an explicit price list is applied as given
      if (b.prices) await syncPrices(db, req, p, b.prices);
      else if (b.billingIntervals) await db.query('UPDATE plan_prices SET is_active = false WHERE plan_id = $1 AND is_active AND NOT (billing_interval = ANY($2::text[]))', [p.id, p.billing_intervals]);
      await audit(db, act(req, 'platform.plan_updated', 'subscription_plan', p.id, { changed: Object.keys(b), before: { limits: cur.limits, features: cur.features, published: cur.is_published }, after: { limits: p.limits, features: p.features, published: p.is_published } }));
      return p;
    });
    ok(res, await withPrices({ query }, plan));
  }));

billingAdminRouter.delete('/plans/:id', validate({ params: z.object({ id: uuid }) }), asyncHandler(async (req, res) => {
  await withTx(async (db) => {
    const used = await db.query(`SELECT (SELECT count(*) FROM plan_prices WHERE plan_id = $1) + (SELECT count(*) FROM subscriptions WHERE plan_id = $1) + (SELECT count(*) FROM subscription_transactions WHERE plan_id = $1) + (SELECT count(*) FROM pending_registrations WHERE plan_id = $1) AS n`, [req.params.id]);
    if (Number(used.rows[0].n) > 0) throw conflict('This plan has prices, subscribers or payments. Unpublish it instead of deleting it.');
    const r = await db.query('DELETE FROM subscription_plans WHERE id = $1 RETURNING code', [req.params.id]);
    if (!r.rows[0]) throw notFound('Plan not found');
    await audit(db, act(req, 'platform.plan_deleted', 'subscription_plan', req.params.id, { code: r.rows[0].code }));
  });
  ok(res, { deleted: true });
}));

// ------------------------------------------------------------------ markets (countries)
const marketFields = (on) => ({
  name: required(z.string().trim().min(1).max(100), on),
  currencyCode: required(z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/).refine(isSupportedCurrency, 'This currency is not supported yet'), on),
  callingCode: z.string().trim().regex(/^\+[0-9]{1,4}$/, 'Use a calling code such as +91').nullable().optional(),
  taxLabel: z.string().trim().max(40).nullable().optional(),
  taxRatePercent: z.number().min(0).max(99.99).nullable().optional(),
  taxNote: z.string().trim().max(200).nullable().optional(),
  isActive: withDefault(z.boolean(), true, on), isDefault: withDefault(z.boolean(), false, on), sortOrder: withDefault(z.number().int().min(0).max(10000), 100, on),
});
const marketRow = (m) => ({
  countryCode: m.country_code, name: m.name, currency: m.currency_code, exponent: exponentOf(m.currency_code) ?? 2, callingCode: m.calling_code, taxLabel: m.tax_label,
  taxRatePercent: m.tax_rate_percent === null ? null : Number(m.tax_rate_percent), taxNote: m.tax_note, isActive: m.is_active, isDefault: m.is_default, sortOrder: m.sort_order,
  prices: m.prices === undefined ? undefined : Number(m.prices), updatedAt: m.updated_at,
});
const MARKET_SORTS = { country: 'm.country_code', name: 'lower(m.name)', currency: 'm.currency_code', order: 'm.sort_order', updated: 'm.updated_at' };

billingAdminRouter.get('/markets', validate({ query: z.object({ ...pageQuery, ...sortParams(Object.keys(MARKET_SORTS)), q: z.string().trim().max(100).optional(), active: z.enum(['true', 'false']).optional() }) }),
  asyncHandler(async (req, res) => {
    const params = []; const w = [];
    if (req.query.q) { params.push(likePattern(req.query.q)); w.push(`(m.name ILIKE $${params.length} OR m.country_code ILIKE $${params.length} OR m.currency_code ILIKE $${params.length})`); }
    if (req.query.active) { params.push(req.query.active === 'true'); w.push(`m.is_active = $${params.length}`); }
    const { rows, meta } = await pageRows(
      `SELECT m.*, row_number() OVER (ORDER BY m.sort_order, m.name) AS display_no, (SELECT count(*) FROM plan_prices x WHERE x.country_code = m.country_code AND x.is_active) AS prices, COUNT(*) OVER() AS total
         FROM billing_markets m ${w.length ? `WHERE ${w.join(' AND ')}` : ''} ${orderBy(MARKET_SORTS, req.query, { key: 'order', order: 'asc' }, 'm.country_code')}`, params, req.query);
    ok(res, rows.map((m) => ({ ...marketRow(m), number: Number(m.display_no) })), meta);
  }));

billingAdminRouter.post('/markets', validate({ body: z.object({ ...marketFields(true), countryCode: z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/, 'Use a 2-letter ISO country code') }) }),
  asyncHandler(async (req, res) => {
    const b = req.body;
    const m = await withTx(async (db) => {
      if ((await db.query('SELECT 1 FROM billing_markets WHERE country_code = $1', [b.countryCode])).rowCount) throw conflict('This country is already configured');
      if (b.isDefault && !b.isActive) throw badRequest('The default market must be active');
      if (b.isDefault) await db.query('UPDATE billing_markets SET is_default = false WHERE is_default');
      const r = (await db.query(
        `INSERT INTO billing_markets(country_code, name, currency_code, calling_code, tax_label, tax_rate_percent, tax_note, is_active, is_default, sort_order) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
        [b.countryCode, b.name, b.currencyCode, b.callingCode ?? null, b.taxLabel ?? null, b.taxRatePercent ?? null, b.taxNote ?? null, b.isActive, b.isDefault, b.sortOrder],
      )).rows[0];
      await audit(db, act(req, 'platform.market_created', 'billing_market', b.countryCode, { currency: b.currencyCode }));
      return r;
    });
    created(res, marketRow(m));
  }));

billingAdminRouter.patch('/markets/:code', validate({ params: z.object({ code: z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/) }), body: z.object(marketFields(false)).strict() }),
  asyncHandler(async (req, res) => {
    const b = req.body;
    const m = await withTx(async (db) => {
      const cur = (await db.query('SELECT * FROM billing_markets WHERE country_code = $1 FOR UPDATE', [req.params.code])).rows[0];
      if (!cur) throw notFound('Country not found');
      if (b.currencyCode && b.currencyCode !== cur.currency_code && (await db.query('SELECT 1 FROM plan_prices WHERE country_code = $1', [cur.country_code])).rowCount) {
        throw conflict('This country already has prices in another currency. Add a new country entry or deactivate the old prices first.');
      }
      const next = { ...marketRow(cur), ...Object.fromEntries(Object.entries(b).filter(([, v]) => v !== undefined)) };
      const isActive = b.isActive ?? cur.is_active; const isDefault = b.isDefault ?? cur.is_default;
      if (isDefault && !isActive) throw badRequest('The default market must be active');
      if (cur.is_default && b.isDefault === false) throw badRequest('Choose another default market instead of removing the default');
      if (isDefault && !cur.is_default) await db.query('UPDATE billing_markets SET is_default = false WHERE is_default');
      const r = (await db.query(
        `UPDATE billing_markets SET name = $2, currency_code = $3, calling_code = $4, tax_label = $5, tax_rate_percent = $6, tax_note = $7, is_active = $8, is_default = $9, sort_order = $10 WHERE country_code = $1 RETURNING *`,
        [cur.country_code, next.name, b.currencyCode ?? cur.currency_code, 'callingCode' in b ? b.callingCode : cur.calling_code, 'taxLabel' in b ? b.taxLabel : cur.tax_label,
          'taxRatePercent' in b ? b.taxRatePercent : cur.tax_rate_percent, 'taxNote' in b ? b.taxNote : cur.tax_note, isActive, isDefault, next.sortOrder],
      )).rows[0];
      await audit(db, act(req, 'platform.market_updated', 'billing_market', cur.country_code, { changed: Object.keys(b) }));
      return r;
    });
    ok(res, marketRow(m));
  }));

billingAdminRouter.delete('/markets/:code', validate({ params: z.object({ code: z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/) }) }), asyncHandler(async (req, res) => {
  await withTx(async (db) => {
    const cur = (await db.query('SELECT * FROM billing_markets WHERE country_code = $1 FOR UPDATE', [req.params.code])).rows[0];
    if (!cur) throw notFound('Country not found');
    if (cur.is_default) throw conflict('The default market cannot be deleted');
    if ((await db.query('SELECT 1 FROM plan_prices WHERE country_code = $1 LIMIT 1', [cur.country_code])).rowCount) throw conflict('This country has prices. Deactivate it instead of deleting it.');
    await db.query('DELETE FROM billing_markets WHERE country_code = $1', [cur.country_code]);
    await audit(db, act(req, 'platform.market_deleted', 'billing_market', cur.country_code, {}));
  });
  ok(res, { deleted: true });
}));

// ------------------------------------------------------------------ country prices
const PRICE_SORTS = { id: 'x.seq_no', plan: 'lower(p.name)', country: 'x.country_code', interval: 'x.billing_interval', amount: 'x.amount_minor', updated: 'x.updated_at' };
const priceRow = (x) => ({
  id: x.id, number: Number(x.seq_no), planId: x.plan_id, planName: x.plan_name, countryCode: x.country_code, countryName: x.country_name, currency: x.currency_code, exponent: exponentOf(x.currency_code) ?? 2,
  interval: x.billing_interval, amountMinor: Number(x.amount_minor), taxInclusive: x.tax_inclusive, isActive: x.is_active, updatedAt: x.updated_at, createdAt: x.created_at,
});
const PRICE_SELECT = `SELECT x.*, p.name AS plan_name, m.name AS country_name FROM plan_prices x JOIN subscription_plans p ON p.id = x.plan_id JOIN billing_markets m ON m.country_code = x.country_code`;
const amountMinor = z.number().int().min(1).max(99_999_999_999);

billingAdminRouter.get('/prices', validate({ query: z.object({ ...pageQuery, ...sortParams(Object.keys(PRICE_SORTS)), q: z.string().trim().max(100).optional(),
  planId: uuid.optional(), country: z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/).optional(), interval: z.enum(['month', 'year']).optional(), active: z.enum(['true', 'false']).optional() }) }),
  asyncHandler(async (req, res) => {
    const params = []; const w = [];
    const add = (sql, v) => { params.push(v); w.push(sql.replaceAll('?', `$${params.length}`)); };
    if (req.query.q) add('(p.name ILIKE ? OR m.name ILIKE ? OR x.currency_code ILIKE ?)', likePattern(req.query.q));
    if (req.query.planId) add('x.plan_id = ?', req.query.planId);
    if (req.query.country) add('x.country_code = ?', req.query.country);
    if (req.query.interval) add('x.billing_interval = ?', req.query.interval);
    if (req.query.active) add('x.is_active = ?', req.query.active === 'true');
    const where = w.length ? `WHERE ${w.join(' AND ')}` : '';
    const { rows, meta } = await pageRows(`${PRICE_SELECT.replace('SELECT x.*,', 'SELECT x.*, COUNT(*) OVER() AS total,')} ${where} ${orderBy(PRICE_SORTS, req.query, { key: 'updated', order: 'desc' }, 'x.id')}`, params, req.query);
    ok(res, rows.map(priceRow), meta);
  }));

billingAdminRouter.post('/prices', validate({ body: z.object({ planId: uuid, countryCode: z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/), interval: z.enum(['month', 'year']), amountMinor, taxInclusive: z.boolean().default(true) }) }),
  asyncHandler(async (req, res) => {
    const b = req.body;
    const id = await withTx(async (db) => {
      const plan = (await db.query('SELECT billing_intervals FROM subscription_plans WHERE id = $1', [b.planId])).rows[0];
      if (!plan) throw notFound('Plan not found');
      if (!plan.billing_intervals.includes(b.interval)) throw badRequest('This plan is not offered with that billing period. Enable it on the plan first.');
      const m = (await db.query('SELECT currency_code FROM billing_markets WHERE country_code = $1', [b.countryCode])).rows[0];
      if (!m) throw notFound('Add the country first');
      if ((await db.query('SELECT 1 FROM plan_prices WHERE plan_id = $1 AND country_code = $2 AND billing_interval = $3 AND is_active', [b.planId, b.countryCode, b.interval])).rowCount) {
        throw conflict('There is already an active price for this plan, country and billing period. Edit it instead.');
      }
      const r = (await db.query(
        `INSERT INTO plan_prices(plan_id, country_code, currency_code, billing_interval, amount_minor, tax_inclusive, updated_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [b.planId, b.countryCode, m.currency_code, b.interval, b.amountMinor, b.taxInclusive, req.operator.id],
      )).rows[0];
      await audit(db, act(req, 'platform.price_created', 'plan_price', r.id, { plan: b.planId, country: b.countryCode, interval: b.interval, amountMinor: b.amountMinor, currency: m.currency_code }));
      return r.id;
    });
    created(res, priceRow((await query(`${PRICE_SELECT} WHERE x.id = $1`, [id])).rows[0]));
  }));

billingAdminRouter.patch('/prices/:id', validate({ params: z.object({ id: uuid }), body: z.object({ amountMinor: amountMinor.optional(), taxInclusive: z.boolean().optional(), isActive: z.boolean().optional() }).strict() }),
  asyncHandler(async (req, res) => {
    const b = req.body;
    await withTx(async (db) => {
      const cur = (await db.query('SELECT * FROM plan_prices WHERE id = $1 FOR UPDATE', [req.params.id])).rows[0];
      if (!cur) throw notFound('Price not found');
      if (b.isActive === true && !cur.is_active && (await db.query('SELECT 1 FROM plan_prices WHERE plan_id = $1 AND country_code = $2 AND billing_interval = $3 AND is_active AND id <> $4', [cur.plan_id, cur.country_code, cur.billing_interval, cur.id])).rowCount) {
        throw conflict('Another price is already active for this plan, country and billing period.');
      }
      // completed transactions keep their own snapshot, so this only affects future quotes
      await db.query('UPDATE plan_prices SET amount_minor = $2, tax_inclusive = $3, is_active = $4, updated_by = $5 WHERE id = $1',
        [cur.id, b.amountMinor ?? cur.amount_minor, b.taxInclusive ?? cur.tax_inclusive, b.isActive ?? cur.is_active, req.operator.id]);
      await audit(db, act(req, 'platform.price_updated', 'plan_price', cur.id, { before: { amountMinor: Number(cur.amount_minor), taxInclusive: cur.tax_inclusive, isActive: cur.is_active }, after: b }));
    });
    ok(res, priceRow((await query(`${PRICE_SELECT} WHERE x.id = $1`, [req.params.id])).rows[0]));
  }));

billingAdminRouter.delete('/prices/:id', validate({ params: z.object({ id: uuid }) }), asyncHandler(async (req, res) => {
  await withTx(async (db) => {
    const used = await db.query(`SELECT (SELECT count(*) FROM subscription_transactions WHERE price_id = $1) + (SELECT count(*) FROM pending_registrations WHERE price_id = $1) AS n`, [req.params.id]);
    if (Number(used.rows[0].n) > 0) throw conflict('This price has been quoted or paid. Deactivate it instead of deleting it.');
    const r = await db.query('DELETE FROM plan_prices WHERE id = $1 RETURNING id', [req.params.id]);
    if (!r.rows[0]) throw notFound('Price not found');
    await audit(db, act(req, 'platform.price_deleted', 'plan_price', req.params.id, {}));
  });
  ok(res, { deleted: true });
}));

// ------------------------------------------------------------------ subscriptions
const SUB_SORTS = { id: 's.seq_no', customer: 'lower(u.email)', plan: 'lower(p.name)', status: 's.status', end: 's.current_period_end', started: 's.started_at' };
const SUB_STATUS = ['pending', 'trialing', 'active', 'past_due', 'cancelled', 'expired', 'payment_failed'];

billingAdminRouter.get('/subscriptions', validate({ query: z.object({ ...pageQuery, ...sortParams(Object.keys(SUB_SORTS)), q: z.string().trim().max(100).optional(),
  status: z.enum(SUB_STATUS).optional(), planId: uuid.optional(), country: z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/).optional(), model: z.enum(['fixed_term', 'recurring', 'complimentary']).optional() }) }),
  asyncHandler(async (req, res) => {
    const params = []; const w = [];
    const add = (sql, v) => { params.push(v); w.push(sql.replaceAll('?', `$${params.length}`)); };
    if (req.query.q) add('(u.email ILIKE ? OR u.full_name ILIKE ?)', likePattern(req.query.q));
    if (req.query.status) add('s.status = ?', req.query.status);
    if (req.query.planId) add('s.plan_id = ?', req.query.planId);
    if (req.query.country) add('s.country_code = ?', req.query.country);
    if (req.query.model) add('s.billing_model = ?', req.query.model);
    const { rows, meta } = await pageRows(
      `SELECT s.*, u.email, u.full_name, p.name AS plan_name, COUNT(*) OVER() AS total FROM subscriptions s JOIN users u ON u.id = s.user_id JOIN subscription_plans p ON p.id = s.plan_id
        ${w.length ? `WHERE ${w.join(' AND ')}` : ''} ${orderBy(SUB_SORTS, req.query, { key: 'started', order: 'desc' }, 's.id')}`, params, req.query);
    const settings = await billingSettings();
    ok(res, rows.map((s) => ({
      id: s.id, number: Number(s.seq_no), userId: s.user_id, email: s.email, fullName: s.full_name, plan: s.plan_name, status: accessFor(s, settings).status, storedStatus: s.status, billingModel: s.billing_model,
      interval: s.billing_interval, country: s.country_code, currency: s.currency_code, exponent: s.currency_code ? exponentOf(s.currency_code) ?? 2 : null, totalMinor: num(s.total_minor),
      periodEnd: s.current_period_end, cancelAtPeriodEnd: s.cancel_at_period_end, startedAt: s.started_at,
    })), meta);
  }));

billingAdminRouter.get('/subscriptions/:id', validate({ params: z.object({ id: uuid }) }), asyncHandler(async (req, res) => {
  const s = (await query(`${SUBSCRIPTION_SQL} WHERE s.id = $1`, [req.params.id])).rows[0];
  if (!s) throw notFound('Subscription not found');
  const settings = await billingSettings();
  const user = (await query('SELECT id, seq_no, email, full_name, phone, status FROM users WHERE id = $1', [s.user_id])).rows[0];
  const events = (await query(
    `SELECT e.id, e.type, e.from_status, e.to_status, e.period_start, e.period_end, e.created_at, p.name AS plan_name, e.transaction_id FROM subscription_events e LEFT JOIN subscription_plans p ON p.id = e.plan_id
      WHERE e.subscription_id = $1 ORDER BY e.created_at DESC, e.id LIMIT 200`, [s.id])).rows;
  const txs = (await query(`SELECT t.*, row_number() OVER (ORDER BY t.created_at, t.id) AS display_no FROM subscription_transactions t WHERE t.user_id = $1 ORDER BY t.created_at DESC LIMIT 100`, [s.user_id])).rows;
  ok(res, {
    subscription: subscriptionDto(s, settings), user: { id: user.id, number: Number(user.seq_no), email: user.email, fullName: user.full_name, phone: user.phone, status: user.status },
    events: events.map((e) => ({ id: e.id, type: e.type, fromStatus: e.from_status, toStatus: e.to_status, plan: e.plan_name, periodStart: e.period_start, periodEnd: e.period_end, transactionId: e.transaction_id, createdAt: e.created_at })),
    transactions: txs.map(transactionDto),
  });
}));

// ------------------------------------------------------------------ transactions
const TX_SORTS = { id: 't.seq_no', created: 't.created_at', paid: 't.paid_at', customer: 'lower(t.customer_email)', amount: 't.total_minor', status: 't.status', plan: "lower(t.plan_snapshot->>'name')" };
const TX_STATUS = ['created', 'pending', 'authorized', 'paid', 'failed', 'cancelled', 'refunded', 'partially_refunded'];
const txFilters = z.object({
  q: z.string().trim().max(100).optional(), status: z.enum(TX_STATUS).optional(), planId: uuid.optional(), country: z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/).optional(),
  currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/).optional(), userId: uuid.optional(), type: z.enum(['initial', 'renewal', 'plan_change']).optional(), from: isoDate.optional(), to: isoDate.optional(),
});

/** WHERE clause shared by the list, the totals and the CSV export; `skipStatus` is for the per-status tab counts. */
function txWhere(f, { skipStatus = false } = {}) {
  const params = []; const w = [];
  const add = (sql, v) => { params.push(v); w.push(sql.replaceAll('?', `$${params.length}`)); };
  if (f.q) add(`(t.customer_email ILIKE ? OR t.customer_name ILIKE ? OR t.provider_order_id ILIKE ? OR t.provider_payment_id ILIKE ? OR t.id::text ILIKE ?)`, likePattern(f.q));
  if (f.status && !skipStatus) add('t.status = ?', f.status);
  if (f.planId) add('t.plan_id = ?', f.planId);
  if (f.country) add('t.country_code = ?', f.country);
  if (f.currency) add('t.currency_code = ?', f.currency);
  if (f.userId) add('t.user_id = ?', f.userId);
  if (f.type) add('t.type = ?', f.type);
  if (f.from) add('t.created_at >= ?::date', f.from);
  if (f.to) add(`t.created_at < (?::date + 1)`, f.to);
  return { params, where: w.length ? `WHERE ${w.join(' AND ')}` : '' };
}

const txRow = (t) => ({
  ...transactionDto(t), userId: t.user_id, userName: t.user_name ?? t.customer_name, email: t.customer_email, subscriptionId: t.subscription_id, registrationId: t.registration_id,
  provider: t.provider, orderId: t.provider_order_id, paymentId: t.provider_payment_id, providerSubscriptionId: t.provider_subscription_id, failureCode: t.failure_code,
  billingModel: t.billing_model,
});

billingAdminRouter.get('/transactions', validate({ query: z.object({ ...pageQuery, ...sortParams(Object.keys(TX_SORTS)) }).merge(txFilters) }),
  asyncHandler(async (req, res) => {
    const { params, where } = txWhere(req.query);
    const { rows, meta } = await pageRows(
      `SELECT t.*, u.full_name AS user_name, COUNT(*) OVER() AS total FROM subscription_transactions t LEFT JOIN users u ON u.id = t.user_id ${where} ${orderBy(TX_SORTS, req.query, { key: 'created', order: 'desc' }, 't.id')}`, params, req.query);
    // money totals follow every filter and stay per currency; the tab counts ignore only the status filter
    const money = await query(
      `SELECT t.currency_code AS currency,
              count(*) FILTER (WHERE t.status IN ('paid','partially_refunded','refunded')) AS paid_count,
              COALESCE(SUM(t.total_minor) FILTER (WHERE t.status IN ('paid','partially_refunded','refunded')), 0) AS gross,
              COALESCE(SUM(t.refunded_minor), 0) AS refunded,
              COALESCE(SUM(t.tax_minor) FILTER (WHERE t.status IN ('paid','partially_refunded','refunded')), 0) AS tax
         FROM subscription_transactions t ${where} GROUP BY 1 ORDER BY 1`, params);
    const sw = txWhere(req.query, { skipStatus: true });
    const counts = Object.fromEntries((await query(`SELECT t.status, count(*) AS n FROM subscription_transactions t ${sw.where} GROUP BY 1`, sw.params)).rows.map((r) => [r.status, Number(r.n)]));
    counts.all = Object.values(counts).reduce((a, b) => a + b, 0);
    ok(res, rows.map(txRow), {
      ...meta, counts,
      totals: money.rows.map((r) => ({ currency: r.currency, exponent: exponentOf(r.currency) ?? 2, paidCount: Number(r.paid_count), grossMinor: Number(r.gross), refundedMinor: Number(r.refunded), netMinor: Number(r.gross) - Number(r.refunded), taxMinor: Number(r.tax) })),
    });
  }));

billingAdminRouter.get('/transactions/export.csv', validate({ query: txFilters.merge(z.object(sortParams(Object.keys(TX_SORTS)))) }), asyncHandler(async (req, res) => {
  const { params, where } = txWhere(req.query);
  const { rows } = await query(`SELECT t.*, u.full_name AS user_name FROM subscription_transactions t LEFT JOIN users u ON u.id = t.user_id ${where} ${orderBy(TX_SORTS, req.query, { key: 'created', order: 'desc' }, 't.id')} LIMIT 10000`, params);
  const d = (t, minor) => minorToDecimal(minor, t.currency_code);
  await audit(null, act(req, 'platform.transactions_exported', 'subscription_transaction', null, { rows: rows.length }));
  res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="transactions-${new Date().toISOString().slice(0, 10)}.csv"`, 'Cache-Control': 'private, no-store' });
  res.send(toCsv({
    columns: ['ID', 'Transaction', 'Created', 'Paid', 'Customer', 'Email', 'Plan', 'Type', 'Billing', 'Country', 'Currency', 'Amount', 'Tax', 'Total charged', 'Refunded', 'Status', 'Razorpay order', 'Razorpay payment', 'Failure'],
    rows: rows.map((t) => [Number(t.seq_no), t.id, t.created_at?.toISOString(), t.paid_at?.toISOString() ?? '', t.user_name ?? t.customer_name, t.customer_email, t.plan_snapshot?.name, t.type, t.billing_interval, t.country_code, t.currency_code,
      d(t, t.amount_minor), d(t, t.tax_minor), d(t, t.total_minor), d(t, t.refunded_minor), t.status, t.provider_order_id ?? '', t.provider_payment_id ?? '', t.failure_reason ?? '']),
  }));
}));

billingAdminRouter.get('/transactions/:id', validate({ params: z.object({ id: uuid }) }), asyncHandler(async (req, res) => {
  const t = (await query(`SELECT t.*, u.full_name AS user_name FROM subscription_transactions t LEFT JOIN users u ON u.id = t.user_id WHERE t.id = $1`, [req.params.id])).rows[0];
  if (!t) throw notFound('Transaction not found');
  const refunds = (await query('SELECT id, provider_refund_id, amount_minor, status, reason, created_at FROM subscription_refunds WHERE transaction_id = $1 ORDER BY created_at', [t.id])).rows;
  const events = (await query(`SELECT id, event_type, status, received_at FROM payment_webhook_events WHERE payload::text LIKE $1 ORDER BY received_at DESC LIMIT 50`, [`%${t.provider_order_id ?? 'no-order'}%`])).rows;
  ok(res, {
    ...txRow(t), planSnapshot: t.plan_snapshot, receiptSentAt: t.receipt_sent_at,
    refunds: refunds.map((r) => ({ id: r.id, providerRefundId: r.provider_refund_id, amountMinor: Number(r.amount_minor), status: r.status, reason: r.reason, createdAt: r.created_at })),
    webhookEvents: events.map((e) => ({ id: e.id, type: e.event_type, status: e.status, receivedAt: e.received_at })),
  });
}));

// ------------------------------------------------------------------ webhooks
const HOOK_SORTS = { id: 'seq_no', type: 'event_type', status: 'status', received: 'received_at' };
billingAdminRouter.get('/webhooks', validate({ query: z.object({ ...pageQuery, ...sortParams(Object.keys(HOOK_SORTS)), q: z.string().trim().max(100).optional(), status: z.enum(['received', 'processed', 'ignored', 'failed']).optional() }) }),
  asyncHandler(async (req, res) => {
    const params = []; const w = [];
    if (req.query.q) { params.push(likePattern(req.query.q)); w.push(`(event_type ILIKE $${params.length} OR event_id ILIKE $${params.length})`); }
    const counts = Object.fromEntries((await query(`SELECT status, count(*) AS n FROM payment_webhook_events ${w.length ? `WHERE ${w.join(' AND ')}` : ''} GROUP BY 1`, params)).rows.map((r) => [r.status, Number(r.n)]));
    counts.all = Object.values(counts).reduce((a, b) => a + b, 0);
    if (req.query.status) { params.push(req.query.status); w.push(`status = $${params.length}`); }
    const { rows, meta } = await pageRows(`SELECT id, seq_no, event_id, event_type, status, error, attempts, received_at, processed_at, COUNT(*) OVER() AS total FROM payment_webhook_events ${w.length ? `WHERE ${w.join(' AND ')}` : ''} ${orderBy(HOOK_SORTS, req.query, { key: 'received', order: 'desc' }, 'id')}`, params, req.query);
    ok(res, rows.map((e) => ({ id: e.id, number: Number(e.seq_no), eventId: e.event_id, type: e.event_type, status: e.status, error: e.error, attempts: e.attempts, receivedAt: e.received_at, processedAt: e.processed_at })), { ...meta, counts });
  }));

billingAdminRouter.get('/webhooks/:id', validate({ params: z.object({ id: uuid }) }), asyncHandler(async (req, res) => {
  const e = (await query('SELECT * FROM payment_webhook_events WHERE id = $1', [req.params.id])).rows[0];
  if (!e) throw notFound('Webhook event not found');
  ok(res, { id: e.id, number: Number(e.seq_no), eventId: e.event_id, type: e.event_type, status: e.status, error: e.error, attempts: e.attempts, receivedAt: e.received_at, processedAt: e.processed_at, payload: e.payload });
}));

// ------------------------------------------------------------------ settings
const settingsBody = z.object({
  graceDays: z.number().int().min(0).max(30),
  expiryReminderDays: z.array(z.number().int().min(1).max(60)).min(0).max(5),
  pendingRegistrationHours: z.number().int().min(1).max(168),
  unsupportedCountryBehavior: z.enum(['fallback', 'unavailable']),
});

billingAdminRouter.get('/settings', asyncHandler(async (_req, res) => ok(res, { settings: await billingSettings(), defaults: DEFAULT_BILLING_SETTINGS })));

billingAdminRouter.put('/settings', validate({ body: settingsBody }), asyncHandler(async (req, res) => {
  const value = { ...req.body, expiryReminderDays: [...new Set(req.body.expiryReminderDays)].sort((a, b) => b - a) };
  await withTx(async (db) => {
    await db.query(`INSERT INTO system_settings(key, value) VALUES ('billing', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [value]);
    await audit(db, act(req, 'platform.billing_settings_updated', 'system_settings', 'billing', value));
  });
  ok(res, { settings: await billingSettings() });
}));

