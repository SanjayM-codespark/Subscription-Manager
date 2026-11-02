// Subscriptions, country pricing, Razorpay checkout, webhooks, entitlements and the admin area.
// Razorpay is an in-memory fake (billing-helpers.js): nothing here can reach the network or charge anyone.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { start, stop, apiBase, Client, newUser, newCompany, newOperator, outbox, uniq, pool, PASSWORD } from './helpers.js';
import { completePayment, fake, paymentEvent, proofFor, registerPaid, sendWebhook, startRegistration, verifyTokenFor } from './billing-helpers.js';
import { runLifecycle } from '../src/modules/billing/subscriptions.js';
import { dispatchDue } from '../src/services/dispatcher.js';
import { addDays, todayIn } from '../src/utils/dates.js';

before(async () => {
  await start();
  // earlier runs share this database: put the one global flag these tests depend on back in its seeded state
  await pool.query("UPDATE subscription_plans SET is_recommended = (code = 'professional')");
});
after(stop);

let op;
const operator = async () => (op ??= await newOperator());
const B = '/platform-admin/billing';
const mails = (email) => outbox.filter((m) => m.to === email);

/** A paid customer: signs up through the real flow, verifies the email and signs in. */
async function customer(over = {}) {
  const c = new Client();
  const email = over.email ?? `cust-${uniq()}@test.local`;
  const r = await registerPaid(c, { ...over, email });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  await c.post('/auth/verify-email', { token: verifyTokenFor(email) });
  const login = await c.post('/auth/login', { email, password: PASSWORD });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  c.csrf = login.data.csrfToken;
  c.email = email;
  c.id = r.data.user.id;
  c.personalId = (await c.get('/workspaces')).data.find((w) => w.type === 'personal').id;
  return c;
}

/** A plan of our own (published, one INR price), so tests never edit the seeded plans other files read. */
async function makePlan({ limits = {}, features = {}, amountMinor = 10000, intervals = ['month', 'year'], name } = {}) {
  const o = await operator();
  const code = `t-${uniq()}`;
  const plan = await o.post(`${B}/plans`, {
    code, name: name ?? `Test ${code}`, audience: 'business', limits, billingIntervals: intervals, isPublished: true,
    features: { companyWorkspaces: true, advancedReports: true, csvExport: true, customReminders: true, pushAlerts: true, auditHistory: true, ...features },
  });
  assert.equal(plan.status, 201, JSON.stringify(plan.body));
  for (const i of intervals) {
    const p = await o.post(`${B}/prices`, { planId: plan.data.id, countryCode: 'IN', interval: i, amountMinor: i === 'month' ? amountMinor : amountMinor * 10, taxInclusive: true });
    assert.equal(p.status, 201, JSON.stringify(p.body));
  }
  return { code, id: plan.data.id };
}

const dbUser = async (email) => (await pool.query('SELECT * FROM users WHERE email = $1', [email])).rows[0];
const dbSub = async (userId) => (await pool.query('SELECT * FROM subscriptions WHERE user_id = $1', [userId])).rows[0];

// ======================================================================== pricing by country
test('pricing: the same plan has its own configured price in each country, with the right currency', async () => {
  const c = new Client();
  const inr = (await c.get('/public/pricing?country=IN')).data;
  const usd = (await c.get('/public/pricing?country=US')).data;
  const gbp = (await c.get('/public/pricing?country=GB')).data;
  assert.equal(inr.market.currency, 'INR'); assert.equal(usd.market.currency, 'USD'); assert.equal(gbp.market.currency, 'GBP');
  const pick = (p, code, i) => p.plans.find((x) => x.code === code).prices[i];
  assert.deepEqual([pick(inr, 'professional', 'month').amountMinor, pick(inr, 'professional', 'month').currency], [39900, 'INR']);
  assert.deepEqual([pick(usd, 'professional', 'month').amountMinor, pick(usd, 'professional', 'month').currency], [799, 'USD']);
  assert.deepEqual([pick(gbp, 'professional', 'year').amountMinor, pick(gbp, 'professional', 'year').currency], [6499, 'GBP']);
  assert.notEqual(pick(inr, 'starter', 'month').amountMinor, pick(usd, 'starter', 'month').amountMinor, 'not one number with a different symbol');
  // the server works out the per-month figure of a yearly price and the saving; the page only displays them
  assert.deepEqual([pick(inr, 'professional', 'year').perMonthMinor, pick(inr, 'professional', 'year').perMonthExact, pick(inr, 'professional', 'year').savingPercent], [33325, true, 16]);
  assert.deepEqual([pick(usd, 'professional', 'year').perMonthMinor, pick(usd, 'professional', 'year').perMonthExact, pick(usd, 'professional', 'year').savingPercent], [667, false, 17]);
  assert.deepEqual([pick(inr, 'professional', 'month').perMonthMinor, pick(inr, 'professional', 'month').savingPercent], [39900, null], 'a monthly price is its own per-month amount');
  assert.equal(pick(inr, 'professional', 'year').amountMinor, 399900, 'the full yearly amount is still what is charged');
  assert.equal(inr.plans.filter((p) => p.recommended).length, 1);
  assert.deepEqual(inr.plans.map((p) => p.code).slice(0, 3), ['starter', 'professional', 'business'], 'ordered as configured');
  for (const p of inr.plans) assert.ok(p.highlights.length > 0 && p.highlights.every((h) => typeof h === 'string'));
  assert.equal((await c.get('/public/pricing?country=India')).status, 400, 'ISO codes only');
});

test('pricing: an unsupported country falls back to the default market and says so; "unavailable" mode never invents a price', async () => {
  const c = new Client();
  const z = (await c.get('/public/pricing?country=ZW')).data;
  assert.equal(z.fallbackUsed, true);
  assert.equal(z.requestedCountry, 'ZW');
  assert.equal(z.market.countryCode, 'US', 'the default market is the United States');
  const o = await operator();
  try {
    assert.equal((await o.put(`${B}/settings`, { graceDays: 3, expiryReminderDays: [7, 1], pendingRegistrationHours: 24, unsupportedCountryBehavior: 'unavailable' })).status, 200);
    const u = (await c.get('/public/pricing?country=ZW')).data;
    assert.equal(u.unavailable, true);
    assert.ok(u.plans.every((p) => Object.values(p.prices).every((x) => x === null)), 'no price at all, never zero');
    assert.equal((await startRegistration(c, { countryCode: 'ZW' })).status, 422, 'and it cannot be bought');
  } finally {
    await o.put(`${B}/settings`, { graceDays: 3, expiryReminderDays: [7, 1], pendingRegistrationHours: 24, unsupportedCountryBehavior: 'fallback' });
  }
});

test('pricing: a missing price is unavailable (null), a zero-decimal currency keeps its units, tax rules are shown', async () => {
  const o = await operator();
  const cc = 'Q' + 'ABCDEFGHJKLMNPRSTUVWXYZ'[Math.floor(Math.random() * 23)];
  await pool.query('DELETE FROM billing_markets WHERE country_code = $1', [cc]);
  const m = await o.post(`${B}/markets`, { countryCode: cc, name: 'Testland', currencyCode: 'JPY', callingCode: '+81', taxLabel: 'VAT', taxRatePercent: 10, taxNote: 'VAT is added at checkout.', isActive: true });
  assert.equal(m.status, 201, JSON.stringify(m.body));
  const plan = await makePlan();
  try {
    // no price anywhere in this market: the visitor sees the default market instead of empty cards
    assert.equal((await new Client().get(`/public/pricing?country=${cc}`)).data.market.countryCode, 'US');
    const p = await o.post(`${B}/prices`, { planId: plan.id, countryCode: cc, interval: 'month', amountMinor: 1500, taxInclusive: false });
    assert.equal(p.status, 201);
    const priced = (await new Client().get(`/public/pricing?country=${cc}`)).data.plans.find((x) => x.code === plan.code).prices.month;
    assert.deepEqual([priced.amountMinor, priced.taxMinor, priced.totalMinor, priced.taxInclusive, priced.taxLabel], [1500, 150, 1650, false, 'VAT']);
    const mixed = (await new Client().get(`/public/pricing?country=${cc}`)).data;
    assert.deepEqual([mixed.market.currency, mixed.market.exponent], ['JPY', 0]);
    assert.ok(mixed.plans.filter((x) => x.code !== plan.code).every((x) => x.prices.month === null), 'a plan with no price here is unavailable, never 0');
    // currency of a price is the country's own; a price cannot be created in another currency
    assert.equal((await o.post(`${B}/prices`, { planId: plan.id, countryCode: cc, interval: 'year', amountMinor: 0 })).status, 400);
    assert.equal((await o.post(`${B}/markets`, { countryCode: 'QZ', name: 'Bad', currencyCode: 'XXX' })).status, 400, 'unknown currency refused');
  } finally {
    await pool.query('DELETE FROM plan_prices WHERE country_code = $1', [cc]);
    await pool.query('DELETE FROM billing_markets WHERE country_code = $1', [cc]);
    await o.patch(`${B}/plans/${plan.id}`, { isPublished: false });
  }
});

