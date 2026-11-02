import { badRequest, notFound, AppError } from '../../utils/errors.js';
import { exponentOf, taxFor } from '../../utils/money.js';
import { billingSettings, normalizeFeatures, normalizeLimits, planHighlights } from '../../services/entitlements.js';

export const INTERVALS = ['month', 'year'];
export const INTERVAL_MONTHS = { month: 1, year: 12 };

const marketDto = (m) => ({
  countryCode: m.country_code, name: m.name, currency: m.currency_code, exponent: exponentOf(m.currency_code) ?? 2,
  callingCode: m.calling_code, taxLabel: m.tax_label, taxRatePercent: m.tax_rate_percent === null ? null : Number(m.tax_rate_percent), taxNote: m.tax_note,
  isDefault: m.is_default,
});

export async function activeMarkets(db) {
  const { rows } = await db.query(`SELECT * FROM billing_markets WHERE is_active ORDER BY sort_order, name`);
  return rows;
}

/**
 * Which market prices a request for `country`. A country we do not sell in is either priced in the default market
 * (clearly flagged, so the UI can say so) or reported as unavailable, depending on the platform setting.
 * The result never invents a price: a market with no price simply yields no price.
 */
export async function resolveMarket(db, country, settings) {
  const code = country ? String(country).toUpperCase() : null;
  const markets = await activeMarkets(db);
  const direct = code && markets.find((m) => m.country_code === code);
  if (direct) return { market: direct, requested: code, fallbackUsed: false, unavailable: false };
  const fallback = markets.find((m) => m.is_default);
  if (settings.unsupportedCountryBehavior === 'fallback' && fallback) return { market: fallback, requested: code, fallbackUsed: !!code, unavailable: false };
  return { market: fallback ?? null, requested: code, fallbackUsed: false, unavailable: true };
}

const priceDto = (p, m) => {
  const tax = taxFor(Number(p.amount_minor), m.tax_rate_percent, p.tax_inclusive);
  const total = Number(p.amount_minor) + (p.tax_inclusive ? 0 : tax);
  const amount = Number(p.amount_minor);
  const months = INTERVAL_MONTHS[p.billing_interval];
  return {
    interval: p.billing_interval, currency: p.currency_code, exponent: exponentOf(p.currency_code) ?? 2,
    amountMinor: amount, taxMinor: tax, totalMinor: total, taxInclusive: p.tax_inclusive,
    // what the price comes to per month, for showing a yearly price next to a monthly one (rounded to the currency's smallest unit)
    perMonthMinor: Math.round(amount / months), perMonthExact: amount % months === 0,
    savingPercent: null,
    taxLabel: m.tax_label, taxRatePercent: m.tax_rate_percent === null ? null : Number(m.tax_rate_percent), taxNote: m.tax_note,
  };
};

export const planDto = (p, prices, market) => {
  const byInterval = Object.fromEntries(p.billing_intervals.map((i) => {
    const row = market ? prices.find((x) => x.plan_id === p.id && x.billing_interval === i && x.country_code === market.country_code) : null;
    return [i, row ? priceDto(row, market) : null];
  }));
  // how much cheaper a month is on the yearly plan, so the page shows a figure the server calculated
  const { month, year } = byInterval;
  if (month && year && month.totalMinor > 0) {
    const saving = Math.round((1 - year.totalMinor / (month.totalMinor * INTERVAL_MONTHS.year)) * 100);
    year.savingPercent = saving > 0 ? saving : null;
  }
  return {
    code: p.code, name: p.name, description: p.description, audience: p.audience, recommended: p.is_recommended,
    intervals: p.billing_intervals, highlights: planHighlights(p), limits: normalizeLimits(p.limits), features: normalizeFeatures(p.features),
    prices: byInterval,
  };
};

