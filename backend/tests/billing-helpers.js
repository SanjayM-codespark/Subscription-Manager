// Test doubles for Razorpay and a helper that signs a customer up through the real paid flow.
// No network call is ever made: the provider is replaced before any request is served.
import crypto from 'node:crypto';
import { Client, PASSWORD, pool, outbox, uniq } from './helpers.js';

const { setProvider } = await import('../src/services/razorpay.js');
const { AppError } = await import('../src/utils/errors.js');

export const KEY_ID = process.env.RAZORPAY_KEY_ID;
export const KEY_SECRET = process.env.RAZORPAY_KEY_SECRET;
export const WEBHOOK_SECRET = process.env.RAZORPAY_WEBHOOK_SECRET;

/** In-memory stand-in for the Razorpay API. Tests drive payments with pay()/fail(). */
export function createFakeProvider() {
  const orders = new Map();
  const payments = new Map();
  let n = 0;
  const fake = {
    orders, payments, orderCalls: 0, captureCalls: 0, failNextOrder: false,
    publicKeyId: () => KEY_ID,
    checkCredentialsCalls: 0, rejectKeys: false,
    async checkCredentials() { fake.checkCredentialsCalls += 1; if (fake.rejectKeys) throw new AppError(400, 'RAZORPAY_REJECTED_KEYS', 'Razorpay did not accept these keys.'); return { ok: true }; },
    async createOrder({ amount, currency, receipt, notes }) {
      fake.orderCalls += 1;
      if (fake.failNextOrder) { fake.failNextOrder = false; throw Object.assign(new Error('provider down'), { status: 502, code: 'PAYMENT_PROVIDER_ERROR' }); }
      const id = `order_T${++n}${uniq()}`;
      const o = { id, amount, currency, receipt, notes, status: 'created' };
      orders.set(id, o);
      return o;
    },
    async fetchPayment(id) { const p = payments.get(id); if (!p) throw Object.assign(new Error('no such payment'), { status: 502 }); return { ...p }; },
    async capturePayment(id, amount, currency) {
      fake.captureCalls += 1;
      const p = payments.get(id);
      if (Number(amount) !== Number(p.amount) || currency !== p.currency) throw new Error('capture amount mismatch');
      p.status = 'captured';
      return { ...p };
    },
    /** A customer completes (or fails) a payment against an order. Amount defaults to the order amount. */
    pay(orderId, { status = 'captured', amount, currency, method = 'card' } = {}) {
      const o = orders.get(orderId);
      const id = `pay_T${++n}${uniq()}`;
      const p = { id, order_id: orderId, amount: amount ?? o.amount, currency: currency ?? o.currency, status, method,
        card: method === 'card' ? { network: 'Visa', type: 'credit', last4: '1111', number: '4111111111111111' } : undefined,
        ...(status === 'failed' ? { error_code: 'BAD_REQUEST_ERROR', error_description: 'Payment declined by the bank' } : {}) };
      payments.set(id, p);
      return p;
    },
  };
  return fake;
}

export const fake = createFakeProvider();
setProvider(fake);

export const checkoutSignature = (orderId, paymentId, secret = KEY_SECRET) => crypto.createHmac('sha256', secret).update(`${orderId}|${paymentId}`).digest('hex');

/** The browser's proof after Razorpay Checkout succeeds. */
export const proofFor = (payment, secret) => ({ razorpay_order_id: payment.order_id, razorpay_payment_id: payment.id, razorpay_signature: checkoutSignature(payment.order_id, payment.id, secret) });

export const signWebhook = (rawBody, secret = WEBHOOK_SECRET) => crypto.createHmac('sha256', secret).update(rawBody).digest('hex');

/** POST a webhook with the exact raw bytes signed. */
export async function sendWebhook(base, event, { eventId = `evt_${uniq()}${uniq()}`, secret, signature } = {}) {
  const raw = JSON.stringify(event);
  const res = await fetch(`${base}/payments/webhook`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-razorpay-signature': signature ?? signWebhook(raw, secret), 'x-razorpay-event-id': eventId },
    body: raw,
  });
  return { status: res.status, body: await res.json().catch(() => null), eventId };
}

export const paymentEvent = (type, payment) => ({ entity: 'event', event: type, payload: { payment: { entity: payment } } });

/** Starts a registration (plan quote + pending record). Returns the raw API result. */
export function startRegistration(client, over = {}) {
  const password = over.password ?? PASSWORD;
  return client.post('/auth/register-pending', {
    planCode: 'starter', interval: 'month', countryCode: 'IN',
    email: `reg-${uniq()}@test.local`, password, confirmPassword: password, fullName: 'Case', phone: '+91 98765 43210', acceptTerms: true,
    ...over,
  });
}

/** Creates the order, completes a captured payment and verifies it, the way the browser does. */
export async function completePayment(client, reg, { status = 'captured' } = {}) {
  const order = await client.post('/payments/create-order', { registrationId: reg.registrationId, resumeToken: reg.resumeToken });
  if (order.status !== 201) return { order };
  const payment = fake.pay(order.data.orderId, { status });
  const verify = await client.post('/payments/verify', { registrationId: reg.registrationId, resumeToken: reg.resumeToken, ...proofFor(payment) });
  return { order, payment, verify };
}

/**
 * Signs a customer up through the real paid flow. Returns something shaped like the old register response
 * (status 201 and data.user) on success, or the failing response from the first step that refused.
 */
export async function registerPaid(client, over = {}) {
  const email = over.email ?? `reg-${uniq()}@test.local`;
  const started = await startRegistration(client, { ...over, email });
  if (started.status !== 201) return started;
  const paid = await completePayment(client, started.data);
  if (paid.verify?.status !== 200) return paid.verify ?? paid.order;
  const user = (await pool.query('SELECT id, email, full_name, phone FROM users WHERE email = $1', [email.trim().toLowerCase()])).rows[0];
  return { status: 201, body: paid.verify.body, data: { user: { id: user.id, email: user.email, fullName: user.full_name, phone: user.phone, emailVerified: false }, registration: started.data } };
}

/** The verification link mailed after a paid sign-up (or a resend). */
export const verifyTokenFor = (email) => {
  const mail = [...outbox].reverse().find((m) => m.to === email && /verify-email\?token=/.test(m.text ?? ''));
  return mail ? /token=([\w-]+)/.exec(mail.text)[1] : null;
};

export { Client };