test('a country with a market but no prices shows the default (US) plans, labelled; once priced it shows its own', async () => {
  const o = await operator();
  await pool.query(`DELETE FROM billing_markets WHERE country_code = 'NZ'`);
  assert.equal((await o.post(`${B}/markets`, { countryCode: 'NZ', name: 'New Zealand', currencyCode: 'NZD' })).status, 201);
  const none = (await new Client().get('/public/pricing?country=NZ')).data;
  assert.deepEqual([none.market.countryCode, none.fallbackUsed, none.requestedCountry], ['US', true, 'NZ']);
  assert.ok(none.plans.some((p) => p.prices.month?.currency === 'USD'));
  const plan = await makePlan();
  assert.equal((await o.post(`${B}/prices`, { planId: plan.id, countryCode: 'NZ', interval: 'month', amountMinor: 1500, taxInclusive: true })).status, 201);
  const priced = (await new Client().get('/public/pricing?country=NZ')).data;
  assert.deepEqual([priced.market.countryCode, priced.fallbackUsed, priced.market.currency], ['NZ', false, 'NZD']);
  await pool.query(`DELETE FROM plan_prices WHERE country_code = 'NZ'`);
  await pool.query(`DELETE FROM billing_markets WHERE country_code = 'NZ'`);
  await o.patch(`${B}/plans/${plan.id}`, { isPublished: false });
});

// ======================================================================== sign-up and payment
test('there is no free public sign-up: /auth/register needs an invitation, /auth/register-pending only creates a pending record', async () => {
  const c = new Client();
  const direct = await c.post('/auth/register', { email: `x-${uniq()}@test.local`, password: PASSWORD, fullName: 'X', phone: '+91 98765 43210' });
  assert.equal(direct.status, 403);
  assert.equal(direct.body.error.code, 'PLAN_REQUIRED');
  const email = `pend-${uniq()}@test.local`;
  const r = await startRegistration(c, { email });
  assert.equal(r.status, 201);
  assert.equal((await dbUser(email)), undefined, 'no user exists before payment');
  assert.ok(!JSON.stringify(r.body).includes('password_hash'));
  const login = await new Client().post('/auth/login', { email, password: PASSWORD });
  assert.equal(login.status, 401, 'a pending registration cannot sign in');
  assert.equal((await pool.query('SELECT count(*)::int n FROM sessions s JOIN users u ON u.id = s.user_id WHERE u.email = $1', [email])).rows[0].n, 0);
});

test('registration validation: terms are required, passwords must match, phone and email are checked on the server', async () => {
  const c = new Client();
  const bad = async (over, field) => { const r = await startRegistration(c, over); assert.equal(r.status, 400, field); assert.ok(r.body.error.details[field], `${field}: ${JSON.stringify(r.body.error.details)}`); };
  await bad({ acceptTerms: false }, 'acceptTerms');
  await bad({ confirmPassword: 'different-password-1' }, 'confirmPassword');
  await bad({ phone: 'call me' }, 'phone');
  await bad({ email: 'nope' }, 'email');
  await bad({ password: 'short', confirmPassword: 'short' }, 'password');
  await bad({ fullName: '   ' }, 'fullName');
  assert.equal((await startRegistration(c, { planCode: 'does-not-exist' })).status, 404);
  assert.equal((await startRegistration(c, { interval: 'week' })).status, 400);
});

test('the price comes from the database: amounts or currencies sent by the browser are ignored or flagged', async () => {
  const c = new Client();
  const r = await startRegistration(c, { amount: 1, amountMinor: 1, currency: 'USD', totalMinor: 1, price: 1, countryCode: 'IN' });
  assert.equal(r.status, 201);
  assert.deepEqual([r.data.quote.totalMinor, r.data.quote.currency], [14900, 'INR']);
  const order = await c.post('/payments/create-order', { registrationId: r.data.registrationId, resumeToken: r.data.resumeToken, amount: 1, currency: 'USD' });
  assert.equal(order.status, 201);
  assert.equal(order.data.amount, 14900);
  assert.equal(order.data.currency, 'INR');
  assert.equal(fake.orders.get(order.data.orderId).amount, 14900, 'the order at the provider carries the stored price');
  // a stale amount the visitor saw is not charged: they must review the new one
  const stale = await startRegistration(c, { email: `st-${uniq()}@test.local`, expectedTotalMinor: 100, expectedCurrency: 'INR' });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error.code, 'PRICE_CHANGED');
  assert.equal(stale.body.error.details.quote.totalMinor, 14900);
  const o2 = await c.post('/payments/create-order', { registrationId: r.data.registrationId, resumeToken: r.data.resumeToken, expectedTotalMinor: 99, expectedCurrency: 'INR' });
  assert.equal(o2.status, 409);
  assert.equal(o2.body.error.code, 'PRICE_CHANGED');
});

test('a verified payment activates exactly the intended account, with plan, country, currency and amount recorded', async () => {
  const a = new Client(); const b = new Client();
  const ra = (await startRegistration(a, { planCode: 'professional', interval: 'year', countryCode: 'GB' })).data;
  const emailB = `other-${uniq()}@test.local`;
  const rb = (await startRegistration(b, { email: emailB, countryCode: 'US' })).data;
  const paid = await completePayment(a, ra);
  assert.equal(paid.verify.status, 200, JSON.stringify(paid.verify.body));
  assert.deepEqual([paid.verify.data.status, paid.verify.data.activated], ['paid', true]);
  const emailA = (await pool.query('SELECT email FROM pending_registrations WHERE id = $1', [ra.registrationId])).rows[0].email;
  const ua = await dbUser(emailA);
  assert.ok(ua, 'A is active');
  assert.equal(await dbUser(emailB), undefined, 'B, who did not pay, has no account');
  const sub = await dbSub(ua.id);
  assert.equal(sub.status, 'active'); assert.equal(sub.billing_model, 'fixed_term'); assert.equal(sub.currency_code, 'GBP'); assert.equal(sub.country_code, 'GB');
  assert.equal(Math.round((new Date(sub.current_period_end) - new Date(sub.current_period_start)) / 86400000), 365);
  const tx = (await pool.query('SELECT * FROM subscription_transactions WHERE registration_id = $1', [ra.registrationId])).rows[0];
  assert.deepEqual([tx.status, tx.currency_code, tx.country_code, tx.billing_interval, Number(tx.total_minor), tx.plan_snapshot.code], ['paid', 'GBP', 'GB', 'year', 6499, 'professional']);
  assert.deepEqual([tx.user_id, tx.provider_order_id, tx.payment_method.last4], [ua.id, paid.order.data.orderId, '1111']);
  assert.ok(!JSON.stringify(tx.payment_method).includes('4111'), 'no card number is stored');
  const sent = mails(emailA);
  assert.equal(sent.length, 1);
  assert.match(sent[0].subject, /Payment received/);
  assert.match(sent[0].text, /verify-email\?token=/);
  // B's registration is still waiting and B's later payment works independently
  assert.equal((await completePayment(b, rb)).verify.status, 200);
  assert.equal((await dbSub((await dbUser(emailB)).id)).currency_code, 'USD');
});

test('failed, abandoned and unverified payments never activate an account; the same order can be retried', async () => {
  const c = new Client();
  const email = `fail-${uniq()}@test.local`;
  const reg = (await startRegistration(c, { email })).data;
  // modal closed: nothing reaches the server
  const order = await c.post('/payments/create-order', { registrationId: reg.registrationId, resumeToken: reg.resumeToken });
  assert.equal(await dbUser(email), undefined);
  assert.equal((await c.post('/payments/status', { registrationId: reg.registrationId, resumeToken: reg.resumeToken })).data.registration, 'pending_payment');
  // declined payment
  const bad = fake.pay(order.data.orderId, { status: 'failed' });
  const v = await c.post('/payments/verify', { registrationId: reg.registrationId, resumeToken: reg.resumeToken, ...proofFor(bad) });
  assert.equal(v.status, 402);
  assert.equal(v.body.error.code, 'PAYMENT_FAILED');
  assert.equal(await dbUser(email), undefined);
  const st = (await c.post('/payments/status', { registrationId: reg.registrationId, resumeToken: reg.resumeToken })).data;
  assert.deepEqual([st.registration, st.payment, st.activated], ['payment_failed', 'failed', false]);
  assert.equal(mails(email).filter((m) => /did not go through/.test(m.subject)).length, 1, 'one failure notice');
  // retry on the same order (Razorpay allows repeated attempts) succeeds without a second registration
  const again = await c.post('/payments/create-order', { registrationId: reg.registrationId, resumeToken: reg.resumeToken });
  assert.equal(again.data.orderId, order.data.orderId, 'same order is reused, no duplicate');
  const good = fake.pay(order.data.orderId);
  assert.equal((await c.post('/payments/verify', { registrationId: reg.registrationId, resumeToken: reg.resumeToken, ...proofFor(good) })).status, 200);
  assert.ok(await dbUser(email));
  assert.equal((await pool.query('SELECT count(*)::int n FROM pending_registrations WHERE email = $1', [email])).rows[0].n, 1);
});