/** Everything the landing page needs for one country: published plans and their configured prices. */
export async function pricingFor(db, country) {
  const settings = await billingSettings(db);
  let r = await resolveMarket(db, country, settings);
  const plans = (await db.query(`SELECT * FROM subscription_plans WHERE is_published ORDER BY sort_order, name`)).rows;
  // a country whose market has no price for any published plan is treated like an unsupported one: show the default market
  if (!r.unavailable && r.market && !r.market.is_default && settings.unsupportedCountryBehavior === 'fallback') {
    const priced = (await db.query(
      `SELECT 1 FROM plan_prices x JOIN subscription_plans p ON p.id = x.plan_id WHERE x.is_active AND p.is_published AND x.country_code = $1 LIMIT 1`, [r.market.country_code])).rowCount;
    const fallback = (await activeMarkets(db)).find((m) => m.is_default);
    if (!priced && fallback) r = { market: fallback, requested: r.requested ?? r.market.country_code, fallbackUsed: true, unavailable: false };
  }
  // when the country cannot be priced there is no price at all: never the default market's by accident
  const priced = r.unavailable ? null : r.market;
  const prices = priced ? (await db.query(`SELECT * FROM plan_prices WHERE is_active AND country_code = $1`, [r.market.country_code])).rows : [];
  return {
    requestedCountry: r.requested,
    market: priced ? marketDto(priced) : null,
    fallbackUsed: r.fallbackUsed,
    unavailable: r.unavailable,
    plans: plans.map((p) => planDto(p, prices, priced)),
  };
}

export async function marketList(db) {
  const settings = await billingSettings(db);
  return { defaultCountry: (await activeMarkets(db)).find((m) => m.is_default)?.country_code ?? null, unsupportedCountryBehavior: settings.unsupportedCountryBehavior, markets: (await activeMarkets(db)).map(marketDto) };
}

/**
 * The authoritative price for a purchase, read from the database. Nothing the browser sends is trusted except the
 * choice (plan code, interval, country); `expected` only lets us notice that the visitor saw a stale amount.
 * `forUserCurrency`: renewals/upgrades keep a customer in the market of their current subscription unless they pick another.
 */
export async function quote(db, { planCode, interval, country, expected }) {
  if (!INTERVALS.includes(interval)) throw badRequest('Choose monthly or yearly billing');
  const plan = (await db.query(`SELECT * FROM subscription_plans WHERE code = $1 AND is_published`, [planCode])).rows[0];
  if (!plan) throw notFound('That plan is not available');
  if (!plan.billing_intervals.includes(interval)) throw badRequest(`The ${plan.name} plan is not offered with ${interval === 'month' ? 'monthly' : 'yearly'} billing`);
  const settings = await billingSettings(db);
  const r = await resolveMarket(db, country, settings);
  if (r.unavailable || !r.market) throw new AppError(422, 'MARKET_UNAVAILABLE', 'Plans are not available for your country yet.');
  const price = (await db.query(
    `SELECT * FROM plan_prices WHERE plan_id = $1 AND country_code = $2 AND billing_interval = $3 AND is_active`,
    [plan.id, r.market.country_code, interval],
  )).rows[0];
  if (!price) throw new AppError(422, 'PRICE_UNAVAILABLE', `The ${plan.name} plan has no ${interval === 'month' ? 'monthly' : 'yearly'} price for ${r.market.name}.`);
  const dto = priceDto(price, r.market);
  const q = {
    plan, price, market: r.market, requestedCountry: r.requested, fallbackUsed: r.fallbackUsed,
    currency: price.currency_code, interval, amountMinor: dto.amountMinor, taxMinor: dto.taxMinor, totalMinor: dto.totalMinor,
    taxInclusive: price.tax_inclusive, dto,
  };
  if (expected && ((expected.totalMinor !== undefined && expected.totalMinor !== q.totalMinor) || (expected.currency && expected.currency !== q.currency))) {
    throw new AppError(409, 'PRICE_CHANGED', 'The price changed. Please review the new amount before paying.', { quote: publicQuote(q) });
  }
  return q;
}

/** What the browser may see of a quote. */
export const publicQuote = (q) => ({
  plan: { code: q.plan.code, name: q.plan.name }, interval: q.interval, countryCode: q.market.country_code, countryName: q.market.name,
  requestedCountry: q.requestedCountry, fallbackUsed: q.fallbackUsed, currency: q.currency, exponent: exponentOf(q.currency) ?? 2,
  amountMinor: q.amountMinor, taxMinor: q.taxMinor, totalMinor: q.totalMinor, taxInclusive: q.taxInclusive,
  taxLabel: q.market.tax_label, taxNote: q.market.tax_note,
});

/** The plan fields kept on a transaction, so history shows what was bought even after the plan is edited. */
export const planSnapshot = (plan) => ({
  code: plan.code, name: plan.name, audience: plan.audience, limits: normalizeLimits(plan.limits), features: normalizeFeatures(plan.features),
});
