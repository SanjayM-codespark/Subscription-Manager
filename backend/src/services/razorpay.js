import crypto from 'node:crypto';
import Razorpay from 'razorpay';
import { env } from '../config/env.js';
import { query } from '../config/db.js';
import { AppError } from '../utils/errors.js';

/**
 * Razorpay access. The keys are entered by a platform admin (System configuration) and kept in the database with the
 * secrets encrypted (AES-256-GCM, key from SETTINGS_ENCRYPTION_KEY). Environment variables are only a fallback for
 * deployments that have no admin-entered keys. Everything the app needs from Razorpay goes through `getProvider()`, so tests
 * swap in a fake with setProvider() and never reach the network.
 */

// ---------------------------------------------------------------- secrets at rest
const SETTINGS_KEY = 'razorpay';
let derived;
const key = () => {
  if (!env.SETTINGS_ENCRYPTION_KEY) return null;
  derived ??= crypto.scryptSync(env.SETTINGS_ENCRYPTION_KEY, 'rm-razorpay-settings', 32);
  return derived;
};
export const encryptionAvailable = () => !!env.SETTINGS_ENCRYPTION_KEY;

export function encryptSecret(plain) {
  const k = key();
  if (!k) throw new AppError(503, 'ENCRYPTION_NOT_CONFIGURED', 'Set SETTINGS_ENCRYPTION_KEY in the backend environment before saving payment secrets.');
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', k, iv);
  const data = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), data].map((b) => b.toString('base64')).join('.');
}

/** Returns null when the value cannot be read (wrong or missing encryption key, damaged data). */
export function decryptSecret(blob) {
  try {
    const k = key();
    if (!k || !blob) return null;
    const [iv, tag, data] = String(blob).split('.').map((p) => Buffer.from(p, 'base64'));
    const d = crypto.createDecipheriv('aes-256-gcm', k, iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(data), d.final()]).toString('utf8');
  } catch { return null; }
}

// ---------------------------------------------------------------- which keys are in force
let cache = null;
let cacheAt = 0;
let sdk = null;
let sdkFor = '';
const CACHE_MS = 10_000;

/** Call after the admin changes the keys; other processes (the worker) pick the change up within seconds. */
export function invalidateCredentials() { cache = null; sdk = null; sdkFor = ''; }

export async function storedSettings() {
  try { return (await query('SELECT value, updated_at FROM system_settings WHERE key = $1', [SETTINGS_KEY])).rows[0] ?? null; } catch { return null; }
}

/** { keyId, keySecret, webhookSecret, source } where source is 'admin', 'environment' or 'none'. */
export async function credentials() {
  if (cache && Date.now() - cacheAt < CACHE_MS) return cache;
  const row = await storedSettings();
  const v = row?.value ?? {};
  const secret = decryptSecret(v.keySecretEnc);
  const hook = decryptSecret(v.webhookSecretEnc) ?? env.RAZORPAY_WEBHOOK_SECRET ?? null;
  if (v.keyId && secret) cache = { keyId: v.keyId, keySecret: secret, webhookSecret: hook, source: 'admin', webhookSource: decryptSecret(v.webhookSecretEnc) ? 'admin' : env.RAZORPAY_WEBHOOK_SECRET ? 'environment' : 'none' };
  else if (env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET) cache = { keyId: env.RAZORPAY_KEY_ID, keySecret: env.RAZORPAY_KEY_SECRET, webhookSecret: env.RAZORPAY_WEBHOOK_SECRET ?? null, source: 'environment', webhookSource: env.RAZORPAY_WEBHOOK_SECRET ? 'environment' : 'none' };
  else cache = { keyId: null, keySecret: null, webhookSecret: hook, source: 'none', webhookSource: hook ? (decryptSecret(v.webhookSecretEnc) ? 'admin' : 'environment') : 'none' };
  cacheAt = Date.now();
  return cache;
}