test('invalid signatures, mismatched orders and wrong amounts are rejected and activate nothing', async () => {
  const c = new Client();
  const email = `sig-${uniq()}@test.local`;
  const reg = (await startRegistration(c, { email })).data;
  const order = (await c.post('/payments/create-order', { registrationId: reg.registrationId, resumeToken: reg.resumeToken })).data;
  const payment = fake.pay(order.orderId);
  const ref = { registrationId: reg.registrationId, resumeToken: reg.resumeToken };
  const forged = await c.post('/payments/verify', { ...ref, ...proofFor(payment), razorpay_signature: 'a'.repeat(64) });
  assert.equal(forged.status, 400); assert.equal(forged.body.error.code, 'PAYMENT_VERIFICATION_FAILED');
  assert.equal((await c.post('/payments/verify', { ...ref, ...proofFor(payment, 'wrong-secret') })).status, 400, 'signed with the wrong secret');
  assert.equal((await c.post('/payments/verify', { ...ref, razorpay_order_id: order.orderId, razorpay_payment_id: payment.id })).status, 400, 'no signature at all');
  assert.equal(await dbUser(email), undefined);
  // wrong resume token or someone else's registration id
  assert.equal((await c.post('/payments/verify', { ...ref, resumeToken: 'x'.repeat(30), ...proofFor(payment) })).status, 404);
  assert.equal((await new Client().post('/payments/create-order', { registrationId: reg.registrationId, resumeToken: 'y'.repeat(30) })).status, 404);
  // the provider says the payment is for a different amount than we quoted
  const cheap = fake.pay(order.orderId, { amount: 100 });
  const mismatch = await c.post('/payments/verify', { ...ref, ...proofFor(cheap) });
  assert.equal(mismatch.status, 400); assert.equal(mismatch.body.error.code, 'PAYMENT_MISMATCH');
  // a payment that belongs to a different order, even with a signature that matches the ids
  const other = (await startRegistration(c, { email: `o-${uniq()}@test.local` })).data;
  const otherOrder = (await c.post('/payments/create-order', { registrationId: other.registrationId, resumeToken: other.resumeToken })).data;
  const foreign = fake.pay(otherOrder.orderId);
  const swapped = await c.post('/payments/verify', { ...ref, razorpay_order_id: order.orderId, razorpay_payment_id: foreign.id, razorpay_signature: proofFor({ order_id: order.orderId, id: foreign.id }).razorpay_signature });
  assert.equal(swapped.status, 400); assert.equal(swapped.body.error.code, 'PAYMENT_MISMATCH');
  assert.equal(await dbUser(email), undefined);
  assert.equal((await dbUser((await pool.query('SELECT email FROM pending_registrations WHERE id = $1', [other.registrationId])).rows[0].email)), undefined);
  assert.equal((await pool.query(`SELECT status FROM subscription_transactions WHERE provider_order_id = $1`, [order.orderId])).rows[0].status, 'created');
});

test('an authorized (not yet captured) payment is captured with the exact stored amount before anything is activated', async () => {
  const c = new Client();
  const email = `auth-${uniq()}@test.local`;
  const reg = (await startRegistration(c, { email })).data;
  const order = (await c.post('/payments/create-order', { registrationId: reg.registrationId, resumeToken: reg.resumeToken })).data;
  const calls = fake.captureCalls;
  const p = fake.pay(order.orderId, { status: 'authorized' });
  const v = await c.post('/payments/verify', { registrationId: reg.registrationId, resumeToken: reg.resumeToken, ...proofFor(p) });
  assert.equal(v.status, 200);
  assert.equal(fake.captureCalls, calls + 1);
  assert.ok(await dbUser(email));
});

test('repeat and concurrent registrations for one email never create two accounts or two open registrations', async () => {
  const c = new Client();
  const email = `dup-${uniq()}@test.local`;
  const first = (await startRegistration(c, { email })).data;
  const second = (await startRegistration(c, { email, planCode: 'professional' })).data;
  assert.equal(second.registrationId, first.registrationId, 'the open registration is refreshed, not duplicated');
  assert.equal((await c.post('/payments/create-order', { registrationId: first.registrationId, resumeToken: first.resumeToken })).status, 404, 'the old browser token stopped working');
  assert.equal(second.quote.plan.code, 'professional');
  const racers = await Promise.all(Array.from({ length: 6 }, () => startRegistration(new Client(), { email: `race-${email}` })));
  assert.ok(racers.every((r) => r.status === 201), JSON.stringify(racers.map((r) => r.status)));
  assert.equal((await pool.query(`SELECT count(*)::int n FROM pending_registrations WHERE email = $1 AND status IN ('pending_payment','payment_failed')`, [`race-${email}`])).rows[0].n, 1);
  assert.equal((await completePayment(c, second)).verify.status, 200);
  const late = await startRegistration(new Client(), { email });
  assert.equal(late.status, 409);
  assert.equal(late.body.error.code, 'EMAIL_EXISTS');
  assert.equal((await pool.query('SELECT count(*)::int n FROM users WHERE email = $1', [email])).rows[0].n, 1);
});

test('changing country or plan needs a new validated quote; the old unpaid order is voided', async () => {
  const c = new Client();
  const reg = (await startRegistration(c, { countryCode: 'IN' })).data;
  const o1 = (await c.post('/payments/create-order', { registrationId: reg.registrationId, resumeToken: reg.resumeToken })).data;
  const q = await c.post('/payments/requote', { registrationId: reg.registrationId, resumeToken: reg.resumeToken, countryCode: 'US' });
  assert.equal(q.status, 200);
  assert.deepEqual([q.data.quote.currency, q.data.quote.totalMinor, q.data.quote.countryCode], ['USD', 299, 'US']);
  assert.equal((await pool.query('SELECT status FROM subscription_transactions WHERE provider_order_id = $1', [o1.orderId])).rows[0].status, 'cancelled');
  const o2 = (await c.post('/payments/create-order', { registrationId: reg.registrationId, resumeToken: reg.resumeToken })).data;
  assert.notEqual(o2.orderId, o1.orderId);
  assert.deepEqual([o2.amount, o2.currency], [299, 'USD']);
  assert.equal((await c.post('/payments/requote', { registrationId: reg.registrationId, resumeToken: reg.resumeToken, planCode: 'business', interval: 'year' })).data.quote.totalMinor, 19999);
  assert.equal((await c.post('/payments/requote', { registrationId: reg.registrationId, resumeToken: reg.resumeToken, countryCode: 'ZZZ' })).status, 400);
});

test('if the price changes after the quote, the order is not created until the visitor sees the new amount', async () => {
  const o = await operator();
  const plan = await makePlan({ amountMinor: 20000 });
  const c = new Client();
  const reg = (await startRegistration(c, { planCode: plan.code })).data;
  const price = (await o.get(`${B}/prices?planId=${plan.id}&country=IN&interval=month`)).data[0];
  await o.patch(`${B}/prices/${price.id}`, { amountMinor: 25000 });
  const order = await c.post('/payments/create-order', { registrationId: reg.registrationId, resumeToken: reg.resumeToken });
  assert.equal(order.status, 409); assert.equal(order.body.error.code, 'PRICE_CHANGED'); assert.equal(order.body.error.details.quote.totalMinor, 25000);
  assert.equal((await c.post('/payments/requote', { registrationId: reg.registrationId, resumeToken: reg.resumeToken })).data.quote.totalMinor, 25000);
  const ok = await completePayment(c, reg);
  assert.equal(ok.verify.status, 200);
  // history keeps what was charged even when the price moves again
  await o.patch(`${B}/prices/${price.id}`, { amountMinor: 99000 });
  assert.equal(Number((await pool.query('SELECT total_minor FROM subscription_transactions WHERE provider_order_id = $1', [ok.order.data.orderId])).rows[0].total_minor), 25000);
  await o.patch(`${B}/plans/${plan.id}`, { isPublished: false });
});

test('provider outage creates no order and no charge record, and says so', async () => {
  const c = new Client();
  const reg = (await startRegistration(c)).data;
  fake.failNextOrder = true;
  const r = await c.post('/payments/create-order', { registrationId: reg.registrationId, resumeToken: reg.resumeToken });
  assert.ok(r.status >= 500, String(r.status));
  assert.equal((await pool.query('SELECT count(*)::int n FROM subscription_transactions WHERE registration_id = $1', [reg.registrationId])).rows[0].n, 0);
  assert.equal((await c.post('/payments/create-order', { registrationId: reg.registrationId, resumeToken: reg.resumeToken })).status, 201, 'a later attempt works');
});

