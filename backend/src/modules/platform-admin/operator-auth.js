import argon2 from 'argon2';
import { Router } from 'express';
import { z } from 'zod';
import { pool, query, withTx } from '../../config/db.js';
import { env, isProd } from '../../config/env.js';
import { validate } from '../../middleware/validate.js';
import { OPERATOR_COOKIE, requireOperator } from '../../middleware/operator-auth.js';
import { authLimiter, sensitiveLimiter } from '../../middleware/rate-limit.js';
import { asyncHandler, ok } from '../../utils/http.js';
import { randomToken, sha256 } from '../../utils/crypto.js';
import { badRequest, unauthorized } from '../../utils/errors.js';
import { audit } from '../../services/audit.js';

const ARGON = { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 };
const MAX_FAILED = 5;
const LOCK_MINUTES = 15;
export const OPERATOR_SESSION_HOURS = 8; // short, fixed lifetime: operators sign in again each working day
export const OPERATOR_MIN_PASSWORD = 12;
let dummyHash;

export const hashOperatorPassword = (pw) => argon2.hash(pw, ARGON);

const publicOperator = (o) => ({ id: o.id, email: o.email, fullName: o.full_name, mustChangePassword: o.must_change_password });
const cookieOpts = () => ({
  httpOnly: true,
  sameSite: 'strict',
  secure: env.COOKIE_SECURE ? env.COOKIE_SECURE === 'true' : isProd,
  path: '/',
  maxAge: OPERATOR_SESSION_HOURS * 3600 * 1000,
});
const newPassword = z.string().min(OPERATOR_MIN_PASSWORD, `Use at least ${OPERATOR_MIN_PASSWORD} characters`).max(128);

async function login({ email, password }, ctx) {
  const o = (await query('SELECT * FROM operators WHERE email = $1', [email])).rows[0];
  if (!o) {
    dummyHash ??= await hashOperatorPassword('dummy-password-for-timing');
    await argon2.verify(dummyHash, password).catch(() => {});
    throw unauthorized('Invalid email or password');
  }
  if (o.locked_until && o.locked_until > new Date()) throw unauthorized('Account temporarily locked. Try again later.');
  const valid = await argon2.verify(o.password_hash, password).catch(() => false);
  if (!valid) {
    const lock = o.failed_logins + 1 >= MAX_FAILED;
    await query(
      `UPDATE operators SET failed_logins = CASE WHEN $2 THEN 0 ELSE failed_logins + 1 END,
              locked_until = CASE WHEN $2 THEN now() + make_interval(mins => $3) ELSE locked_until END
        WHERE id = $1`,
      [o.id, lock, LOCK_MINUTES],
    );
    await pool.query(`INSERT INTO audit_logs(actor_operator_id, action, entity_type, entity_id, ip) VALUES ($1::uuid,'platform.operator_login_failed','operator',$1::text,$2)`, [o.id, ctx.ip]);
    throw unauthorized('Invalid email or password');
  }
  if (o.status !== 'active') throw unauthorized('Invalid email or password');
  await query('UPDATE operators SET failed_logins = 0, locked_until = NULL, last_login_at = now() WHERE id = $1', [o.id]);
  const token = randomToken();
  const csrf = randomToken(16);
  await query(
    `INSERT INTO operator_sessions(operator_id, token_hash, csrf_token, ip, user_agent, expires_at)
     VALUES ($1,$2,$3,$4,$5, now() + make_interval(hours => $6))`,
    [o.id, sha256(token), csrf, ctx.ip, ctx.userAgent?.slice(0, 300) ?? null, OPERATOR_SESSION_HOURS],
  );
  await pool.query(`INSERT INTO audit_logs(actor_operator_id, action, entity_type, entity_id, ip) VALUES ($1::uuid,'platform.operator_login','operator',$1::text,$2)`, [o.id, ctx.ip]);
  return { operator: publicOperator(o), token, csrf };
}

async function changePassword(operatorId, sessionId, { currentPassword, newPassword: next }, ip) {
  const o = (await query('SELECT * FROM operators WHERE id = $1', [operatorId])).rows[0];
  if (!(await argon2.verify(o.password_hash, currentPassword).catch(() => false))) throw badRequest('Current password is incorrect', { currentPassword: 'Current password is incorrect' });
  if (currentPassword === next) throw badRequest('Choose a different password', { newPassword: 'Choose a different password' });
  const hash = await hashOperatorPassword(next);
  await withTx(async (db) => {
    await db.query('UPDATE operators SET password_hash = $2, must_change_password = false, failed_logins = 0, locked_until = NULL WHERE id = $1', [operatorId, hash]);
    await db.query('UPDATE operator_sessions SET revoked_at = now() WHERE operator_id = $1 AND id <> $2 AND revoked_at IS NULL', [operatorId, sessionId]);
    await db.query(`INSERT INTO audit_logs(actor_operator_id, action, entity_type, entity_id, ip) VALUES ($1::uuid,'platform.operator_password_changed','operator',$1::text,$2)`, [operatorId, ip]);
  });
}

export const operatorAuthRouter = Router();
const emailSchema = z.string().trim().toLowerCase().email().max(254);

operatorAuthRouter.post('/login', authLimiter,
  validate({ body: z.object({ email: emailSchema, password: z.string().min(1).max(128) }) }),
  asyncHandler(async (req, res) => {
    const { operator, token, csrf } = await login(req.body, { ip: req.ip, userAgent: req.get('user-agent') });
    res.cookie(OPERATOR_COOKIE, token, cookieOpts());
    ok(res, { operator, csrfToken: csrf });
  }));

const session = requireOperator({ allowPasswordChange: true });

operatorAuthRouter.get('/me', session, asyncHandler(async (req, res) => {
  const { rows } = await query('SELECT csrf_token FROM operator_sessions WHERE id = $1', [req.operatorSessionId]);
  ok(res, { operator: req.operator, csrfToken: rows[0].csrf_token });
}));

operatorAuthRouter.post('/logout', session, asyncHandler(async (req, res) => {
  await query('UPDATE operator_sessions SET revoked_at = now() WHERE id = $1', [req.operatorSessionId]);
  res.clearCookie(OPERATOR_COOKIE, { path: '/' });
  ok(res, { loggedOut: true });
}));

operatorAuthRouter.post('/change-password', sensitiveLimiter, session,
  validate({ body: z.object({ currentPassword: z.string().min(1).max(128), newPassword }) }),
  asyncHandler(async (req, res) => {
    await changePassword(req.operator.id, req.operatorSessionId, req.body, req.ip);
    ok(res, { changed: true });
  }));
