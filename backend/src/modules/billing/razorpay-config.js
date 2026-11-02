import { Router } from 'express';
import { z } from 'zod';
import { withTx } from '../../config/db.js';
import { validate } from '../../middleware/validate.js';
import { asyncHandler, ok } from '../../utils/http.js';
import { AppError, badRequest } from '../../utils/errors.js';
import { audit } from '../../services/audit.js';
import { credentials, encryptSecret, encryptionAvailable, getProvider, invalidateCredentials, modeOf, storedSettings } from '../../services/razorpay.js';

/**
 * Platform admin: the Razorpay keys used for checkout. Mounted at /platform-admin/config/razorpay behind the operator login.
 * The Key ID is public by design (the browser needs it to open checkout) and is shown. The secrets are write-only: they are
 * stored encrypted, never returned, never written to a log or an audit entry; the screen only learns whether each one is set.
 */
export const razorpayConfigRouter = Router();

async function status() {
  const c = await credentials();
  const row = await storedSettings();
  return {
    keyId: c.keyId, mode: modeOf(c.keyId), source: c.source,
    keySecretSet: !!c.keySecret, webhookSecretSet: !!c.webhookSecret, webhookSource: c.webhookSource,
    adminKeysSaved: !!row?.value?.keyId, updatedAt: row?.updated_at ?? null,
    encryptionConfigured: encryptionAvailable(),
  };
}

razorpayConfigRouter.get('/', asyncHandler(async (_req, res) => ok(res, await status())));

const body = z.object({
  keyId: z.string().trim().regex(/^rzp_(test|live)_[A-Za-z0-9]{6,}$/, 'A Razorpay Key ID looks like rzp_test_xxxxxxxx or rzp_live_xxxxxxxx'),
  keySecret: z.string().trim().min(10, 'The Key Secret looks too short').max(200).optional().or(z.literal('')),
  webhookSecret: z.string().trim().min(8, 'The webhook secret needs at least 8 characters').max(200).optional().or(z.literal('')),
  clearWebhookSecret: z.boolean().optional(),
});

razorpayConfigRouter.put('/', validate({ body }), asyncHandler(async (req, res) => {
  const b = req.body;
  if (!encryptionAvailable()) throw new AppError(503, 'ENCRYPTION_NOT_CONFIGURED', 'Set SETTINGS_ENCRYPTION_KEY in the backend environment, restart the API, then save the keys. It protects the secrets in the database.');
  await withTx(async (db) => {
    const cur = (await db.query(`SELECT value FROM system_settings WHERE key = 'razorpay' FOR UPDATE`)).rows[0]?.value ?? {};
    if (b.keySecret === undefined || b.keySecret === '') {
      // keeping the stored secret is only right while the Key ID is unchanged: a secret never belongs to a different key
      if (!cur.keySecretEnc) throw badRequest('Enter the Key Secret.');
      if (cur.keyId && cur.keyId !== b.keyId) throw badRequest('You changed the Key ID, so enter its Key Secret as well.');
    }
    const next = {
      keyId: b.keyId,
      keySecretEnc: b.keySecret ? encryptSecret(b.keySecret) : cur.keySecretEnc,
      webhookSecretEnc: b.clearWebhookSecret ? null : b.webhookSecret ? encryptSecret(b.webhookSecret) : cur.webhookSecretEnc ?? null,
    };
    await db.query(
      `INSERT INTO system_settings(key, value) VALUES ('razorpay', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [next]);
    // the audit entry records what changed, never a secret
    await audit(db, { actorOperatorId: req.operator.id, action: 'platform.razorpay_updated', entityType: 'system_settings', entityId: 'razorpay', ip: req.ip,
      metadata: { keyId: b.keyId, mode: modeOf(b.keyId), keySecretChanged: !!b.keySecret, webhookSecretChanged: !!b.webhookSecret, webhookSecretCleared: !!b.clearWebhookSecret } });
  });
  invalidateCredentials();
  ok(res, await status());
}));

/** Forget the keys entered here; payments then use the environment variables, if any. */
razorpayConfigRouter.delete('/', asyncHandler(async (req, res) => {
  await withTx(async (db) => {
    await db.query(`DELETE FROM system_settings WHERE key = 'razorpay'`);
    await audit(db, { actorOperatorId: req.operator.id, action: 'platform.razorpay_removed', entityType: 'system_settings', entityId: 'razorpay', ip: req.ip });
  });
  invalidateCredentials();
  ok(res, await status());
}));

/** Asks Razorpay to accept the keys currently in force. A read-only call: no order is created and no money moves. */
razorpayConfigRouter.post('/test', asyncHandler(async (_req, res) => {
  const c = await credentials();
  if (!c.keyId || !c.keySecret) throw badRequest('Save the Key ID and Key Secret first.');
  const provider = getProvider();
  if (!provider.checkCredentials) throw new AppError(501, 'NOT_SUPPORTED', 'This provider cannot test keys.');
  await provider.checkCredentials();
  ok(res, { ok: true, keyId: c.keyId, mode: modeOf(c.keyId), source: c.source });
}));