export const razorpayConfigured = async () => { const c = await credentials(); return !!(c.keyId && c.keySecret); };
export const webhookConfigured = async () => !!(await credentials()).webhookSecret;
export const modeOf = (keyId) => (!keyId ? null : keyId.startsWith('rzp_test_') ? 'test' : keyId.startsWith('rzp_live_') ? 'live' : 'unknown');

const notConfigured = () => new AppError(503, 'PAYMENTS_NOT_CONFIGURED', 'Online payments are not available right now. Please try again later.');
async function client() {
  const c = await credentials();
  if (!c.keyId || !c.keySecret) throw notConfigured();
  const id = `${c.keyId}:${c.keySecret}`;
  if (!sdk || sdkFor !== id) { sdk = new Razorpay({ key_id: c.keyId, key_secret: c.keySecret }); sdkFor = id; }
  return sdk;
}

const providerError = (e) => new AppError(502, 'PAYMENT_PROVIDER_ERROR', e?.error?.description || e?.message || 'The payment provider could not be reached');
const wrap = async (fn) => { try { return await fn(await client()); } catch (e) { throw e instanceof AppError ? e : providerError(e); } };

const real = {
  publicKeyId: async () => (await credentials()).keyId,
  createOrder: ({ amount, currency, receipt, notes }) => wrap((c) => c.orders.create({ amount, currency, receipt, notes })),
  fetchPayment: (id) => wrap((c) => c.payments.fetch(id)),
  capturePayment: (id, amount, currency) => wrap((c) => c.payments.capture(id, amount, currency)),
  /** A harmless read-only call (no money moves) that fails when Razorpay does not accept the keys. */
  async checkCredentials() {
    try { await (await client()).orders.all({ count: 1 }); return { ok: true }; } catch (e) {
      if (e instanceof AppError) throw e;
      if (e?.statusCode === 401 || /authentication/i.test(e?.error?.description ?? '')) throw new AppError(400, 'RAZORPAY_REJECTED_KEYS', 'Razorpay did not accept these keys. Check the Key ID and Key Secret and that they are from the same mode (test or live).');
      throw providerError(e);
    }
  },
};

let provider = real;
/** Test hook. Pass nothing to restore the real provider. */
export const setProvider = (p) => { provider = p ?? real; };
export const getProvider = () => provider;

// ---------------------------------------------------------------- signatures
const hmac = (secret, data) => crypto.createHmac('sha256', secret).update(data).digest('hex');
const safeEqualHex = (a, b) => {
  const x = Buffer.from(String(a ?? ''), 'utf8');
  const y = Buffer.from(String(b ?? ''), 'utf8');
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

/** Checkout signature: HMAC-SHA256 of "<order_id>|<payment_id>" with the key secret (Razorpay's documented procedure). */
export async function verifyCheckoutSignature({ orderId, paymentId, signature }) {
  const { keySecret } = await credentials();
  if (!keySecret || !orderId || !paymentId || !signature) return false;
  return safeEqualHex(hmac(keySecret, `${orderId}|${paymentId}`), signature);
}

/** Webhook signature: HMAC-SHA256 of the exact raw request body with the webhook secret. */
export async function verifyWebhookSignature(rawBody, signature) {
  const { webhookSecret } = await credentials();
  if (!webhookSecret || !signature || !Buffer.isBuffer(rawBody)) return false;
  return safeEqualHex(hmac(webhookSecret, rawBody), signature);
}

/** Only these fields of a Razorpay payment are kept; never a card number, CVV or token. */
export function safePaymentMethod(p) {
  if (!p) return null;
  const out = { method: p.method ?? null };
  if (p.card) Object.assign(out, { network: p.card.network ?? null, cardType: p.card.type ?? null, last4: p.card.last4 ?? null });
  if (p.bank) out.bank = p.bank;
  if (p.wallet) out.wallet = p.wallet;
  if (p.vpa) out.upi = String(p.vpa).replace(/^(.{2}).*(@.*)$/, '$1***$2');
  return out;
}