// ======================================================================== webhooks
test('webhooks: signature is checked on the raw body; bad signatures are refused and not stored', async () => {
  const c = new Client();
  const reg = (await startRegistration(c)).data;
  const order = (await c.post('/payments/create-order', { registrationId: reg.registrationId, resumeToken: reg.resumeToken })).data;
  const p = fake.pay(order.orderId);
  const before = (await pool.query('SELECT count(*)::int n FROM payment_webhook_events')).rows[0].n;
  const bad = await sendWebhook(apiBase(), paymentEvent('payment.captured', p), { signature: 'f'.repeat(64) });
  assert.equal(bad.status, 400);
  const wrongSecret = await sendWebhook(apiBase(), paymentEvent('payment.captured', p), { secret: 'not-the-secret' });
  assert.equal(wrongSecret.status, 400);
  assert.equal((await pool.query('SELECT count(*)::int n FROM payment_webhook_events')).rows[0].n, before, 'forged events leave no trace in the event table');
  assert.equal((await pool.query('SELECT status FROM subscription_transactions WHERE provider_order_id = $1', [order.orderId])).rows[0].status, 'created');
  const noSig = await fetch(`${apiBase()}/payments/webhook`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(noSig.status, 400);
});

test('webhooks: a captured payment alone activates the account (browser never came back); retries do not duplicate anything', async () => {
  const c = new Client();
  const email = `hook-${uniq()}@test.local`;
  const reg = (await startRegistration(c, { email })).data;
  const order = (await c.post('/payments/create-order', { registrationId: reg.registrationId, resumeToken: reg.resumeToken })).data;
  const p = fake.pay(order.orderId);
  const ev = paymentEvent('payment.captured', p);
  const first = await sendWebhook(apiBase(), ev);
  assert.equal(first.status, 200); assert.equal(first.body.duplicate, false);
  const user = await dbUser(email);
  assert.ok(user);
  const dup = await sendWebhook(apiBase(), ev, { eventId: first.eventId });
  assert.equal(dup.status, 200); assert.equal(dup.body.duplicate, true);
  const again = await sendWebhook(apiBase(), ev); // same payment, new event id
  assert.equal(again.status, 200);
  // the browser also reports back later: still one of everything
  assert.equal((await c.post('/payments/verify', { registrationId: reg.registrationId, resumeToken: reg.resumeToken, ...proofFor(p) })).status, 200);
  const count = async (sql, args) => (await pool.query(sql, args)).rows[0].n;
  assert.equal(await count('SELECT count(*)::int n FROM users WHERE email = $1', [email]), 1);
  assert.equal(await count(`SELECT count(*)::int n FROM subscription_transactions WHERE registration_id = $1 AND status = 'paid'`, [reg.registrationId]), 1);
  assert.equal(await count(`SELECT count(*)::int n FROM subscription_events WHERE user_id = $1 AND type = 'activated'`, [user.id]), 1);
  assert.equal(await count(`SELECT count(*)::int n FROM payment_webhook_events WHERE event_id = $1`, [first.eventId]), 1);
  assert.equal(await count('SELECT count(*)::int n FROM workspaces WHERE created_by = $1', [user.id]), 1);
  assert.equal(mails(email).length, 1, 'exactly one receipt/activation email');
});

test('webhooks: events arriving out of order never undo a success; failures and unknown orders are handled', async () => {
  const c = new Client();
  const email = `ooo-${uniq()}@test.local`;
  const reg = (await startRegistration(c, { email })).data;
  const order = (await c.post('/payments/create-order', { registrationId: reg.registrationId, resumeToken: reg.resumeToken })).data;
  const failed = fake.pay(order.orderId, { status: 'failed' });
  const good = fake.pay(order.orderId);
  assert.equal((await sendWebhook(apiBase(), paymentEvent('payment.captured', good))).status, 200);
  assert.equal((await sendWebhook(apiBase(), paymentEvent('payment.failed', failed))).status, 200, 'a late failure of an earlier attempt');
  assert.equal((await pool.query('SELECT status FROM subscription_transactions WHERE provider_order_id = $1', [order.orderId])).rows[0].status, 'paid');
  assert.ok(await dbUser(email));
  // unknown order and unknown event types are acknowledged, not retried forever
  const unknown = await sendWebhook(apiBase(), paymentEvent('payment.captured', { id: 'pay_x', order_id: 'order_nope', amount: 1, currency: 'INR', status: 'captured' }));
  assert.equal(unknown.status, 200);
  assert.equal((await sendWebhook(apiBase(), { event: 'subscription.charged', payload: {} })).status, 200);
  // a captured event with the wrong amount is acknowledged but does nothing
  const reg2 = (await startRegistration(c, { email: `wrong-${uniq()}@test.local` })).data;
  const o2 = (await c.post('/payments/create-order', { registrationId: reg2.registrationId, resumeToken: reg2.resumeToken })).data;
  const bad = await sendWebhook(apiBase(), paymentEvent('payment.captured', fake.pay(o2.orderId, { amount: 5 })));
  assert.equal(bad.status, 200);
  assert.equal((await pool.query('SELECT status FROM subscription_transactions WHERE provider_order_id = $1', [o2.orderId])).rows[0].status, 'created');
  assert.equal((await pool.query(`SELECT status FROM payment_webhook_events WHERE event_id = $1`, [bad.eventId])).rows[0].status, 'failed');
});

test('webhooks: a failure event records the reason once and keeps the registration retryable', async () => {
  const c = new Client();
  const email = `hf-${uniq()}@test.local`;
  const reg = (await startRegistration(c, { email })).data;
  const order = (await c.post('/payments/create-order', { registrationId: reg.registrationId, resumeToken: reg.resumeToken })).data;
  const ev = paymentEvent('payment.failed', fake.pay(order.orderId, { status: 'failed' }));
  await sendWebhook(apiBase(), ev); await sendWebhook(apiBase(), ev);
  const tx = (await pool.query('SELECT * FROM subscription_transactions WHERE provider_order_id = $1', [order.orderId])).rows[0];
  assert.deepEqual([tx.status, tx.failure_code, tx.failure_reason], ['failed', 'BAD_REQUEST_ERROR', 'Payment declined by the bank']);
  assert.equal(mails(email).filter((m) => /did not go through/.test(m.subject)).length, 1);
  assert.equal(await dbUser(email), undefined);
  assert.equal((await completePayment(c, reg)).verify.status, 200, 'retry works');
});

test('refund webhooks record refunds, mark partial/full status and keep net amounts right', async () => {
  const c = new Client();
  const cust = await customer({ planCode: 'starter' });
  const tx = (await pool.query(`SELECT * FROM subscription_transactions WHERE user_id = $1`, [cust.id])).rows[0];
  const refund = (status, amount, id = 'rfnd_' + uniq()) => ({ event: `refund.${status}`, payload: { refund: { entity: { id, payment_id: tx.provider_payment_id, amount, currency: tx.currency_code, status } } } });
  const r1 = refund('processed', 4900, 'rfnd_a' + uniq());
  assert.equal((await sendWebhook(apiBase(), r1)).status, 200);
  let row = (await pool.query('SELECT status, refunded_minor FROM subscription_transactions WHERE id = $1', [tx.id])).rows[0];
  assert.deepEqual([row.status, Number(row.refunded_minor)], ['partially_refunded', 4900]);
  assert.equal((await sendWebhook(apiBase(), refund('processed', 10000))).status, 200);
  row = (await pool.query('SELECT status, refunded_minor FROM subscription_transactions WHERE id = $1', [tx.id])).rows[0];
  assert.deepEqual([row.status, Number(row.refunded_minor)], ['refunded', 14900], 'capped at what was charged');
  void c;
});

// ======================================================================== lifecycle and access
test('an expired subscription is read-only: data stays visible, changes and reminders stop; renewing restores access', async () => {
  const cust = await customer({ planCode: 'starter' });
  const base = `/workspaces/${cust.personalId}`;
  const mk = (name) => cust.post(`${base}/renewals`, { name, startDate: addDays(todayIn('UTC'), -30), expiryDate: addDays(todayIn('UTC'), 20), frequency: 'yearly', expectedCost: '10', currency: 'USD' });
  const r = await mk('Domain');
  assert.equal(r.status, 201);
  await pool.query(`UPDATE subscriptions SET current_period_end = now() - interval '10 days' WHERE user_id = $1`, [cust.id]); // past the 3-day grace
  const blocked = await mk('Another');
  assert.equal(blocked.status, 402); assert.equal(blocked.body.error.code, 'SUBSCRIPTION_REQUIRED');
  assert.equal((await cust.patch(`${base}/renewals/${r.data.id}`, { name: 'x' })).status, 402);
  assert.equal((await cust.post(`${base}/renewals/${r.data.id}/complete`, {})).status, 402);
  assert.equal((await cust.get(`${base}/renewals`)).status, 200, 'data is still readable');
  assert.equal((await cust.get(`${base}/dashboard`)).status, 200);
  assert.equal((await cust.get(`${base}/entitlements`)).data.mode, 'restricted');
  const ent = (await cust.get('/subscriptions/me')).data.subscription;
  assert.deepEqual([ent.status, ent.accessMode], ['expired', 'restricted']);
  // reminders are paused for ended subscriptions
  await pool.query(`UPDATE notifications SET scheduled_for = now(), next_attempt_at = now() WHERE renewal_id = $1 AND status = 'pending'`, [r.data.id]);
  await dispatchDue({ sendMail: async () => ({ provider: 'mock' }) }, 500);
  const rows = (await pool.query(`SELECT status, last_error FROM notifications WHERE renewal_id = $1 AND kind = 'reminder' AND status NOT IN ('pending','cancelled')`, [r.data.id])).rows;
  assert.ok(rows.length > 0 && rows.every((n) => n.status === 'skipped' && /subscription inactive/.test(n.last_error)), JSON.stringify(rows));
  // renewing through checkout restores full access
  const co = await cust.post('/subscriptions/me/checkout', { planCode: 'starter', interval: 'month', countryCode: 'IN' });
  assert.equal(co.status, 201);
  const p = fake.pay(co.data.orderId);
  const v = await cust.post('/subscriptions/me/verify', proofFor(p));
  assert.equal(v.status, 200, JSON.stringify(v.body));
  assert.equal((await mk('After renewal')).status, 201);
  const sub = await dbSub(cust.id);
  assert.equal(sub.status, 'active');
  assert.ok(new Date(sub.current_period_end) > new Date());
});

test('grace period keeps full access with a past_due status; cancellation keeps access until the term ends', async () => {
  const cust = await customer({ planCode: 'starter' });
  const base = `/workspaces/${cust.personalId}`;
  const mk = () => cust.post(`${base}/renewals`, { name: 'G', startDate: addDays(todayIn('UTC'), -30), expiryDate: addDays(todayIn('UTC'), 20), frequency: 'yearly', expectedCost: '1', currency: 'USD' });
  await pool.query(`UPDATE subscriptions SET current_period_end = now() - interval '1 day' WHERE user_id = $1`, [cust.id]);
  assert.equal((await mk()).status, 201, 'inside the grace window');
  const grace = (await cust.get('/subscriptions/me')).data.subscription;
  assert.deepEqual([grace.status, grace.accessMode], ['past_due', 'grace']);
  // cancel mid-term
  await pool.query(`UPDATE subscriptions SET current_period_end = now() + interval '10 days' WHERE user_id = $1`, [cust.id]);
  const cancelled = (await cust.post('/subscriptions/me/cancel', {})).data.subscription;
  assert.deepEqual([cancelled.status, cancelled.cancelAtPeriodEnd, cancelled.accessMode], ['cancelled', true, 'full']);
  assert.equal((await mk()).status, 201, 'cancelled subscription keeps working until the end');
  assert.equal(mails(cust.email).filter((m) => /cancelled/.test(m.subject)).length, 1);
  await cust.post('/subscriptions/me/cancel', {}); // repeat: no second email
  assert.equal(mails(cust.email).filter((m) => /cancelled/.test(m.subject)).length, 1);
  assert.equal((await cust.post('/subscriptions/me/resume', {})).data.subscription.status, 'active');
  await cust.post('/subscriptions/me/cancel', {});
  await pool.query(`UPDATE subscriptions SET current_period_end = now() - interval '1 minute' WHERE user_id = $1`, [cust.id]);
  assert.equal((await mk()).status, 402, 'a cancelled subscription has no grace period once the term ends');
  assert.equal((await cust.get('/subscriptions/me')).data.subscription.status, 'expired');
  // history is kept
  const hist = (await cust.get('/subscriptions/me/history')).data;
  assert.ok(hist.some((e) => e.type === 'activated') && hist.some((e) => e.type === 'cancelled'));
  const pays = await cust.get('/payments/me');
  assert.equal(pays.data.length, 1);
  assert.ok(!JSON.stringify(pays.body).includes('order_'), 'customers do not see provider ids');
});

test('worker lifecycle: expiry reminders go out once, ended terms become past_due then expired, unpaid registrations expire', async () => {
  const cust = await customer({ planCode: 'starter' });
  await pool.query(`UPDATE subscriptions SET current_period_end = now() + interval '5 days' WHERE user_id = $1`, [cust.id]);
  const subject = (re) => mails(cust.email).filter((m) => re.test(m.subject)).length;
  const r1 = await runLifecycle(); const r2 = await runLifecycle();
  assert.ok(r1.reminders >= 1);
  assert.equal(r2.reminders, 0);
  assert.equal(subject(/ends in/), 1, 'the 7-day reminder, once');
  // term ended -> past_due inside grace, expired after it
  await pool.query(`UPDATE subscriptions SET current_period_end = now() - interval '1 day' WHERE user_id = $1`, [cust.id]);
  await runLifecycle();
  assert.equal((await dbSub(cust.id)).status, 'past_due');
  await pool.query(`UPDATE subscriptions SET current_period_end = now() - interval '9 days' WHERE user_id = $1`, [cust.id]);
  await runLifecycle(); await runLifecycle();
  assert.equal((await dbSub(cust.id)).status, 'expired');
  assert.equal(subject(/has ended/), 1, 'expired notice once');
  // unpaid registrations
  const c = new Client();
  const reg = (await startRegistration(c)).data;
  await pool.query(`UPDATE pending_registrations SET expires_at = now() - interval '1 minute' WHERE id = $1`, [reg.registrationId]);
  await runLifecycle();
  const row = (await pool.query('SELECT status, password_hash FROM pending_registrations WHERE id = $1', [reg.registrationId])).rows[0];
  assert.deepEqual([row.status, row.password_hash], ['expired', null], 'the password hash is not kept');
  assert.equal((await c.post('/payments/create-order', { registrationId: reg.registrationId, resumeToken: reg.resumeToken })).status, 409);
});

test('upgrade: paying for a different plan switches the plan now and records the change', async () => {
  const cust = await customer({ planCode: 'starter' });
  assert.equal((await cust.post(`/workspaces`, { name: 'Nope', timezone: 'UTC', currency: 'USD' })).status, 402, 'starter has no company workspaces');
  const co = await cust.post('/subscriptions/me/checkout', { planCode: 'business', interval: 'month' });
  assert.equal(co.status, 201); assert.equal(co.data.amount, 99900);
  assert.equal((await cust.post('/subscriptions/me/verify', proofFor(fake.pay(co.data.orderId)))).status, 200);
  assert.equal((await cust.post(`/workspaces`, { name: 'Now yes', timezone: 'UTC', currency: 'USD' })).status, 201);
  const hist = (await cust.get('/subscriptions/me/history')).data;
  assert.ok(hist.some((e) => e.type === 'plan_changed'));
  // someone else's order cannot be verified with my session
  const other = await customer({ planCode: 'starter' });
  const oc = await other.post('/subscriptions/me/checkout', { planCode: 'starter', interval: 'month' });
  assert.equal((await cust.post('/subscriptions/me/verify', proofFor(fake.pay(oc.data.orderId)))).status, 404);
});

// ======================================================================== entitlements
test('plan limits are enforced by the API: renewals, categories, companies, members', async () => {
  const o = await operator();
  const plan = await makePlan({ limits: { maxActiveRenewals: 2, maxCustomCategories: 1, maxCompanies: 1, maxMembers: 2 } });
  const cust = await customer({ planCode: plan.code });
  const wid = await newCompany(cust);
  const base = `/workspaces/${wid}`;
  const mk = (n) => cust.post(`${base}/renewals`, { name: n, startDate: addDays(todayIn('UTC'), -30), expiryDate: addDays(todayIn('UTC'), 20), frequency: 'yearly', expectedCost: '1', currency: 'USD' });
  assert.equal((await mk('a')).status, 201); const second = await mk('b'); assert.equal(second.status, 201);
  const third = await mk('c');
  assert.equal(third.status, 402); assert.equal(third.body.error.code, 'PLAN_LIMIT_REACHED'); assert.match(third.body.error.message, /up to 2/);
  assert.equal((await cust.post(`${base}/renewals/${second.data.id}/cancel`, {})).status, 200);
  assert.equal((await mk('d')).status, 201, 'cancelling frees a slot');
  assert.equal((await cust.post(`${base}/categories`, { name: `Cat ${uniq()}`, color: '#112233' })).status, 201);
  assert.equal((await cust.post(`${base}/categories`, { name: `Cat ${uniq()}`, color: '#112233' })).status, 402);
  assert.equal((await cust.post('/workspaces', { name: 'Second company', timezone: 'UTC', currency: 'USD' })).status, 402, 'maxCompanies = 1');
  // members: owner + 1 invited = 2; the next invitation is over the limit
  assert.equal((await cust.post(`${base}/invitations`, { email: `m1-${uniq()}@test.local`, role: 'member' })).status, 201);
  const over = await cust.post(`${base}/invitations`, { email: `m2-${uniq()}@test.local`, role: 'member' });
  assert.equal(over.status, 402); assert.equal(over.body.error.code, 'PLAN_LIMIT_REACHED');
  // changing the plan in admin changes behaviour at once
  await o.patch(`${B}/plans/${plan.id}`, { limits: { maxActiveRenewals: 10, maxCustomCategories: 5, maxCompanies: 3, maxMembers: 10 } });
  assert.equal((await mk('e')).status, 201);
  assert.equal((await cust.post(`${base}/invitations`, { email: `m3-${uniq()}@test.local`, role: 'member' })).status, 201);
  const sum = (await cust.get(`${base}/entitlements`)).data;
  assert.equal(sum.usage.maxActiveRenewals, 3); assert.equal(sum.limits.maxActiveRenewals, 10); assert.equal(sum.plan.code, plan.code);
  await o.patch(`${B}/plans/${plan.id}`, { isPublished: false });
});

test('plan limits cannot be beaten by parallel requests', async () => {
  const plan = await makePlan({ limits: { maxActiveRenewals: 3 } });
  const cust = await customer({ planCode: plan.code });
  const base = `/workspaces/${cust.personalId}`;
  const body = { startDate: addDays(todayIn('UTC'), -30), expiryDate: addDays(todayIn('UTC'), 20), frequency: 'yearly', expectedCost: '1', currency: 'USD' };
  const results = await Promise.all(Array.from({ length: 8 }, (_, i) => cust.post(`${base}/renewals`, { ...body, name: `p${i}` })));
  assert.equal(results.filter((r) => r.status === 201).length, 3);
  assert.equal((await pool.query(`SELECT count(*)::int n FROM renewals WHERE workspace_id = $1`, [cust.personalId])).rows[0].n, 3);
});

test('paid features follow the plan: advanced reports, CSV, audit history, custom reminders, browser alerts', async () => {
  const starter = await customer({ planCode: 'starter' });
  const sb = `/workspaces/${starter.personalId}`;
  assert.equal((await starter.get(`${sb}/reports/upcoming`)).status, 200);
  const adv = await starter.get(`${sb}/reports/cost-by-category`);
  assert.equal(adv.status, 402); assert.equal(adv.body.error.code, 'FEATURE_NOT_AVAILABLE');
  assert.equal((await starter.get(`${sb}/reports/upcoming?format=csv`)).status, 402);
  assert.equal((await starter.put(`${sb}/reminder-rules`, { days: [10, 2] })).status, 402);
  assert.equal((await starter.get(`${sb}/reminder-rules`)).status, 200, 'the default schedule is still shown');
  const cat = (await starter.get(`${sb}/reports`)).data;
  assert.equal(cat.find((r) => r.type === 'upcoming').locked, false);
  assert.equal(cat.find((r) => r.type === 'cost-by-category').locked, true);
  const pro = await customer({ planCode: 'professional' });
  const pb = `/workspaces/${pro.personalId}`;
  assert.equal((await pro.get(`${pb}/reports/cost-by-category`)).status, 200);
  assert.equal((await pro.get(`${pb}/reports/upcoming?format=csv`)).status, 200);
  assert.equal((await pro.put(`${pb}/reminder-rules`, { days: [10, 2] })).status, 200);
  const biz = await customer({ planCode: 'business' });
  const wid = await newCompany(biz);
  assert.equal((await biz.get(`/workspaces/${wid}/audit-logs`)).status, 200);
  const proCo = await customer({ planCode: 'professional' });
  assert.equal((await proCo.post('/workspaces', { name: 'No', timezone: 'UTC', currency: 'USD' })).status, 402);
  // a starter user's browser alert is not delivered
  const base2 = starter.personalId;
  await starter.post(`/devices`, { platform: 'web', token: 'w'.repeat(40) });
  const rn = (await starter.post(`/workspaces/${base2}/renewals`, { name: 'R', startDate: addDays(todayIn('UTC'), -300), expiryDate: todayIn('UTC'), frequency: 'yearly', expectedCost: '1', currency: 'USD' })).data;
  await pool.query(`UPDATE notifications SET scheduled_for = now(), next_attempt_at = now() WHERE renewal_id = $1 AND status = 'pending'`, [rn.id]);
  await dispatchDue({ sendMail: async () => ({ provider: 'mock' }) }, 500);
  const push = (await pool.query(`SELECT status, last_error FROM notifications WHERE renewal_id = $1 AND channel = 'push' AND kind = 'reminder'`, [rn.id])).rows[0];
  assert.deepEqual([push.status, push.last_error], ['skipped', 'plan does not include browser alerts']);
});

test('invited members use the company owner\'s plan; their own personal workspace is read-only until they subscribe', async () => {
  const owner = await customer({ planCode: 'business' });
  const wid = await newCompany(owner);
  const email = `inv-${uniq()}@test.local`;
  await owner.post(`/workspaces/${wid}/invitations`, { email, role: 'member' });
  const mail = [...outbox].reverse().find((m) => m.to === email && /invited/.test(m.subject));
  const token = /token=([\w-]+)/.exec(mail.text)[1];
  const guest = new Client();
  const reg = await guest.post('/auth/register', { email, password: PASSWORD, fullName: 'Guest', phone: '+91 98765 43210', inviteToken: token });
  assert.equal(reg.status, 201);
  const login = await guest.post('/auth/login', { email, password: PASSWORD });
  guest.csrf = login.data.csrfToken;
  assert.equal((await guest.post('/workspaces/invitations/accept', { token })).status, 200);
  const personal = (await guest.get('/workspaces')).data.find((w) => w.type === 'personal').id;
  const ownerSees = await owner.post(`/workspaces/${wid}/renewals`, { name: 'Company item', startDate: addDays(todayIn('UTC'), -30), expiryDate: addDays(todayIn('UTC'), 20), frequency: 'yearly', expectedCost: '1', currency: 'USD', assignedUserId: reg.data.user.id });
  assert.equal(ownerSees.status, 201);
  assert.equal((await guest.get(`/workspaces/${wid}/renewals`)).status, 200);
  const own = await guest.post(`/workspaces/${personal}/renewals`, { name: 'Mine', startDate: addDays(todayIn('UTC'), -30), expiryDate: addDays(todayIn('UTC'), 20), frequency: 'yearly', expectedCost: '1', currency: 'USD' });
  assert.equal(own.status, 402, 'no subscription of their own');
  assert.equal((await guest.get('/subscriptions/me')).data.subscription, null);
});

// ======================================================================== admin area
test('admin: only platform operators reach billing administration; customers and visitors get nothing', async () => {
  const cust = await customer({ planCode: 'starter' });
  for (const path of ['/overview', '/plans', '/markets', '/prices', '/subscriptions', '/transactions', '/transactions/export.csv', '/webhooks', '/settings']) {
    assert.equal((await new Client().get(`${B}${path}`)).status, 401, `visitor ${path}`);
    assert.equal((await cust.get(`${B}${path}`)).status, 401, `customer ${path}`);
  }
  assert.equal((await cust.post(`${B}/plans`, { code: 'hack', name: 'x', audience: 'personal', billingIntervals: ['month'] })).status, 401);
  const o = await operator();
  for (const path of ['/overview', '/plans', '/markets', '/prices', '/subscriptions', '/transactions', '/webhooks', '/settings']) assert.equal((await o.get(`${B}${path}`)).status, 200, path);
});

test('admin transactions: numbered rows, real totals per currency, server-side filters, detail and CSV', async () => {
  const o = await operator();
  const inrC = await customer({ planCode: 'professional', countryCode: 'IN' });
  const usdC = await customer({ planCode: 'starter', countryCode: 'US', interval: 'year' });
  // one failed payment too
  const c = new Client();
  const reg = (await startRegistration(c, { email: `adm-fail-${uniq()}@test.local` })).data;
  const ord = (await c.post('/payments/create-order', { registrationId: reg.registrationId, resumeToken: reg.resumeToken })).data;
  await c.post('/payments/verify', { registrationId: reg.registrationId, resumeToken: reg.resumeToken, ...proofFor(fake.pay(ord.orderId, { status: 'failed' })) });

  const list = await o.get(`${B}/transactions?pageSize=100`);
  assert.equal(list.status, 200);
  assert.deepEqual(Object.keys(list.body.meta).slice(0, 6), ['page', 'pageSize', 'total', 'totalPages', 'hasNextPage', 'hasPreviousPage']);
  assert.equal(list.data.length, Math.min(100, list.body.meta.total));
  const ids = list.data.map((t) => t.number);
  assert.deepEqual(ids, [...ids].sort((a, b) => b - a), 'newest first by record number');
  const row = list.data.find((t) => t.userId === inrC.id);
  assert.deepEqual([row.status, row.currency, row.totalMinor, row.country, row.plan, row.email], ['paid', 'INR', 39900, 'IN', 'Professional', inrC.email]);
  assert.ok(row.orderId.startsWith('order_') && row.paymentId.startsWith('pay_'));
  assert.ok(!JSON.stringify(list.body).includes('4111111111111111'), 'no card number anywhere');
  const cur = Object.fromEntries(list.body.meta.totals.map((t) => [t.currency, t]));
  assert.ok(cur.INR && cur.USD, 'one total per currency, never mixed');
  assert.equal(cur.INR.grossMinor - cur.INR.refundedMinor, cur.INR.netMinor);
  assert.ok(list.body.meta.counts.failed >= 1 && list.body.meta.counts.paid >= 2 && list.body.meta.counts.all === list.body.meta.total);

  const only = async (qs) => (await o.get(`${B}/transactions?pageSize=100&${qs}`)).data;
  assert.ok((await only('status=failed')).every((t) => t.status === 'failed'));
  assert.ok((await only('currency=USD')).every((t) => t.currency === 'USD'));
  assert.ok((await only('country=US')).some((t) => t.userId === usdC.id));
  assert.deepEqual((await only(`userId=${usdC.id}`)).map((t) => t.email), [usdC.email]);
  assert.deepEqual((await only(`q=${encodeURIComponent(inrC.email)}`)).map((t) => t.userId), [inrC.id]);
  assert.deepEqual((await only(`q=${row.orderId}`)).map((t) => t.id), [row.id]);
  assert.equal((await only('from=2999-01-01')).length, 0);
  assert.ok((await only(`from=${todayIn('UTC')}&to=${todayIn('UTC')}`)).length >= 3);
  const planId = (await o.get(`${B}/plans?pageSize=100`)).data.find((p) => p.code === 'starter').id;
  assert.ok((await only(`planId=${planId}`)).every((t) => t.plan === 'Starter'));
  const p1 = await o.get(`${B}/transactions?pageSize=2&page=1`);
  const p2 = await o.get(`${B}/transactions?pageSize=2&page=2`);
  assert.equal(p1.data.length, 2); assert.notDeepEqual(p1.data.map((t) => t.id), p2.data.map((t) => t.id));
  assert.equal(p1.body.meta.total, p2.body.meta.total);
  assert.equal((await o.get(`${B}/transactions?sort=amount&order=asc&pageSize=100`)).data.map((t) => t.totalMinor).every((v, i, a) => i === 0 || a[i - 1] <= v), true);
  assert.equal((await o.get(`${B}/transactions?sort=password`)).status, 400);
  assert.equal((await o.get(`${B}/transactions?status=refunded_maybe`)).status, 400);

  const detail = await o.get(`${B}/transactions/${row.id}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.data.planSnapshot.code, 'professional');
  assert.equal(detail.data.paymentMethod.last4, '1111');
  assert.equal((await o.get(`${B}/transactions/${'0'.repeat(8)}-0000-4000-8000-000000000000`)).status, 404);

  const csv = await fetch(`${apiBase()}${B}/transactions/export.csv?status=paid`, { headers: { cookie: o.cookie } });
  assert.equal(csv.status, 200);
  const text = await csv.text();
  assert.match(text, /Razorpay order/);
  assert.ok(text.includes(inrC.email) && text.includes('399.00'));
  assert.equal(csv.headers.get('content-type'), 'text/csv; charset=utf-8');
});

test('admin plans and prices: validation, one active price per plan/country/period, audit trail, protected deletes', async () => {
  const o = await operator();
  const plan = await makePlan({ amountMinor: 5000 });
  assert.equal((await o.post(`${B}/plans`, { code: plan.code, name: 'dup', audience: 'personal', billingIntervals: ['month'] })).status, 409);
  assert.equal((await o.post(`${B}/plans`, { code: 'Bad Code', name: 'x', audience: 'personal', billingIntervals: ['month'] })).status, 400);
  assert.equal((await o.post(`${B}/plans`, { code: `t-${uniq()}`, name: 'x', audience: 'personal', billingIntervals: ['month'], limits: { notAThing: 1 } })).status, 400);
  const dupPrice = await o.post(`${B}/prices`, { planId: plan.id, countryCode: 'IN', interval: 'month', amountMinor: 123 });
  assert.equal(dupPrice.status, 409);
  assert.equal((await o.post(`${B}/prices`, { planId: plan.id, countryCode: 'IN', interval: 'month', amountMinor: -5 })).status, 400);
  assert.equal((await o.post(`${B}/prices`, { planId: plan.id, countryCode: 'IN', interval: 'month', amountMinor: 1.5 })).status, 400);
  assert.equal((await o.post(`${B}/prices`, { planId: plan.id, countryCode: 'ZZ', interval: 'month', amountMinor: 100 })).status, 404, 'country must be configured first');
  const mp = await o.post(`${B}/plans`, { code: `t-${uniq()}`, name: 'Month only', audience: 'personal', billingIntervals: ['month'] });
  assert.equal((await o.post(`${B}/prices`, { planId: mp.data.id, countryCode: 'IN', interval: 'year', amountMinor: 100 })).status, 400, 'yearly is not enabled on this plan');
  // deactivating a price removes it from the public page; a replacement can then be added
  const price = (await o.get(`${B}/prices?planId=${plan.id}&interval=month`)).data[0];
  await o.patch(`${B}/prices/${price.id}`, { isActive: false });
  const shown = (await new Client().get('/public/pricing?country=IN')).data.plans.find((p) => p.code === plan.code).prices.month;
  assert.equal(shown, null);
  assert.equal((await o.post(`${B}/prices`, { planId: plan.id, countryCode: 'IN', interval: 'month', amountMinor: 7000 })).status, 201);
  assert.equal((await o.patch(`${B}/prices/${price.id}`, { isActive: true })).status, 409, 'two active prices are refused');
  const audits = (await pool.query(`SELECT action FROM audit_logs WHERE actor_operator_id = $1 AND entity_id IN ($2, $3) ORDER BY id`, [o.id, plan.id, price.id])).rows.map((r) => r.action);
  assert.ok(audits.includes('platform.plan_created') && audits.includes('platform.price_updated'), audits.join());
  // a plan with payments or subscribers cannot be deleted; an unused one can
  const buyer = await customer({ planCode: plan.code });
  assert.ok(buyer);
  assert.equal((await o.del(`${B}/plans/${plan.id}`)).status, 409);
  assert.equal((await o.del(`${B}/plans/${mp.data.id}`)).status, 200);
  // exactly one recommended plan
  const rec = await o.patch(`${B}/plans/${plan.id}`, { isRecommended: true }); assert.equal(rec.status, 200, JSON.stringify(rec.body));
  assert.equal((await new Client().get('/public/pricing?country=IN')).data.plans.filter((p) => p.recommended).length, 1);
  await o.patch(`${B}/plans/${plan.id}`, { isRecommended: false, isPublished: false });
  await pool.query(`UPDATE subscription_plans SET is_recommended = true WHERE code = 'professional'`);
});

test('admin markets: the default is protected, currency cannot change under existing prices', async () => {
  const o = await operator();
  const markets = (await o.get(`${B}/markets?pageSize=100`)).data;
  const def = markets.find((m) => m.isDefault);
  assert.equal(def.countryCode, 'US');
  assert.equal((await o.patch(`${B}/markets/US`, { isActive: false })).status, 400, 'default market must stay active');
  assert.equal((await o.del(`${B}/markets/US`)).status, 409);
  assert.equal((await o.patch(`${B}/markets/GB`, { currencyCode: 'EUR' })).status, 409, 'GB already has GBP prices');
  assert.equal((await o.post(`${B}/markets`, { countryCode: 'US', name: 'dup', currencyCode: 'USD' })).status, 409);
  assert.equal((await o.get(`${B}/markets?q=zzzzzz`)).data.length, 0);
});

test('immutability: a transaction\'s price snapshot cannot be edited or deleted, even directly in the database', async () => {
  const cust = await customer({ planCode: 'starter' });
  const tx = (await pool.query('SELECT id FROM subscription_transactions WHERE user_id = $1', [cust.id])).rows[0];
  await assert.rejects(pool.query('UPDATE subscription_transactions SET total_minor = 1, amount_minor = 1 WHERE id = $1', [tx.id]), /immutable/);
  await assert.rejects(pool.query('UPDATE subscription_transactions SET currency_code = $2 WHERE id = $1', [tx.id, 'USD']), /immutable/);
  await assert.rejects(pool.query('DELETE FROM subscription_transactions WHERE id = $1', [tx.id]), /cannot be deleted/);
  await pool.query(`UPDATE subscription_transactions SET failure_reason = 'note' WHERE id = $1`, [tx.id]); // non-price fields may still change
});

test('webhook events and subscriptions are listed for admins with counts and detail', async () => {
  const o = await operator();
  const hooks = await o.get(`${B}/webhooks?pageSize=5`);
  assert.equal(hooks.status, 200);
  assert.ok(hooks.body.meta.counts.all >= 1);
  const one = await o.get(`${B}/webhooks/${hooks.data[0].id}`);
  assert.ok(one.data.payload);
  assert.equal((await o.get(`${B}/webhooks?status=weird`)).status, 400);
  const cust = await customer({ planCode: 'professional' });
  const subs = await o.get(`${B}/subscriptions?q=${encodeURIComponent(cust.email)}`);
  assert.equal(subs.data.length, 1);
  assert.deepEqual([subs.data[0].plan, subs.data[0].billingModel, subs.data[0].status], ['Professional', 'fixed_term', 'active']);
  const detail = await o.get(`${B}/subscriptions/${subs.data[0].id}`);
  assert.equal(detail.data.user.email, cust.email);
  assert.ok(detail.data.events.some((e) => e.type === 'activated') && detail.data.transactions.length === 1);
  assert.equal((await o.get(`${B}/subscriptions?model=complimentary`)).status, 200);
  const ov = (await o.get(`${B}/overview`)).data;
  assert.equal(ov.provider.billingModel, 'fixed_term');
  assert.ok(ov.provider.razorpayConfigured && ov.provider.mode === 'test');
  assert.ok(!JSON.stringify(ov).includes('unit-suite-key-secret'), 'secrets never leave the server');
});

test('existing accounts were given a complimentary subscription so nothing broke when subscriptions were introduced', async () => {
  const n = (await pool.query(`SELECT count(*)::int n FROM users u WHERE NOT EXISTS (SELECT 1 FROM subscriptions s WHERE s.user_id = u.id)`)).rows[0].n;
  const invited = (await pool.query(`SELECT count(*)::int n FROM users u WHERE NOT EXISTS (SELECT 1 FROM subscriptions s WHERE s.user_id = u.id) AND u.created_at > now() - interval '1 day'`)).rows[0].n;
  assert.ok(n === invited, 'only recently invited sign-ups may lack a subscription');
});

test('one request saves a plan with all its country prices; the currency follows the country and nothing else is needed', async () => {
  const o = await operator();
  const countries = (await o.get(`${B}/countries`)).data;
  const by = Object.fromEntries(countries.map((c) => [c.code, c]));
  assert.deepEqual([by.IN.currency, by.DE.currency, by.JP.currency, by.JP.exponent], ['INR', 'EUR', 'JPY', 0]);
  const code = `t-${uniq()}`;
  const body = { code, name: `One page ${code}`, audience: 'personal', billingIntervals: ['month', 'year'], isPublished: true,
    prices: [{ countryCode: 'IN', monthMinor: 5000, yearMinor: 50000, taxInclusive: true }, { countryCode: 'DE', monthMinor: 600, yearMinor: null, taxInclusive: false }, { countryCode: 'JP', monthMinor: 800, yearMinor: 8000, taxInclusive: true }] };
  const made = await o.post(`${B}/plans`, body);
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const rows = Object.fromEntries(made.data.priceRows.map((r) => [r.countryCode, r]));
  assert.deepEqual([rows.IN.currency, rows.IN.monthMinor, rows.IN.yearMinor], ['INR', 5000, 50000]);
  assert.deepEqual([rows.DE.currency, rows.DE.monthMinor, rows.DE.yearMinor, rows.DE.taxInclusive], ['EUR', 600, null, false]);
  assert.deepEqual([rows.JP.currency, rows.JP.exponent, rows.JP.monthMinor], ['JPY', 0, 800]);
  const pub = async (c) => (await new Client().get(`/public/pricing?country=${c}`)).data.plans.find((p) => p.code === code);
  assert.deepEqual([(await pub('DE')).prices.month.currency, (await pub('DE')).prices.month.amountMinor, (await pub('DE')).prices.year], ['EUR', 600, null], 'a missing period stays unavailable');
  assert.equal((await pub('JP')).prices.year.amountMinor, 8000);
  assert.equal((await pool.query(`SELECT currency_code FROM billing_markets WHERE country_code = 'DE'`)).rows[0].currency_code, 'EUR', 'the country was added automatically');

  // edit: change a price, drop two countries, in the same single request
  const upd = await o.patch(`${B}/plans/${made.data.id}`, { prices: [{ countryCode: 'IN', monthMinor: 5500, yearMinor: 50000, taxInclusive: true }] });
  assert.equal(upd.status, 200, JSON.stringify(upd.body));
  assert.deepEqual(upd.data.priceRows.map((r) => [r.countryCode, r.monthMinor]), [['IN', 5500]]);
  assert.equal((await pub('IN')).prices.month.amountMinor, 5500);
  assert.equal((await pub('DE')).prices.month, null, 'removed countries lose their price');
  assert.equal((await o.get(`${B}/plans/${made.data.id}`)).data.priceRows.length, 1);

  // switching a billing period off removes its prices; saving other fields keeps the prices
  assert.equal((await o.patch(`${B}/plans/${made.data.id}`, { billingIntervals: ['month'] })).data.priceRows[0].yearMinor, null);
  assert.equal((await o.patch(`${B}/plans/${made.data.id}`, { description: 'kept' })).data.priceRows[0].monthMinor, 5500);

  // bad input
  const bad = (prices) => o.patch(`${B}/plans/${made.data.id}`, { prices });
  assert.equal((await bad([{ countryCode: 'IN', monthMinor: 1, yearMinor: null }, { countryCode: 'IN', monthMinor: 2, yearMinor: null }])).status, 400, 'a country twice');
  assert.equal((await bad([{ countryCode: 'ZZ', monthMinor: 1, yearMinor: null }])).status, 400, 'unknown country');
  assert.equal((await bad([{ countryCode: 'IN', monthMinor: 0, yearMinor: null }])).status, 400, 'zero price');
  assert.equal((await bad([{ countryCode: 'IN', monthMinor: 1.5, yearMinor: null }])).status, 400, 'fraction of a minor unit');
  assert.equal((await new Client().get(`${B}/countries`)).status, 401);
  await o.patch(`${B}/plans/${made.data.id}`, { isPublished: false });
});

// ======================================================================== Razorpay keys entered in the admin panel
test('Razorpay keys are entered in System configuration: secrets are stored encrypted, never returned, and used for payments', async () => {
  const { credentials, decryptSecret } = await import('../src/services/razorpay.js');
  const o = await operator();
  const C = `${B.replace('/billing', '')}/config/razorpay`;
  const ENV_SECRET = process.env.RAZORPAY_KEY_SECRET;
  await o.del(C);
  try {
    const before = (await o.get(C)).data;
    assert.deepEqual([before.source, before.keySecretSet, before.adminKeysSaved, before.encryptionConfigured], ['environment', true, false, true]);

    // validation
    assert.equal((await o.put(C, { keyId: 'not-a-key', keySecret: 'x'.repeat(20) })).status, 400);
    assert.equal((await o.put(C, { keyId: 'rzp_test_fromadmin1' })).status, 400, 'a new key needs its secret');
    assert.equal((await o.put(C, { keyId: 'rzp_test_fromadmin1', keySecret: 'short' })).status, 400);

    // save (the secret equals the environment one, so test files running in parallel are unaffected)
    const WEBHOOK = 'admin-webhook-secret-1';
    const saved = await o.put(C, { keyId: 'rzp_test_fromadmin1', keySecret: ENV_SECRET, webhookSecret: WEBHOOK });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.deepEqual([saved.data.source, saved.data.keyId, saved.data.mode, saved.data.keySecretSet, saved.data.webhookSecretSet, saved.data.webhookSource], ['admin', 'rzp_test_fromadmin1', 'test', true, true, 'admin']);
    for (const res of [saved, await o.get(C)]) {
      const text = JSON.stringify(res.body);
      assert.ok(!text.includes(ENV_SECRET) && !text.includes(WEBHOOK), 'a secret is never sent back');
    }

    // at rest: encrypted, not readable in the table, readable by the app
    const row = (await pool.query(`SELECT value::text AS t, value FROM system_settings WHERE key = 'razorpay'`)).rows[0];
    assert.ok(!row.t.includes(ENV_SECRET) && !row.t.includes(WEBHOOK), 'plain secrets are not in the database');
    assert.equal(row.value.keySecretEnc.split('.').length, 3);
    assert.equal(decryptSecret(row.value.keySecretEnc), ENV_SECRET);
    const used = await credentials();
    assert.deepEqual([used.source, used.keyId, used.keySecret], ['admin', 'rzp_test_fromadmin1', ENV_SECRET]);

    // the webhook now uses the secret from the admin panel, not the environment one
    const reg = (await startRegistration(new Client())).data;
    const order = (await new Client().post('/payments/create-order', { registrationId: reg.registrationId, resumeToken: reg.resumeToken })).data;
    const ev = paymentEvent('payment.captured', fake.pay(order.orderId));
    assert.equal((await sendWebhook(apiBase(), ev)).status, 400, 'the old (environment) webhook secret no longer signs');
    assert.equal((await sendWebhook(apiBase(), ev, { secret: WEBHOOK })).status, 200, 'the admin-entered webhook secret does');

    // leaving the secret blank keeps it; changing the Key ID without a new secret is refused
    assert.equal((await o.put(C, { keyId: 'rzp_test_fromadmin1' })).data.keySecretSet, true);
    assert.equal((await o.put(C, { keyId: 'rzp_test_fromadmin2' })).status, 400);
    assert.equal((await o.put(C, { keyId: 'rzp_test_fromadmin1', clearWebhookSecret: true })).data.webhookSource, 'environment', 'clearing it falls back to the environment value');

    // test connection
    const calls = fake.checkCredentialsCalls;
    const ok = await o.post(`${C}/test`);
    assert.deepEqual([ok.status, ok.data.ok, ok.data.mode], [200, true, 'test']);
    assert.equal(fake.checkCredentialsCalls, calls + 1);
    fake.rejectKeys = true;
    assert.equal((await o.post(`${C}/test`)).status, 400);
    fake.rejectKeys = false;

    // audit trail names what changed, never a value
    const audits = (await pool.query(`SELECT metadata::text AS m FROM audit_logs WHERE actor_operator_id = $1 AND action = 'platform.razorpay_updated'`, [o.id])).rows;
    assert.ok(audits.length >= 2 && audits.every((a) => !a.m.includes(ENV_SECRET) && !a.m.includes(WEBHOOK)));
    assert.ok(audits.some((a) => /"keySecretChanged": true/.test(a.m)));

    // only operators
    for (const [m, p] of [['get', C], ['put', C], ['del', C], ['post', `${C}/test`]]) {
      assert.equal((await new Client()[m](p, ...(m === 'put' || m === 'post' ? [{ keyId: 'rzp_test_xxxxxxxx', keySecret: 'y'.repeat(12) }] : []))).status, 401, `${m} by a visitor`);
    }
    const cust = await customer({ planCode: 'starter' });
    assert.equal((await cust.get(C)).status, 401);

    // removing the admin keys falls back to the environment
    const gone = (await o.del(C)).data;
    assert.deepEqual([gone.source, gone.adminKeysSaved], ['environment', false]);
    assert.equal((await credentials()).keyId, process.env.RAZORPAY_KEY_ID);
  } finally {
    await o.del(C);
  }
});
