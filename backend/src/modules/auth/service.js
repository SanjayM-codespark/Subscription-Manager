import argon2 from 'argon2';
import { pool, query, withTx } from '../../config/db.js';
import { env } from '../../config/env.js';
import { randomToken, sha256 } from '../../utils/crypto.js';
import { AppError, badRequest, conflict, emailNotVerified, unauthorized } from '../../utils/errors.js';
import { audit } from '../../services/audit.js';
import { sendMail } from '../../services/mailer.js';
import * as tpl from '../../services/email-templates.js';

const ARGON = { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 };
const MAX_FAILED = 5;
const LOCK_MINUTES = 15;
const VERIFY_TTL_H = 48;
const RESET_TTL_H = 1;
let dummyHash;

export const hashPassword = (pw) => argon2.hash(pw, ARGON);

export const publicUser = (u) => ({
  id: u.id,
  email: u.email,
  fullName: u.full_name,
  phone: u.phone ?? null,
  emailVerified: !!u.email_verified_at,
});

async function issueVerification(db, user) {
  const token = randomToken();
  await db.query(
    `INSERT INTO email_verification_tokens(user_id, token_hash, expires_at)
     VALUES ($1,$2, now() + make_interval(hours => $3))`,
    [user.id, sha256(token), VERIFY_TTL_H],
  );
  return token;
}

/** Creates the user, their personal workspace and the owner membership. Shared by invited sign-up and paid activation. */
export async function createAccount(db, { email, passwordHash, fullName, phone, timezone = 'UTC', currency = 'USD', emailVerified = false, ip = null }) {
  const dup = await db.query('SELECT 1 FROM users WHERE email = $1', [email]);
  if (dup.rowCount) throw conflict('An account with this email already exists', { code: 'EMAIL_EXISTS' });
  const u = (await db.query(
    `INSERT INTO users(email, password_hash, full_name, phone, email_verified_at) VALUES ($1,$2,$3,$4, CASE WHEN $5 THEN now() END) RETURNING *`,
    [email, passwordHash, fullName, phone, emailVerified],
  )).rows[0];
  const ws = (await db.query(
    `INSERT INTO workspaces(name, type, timezone, default_currency, created_by) VALUES ($1,'personal',$2,$3,$4) RETURNING id`,
    ['Personal', timezone, currency, u.id],
  )).rows[0];
  await db.query(`INSERT INTO workspace_members(workspace_id, user_id, role) VALUES ($1,$2,'owner')`, [ws.id, u.id]);
  await audit(db, { workspaceId: ws.id, actorId: u.id, action: 'user.registered', entityType: 'user', entityId: u.id, ip });
  return u;
}

/** A fresh verification token for an account (the paid-activation email carries it). */
export const createVerificationToken = (userId) => issueVerification(pool, { id: userId });

/** Sends the verification link for a freshly created account. */
export async function sendVerificationFor(userId) {
  const u = (await query('SELECT * FROM users WHERE id = $1', [userId])).rows[0];
  if (!u || u.email_verified_at) return;
  const token = await issueVerification(pool, u);
  await sendMail({ to: u.email, ...tpl.verifyEmail(u.full_name, token) }).catch(() => {});
}

/**
 * Sign-up WITHOUT payment exists only for people joining a company through an invitation: the link proves the
 * mailbox, and their access comes from the company owner's subscription. Everyone else registers through a paid plan
 * (see billing/registration.js).
 */
export async function register({ email, password, fullName, phone, timezone, currency, inviteToken }, ip) {
  const inv = inviteToken && (await query(
    `SELECT email FROM workspace_invitations WHERE token_hash = $1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now()`,
    [sha256(inviteToken)],
  )).rows[0];
  if (!inv || inv.email.toLowerCase() !== email) {
    throw new AppError(403, 'PLAN_REQUIRED', 'Choose a plan to create an account. Sign-up without a plan is only available through a team invitation.');
  }
  const passwordHash = await hashPassword(password);
  const user = await withTx((db) => createAccount(db, { email, passwordHash, fullName, phone, timezone, currency, emailVerified: true, ip }));
  return publicUser(user);
}

/**
 * Idempotent: a link that was already used (double click, React dev double-render, mail scanners
 * that pre-open links) still reports success while it is within its validity window.
 */
export async function verifyEmail(token) {
  return withTx(async (db) => {
    const { rows } = await db.query(
      `UPDATE email_verification_tokens SET used_at = COALESCE(used_at, now())
        WHERE token_hash = $1 AND expires_at > now() RETURNING user_id`,
      [sha256(token)],
    );
    if (!rows[0]) throw badRequest('Verification link is invalid or has expired');
    await db.query('UPDATE users SET email_verified_at = COALESCE(email_verified_at, now()) WHERE id = $1', [rows[0].user_id]);
  });
}

/** Sends a new verification link unless one went out in the last minute. Returns whether a mail was sent. */
async function sendFreshVerification(u) {
  const recent = await query(`SELECT 1 FROM email_verification_tokens WHERE user_id = $1 AND created_at > now() - interval '1 minute'`, [u.id]);
  if (recent.rowCount) return false;
  const token = await issueVerification(pool, u);
  await sendMail({ to: u.email, ...tpl.verifyEmail(u.full_name, token) }).catch(() => {});
  return true;
}

/** Public: always answers the same way so it cannot be used to discover which emails are registered. */
export async function resendVerificationByEmail(email) {
  const u = (await query(`SELECT * FROM users WHERE email = $1 AND status = 'active' AND email_verified_at IS NULL`, [email])).rows[0];
  if (u) await sendFreshVerification(u);
}

export async function resendVerification(userId) {
  const u = (await query('SELECT * FROM users WHERE id = $1', [userId])).rows[0];
  if (u.email_verified_at) return;
  const token = await issueVerification(pool, u);
  await sendMail({ to: u.email, ...tpl.verifyEmail(u.full_name, token) }).catch(() => {});
}

export async function createSession(userId, { ip, userAgent }) {
  const token = randomToken();
  const csrf = randomToken(16);
  await query(
    `INSERT INTO sessions(user_id, token_hash, csrf_token, ip, user_agent, expires_at)
     VALUES ($1,$2,$3,$4,$5, now() + make_interval(days => $6))`,
    [userId, sha256(token), csrf, ip, userAgent?.slice(0, 300) ?? null, env.SESSION_TTL_DAYS],
  );
  return { token, csrf };
}

export async function login({ email, password }, ctx) {
  const u = (await query('SELECT * FROM users WHERE email = $1', [email])).rows[0];
  if (!u) {
    // equalise timing so unknown emails are not distinguishable
    dummyHash ??= await hashPassword('dummy-password-for-timing');
    await argon2.verify(dummyHash, password).catch(() => {});
    throw unauthorized('Invalid email or password');
  }
  if (u.locked_until && u.locked_until > new Date()) throw unauthorized('Account temporarily locked. Try again later.');
  const valid = await argon2.verify(u.password_hash, password).catch(() => false);
  if (!valid) {
    const lock = u.failed_logins + 1 >= MAX_FAILED;
    await query(
      `UPDATE users SET failed_logins = CASE WHEN $2 THEN 0 ELSE failed_logins + 1 END,
              locked_until = CASE WHEN $2 THEN now() + make_interval(mins => $3) ELSE locked_until END
        WHERE id = $1`,
      [u.id, lock, LOCK_MINUTES],
    );
    await audit(null, { actorId: u.id, action: 'auth.login_failed', entityType: 'user', entityId: u.id, ip: ctx.ip });
    throw unauthorized('Invalid email or password');
  }
  if (u.status !== 'active') throw unauthorized('Invalid email or password');
  // only the owner of the mailbox gets in: an unverified account receives a fresh link instead of a session
  if (!u.email_verified_at) {
    await sendFreshVerification(u);
    await audit(null, { actorId: u.id, action: 'auth.login_blocked_unverified', entityType: 'user', entityId: u.id, ip: ctx.ip });
    throw emailNotVerified('Please verify your email address before signing in. We have sent you a verification link.');
  }
  await query('UPDATE users SET failed_logins = 0, locked_until = NULL, last_login_at = now() WHERE id = $1', [u.id]);
  const session = await createSession(u.id, ctx);
  await audit(null, { actorId: u.id, action: 'auth.login', entityType: 'user', entityId: u.id, ip: ctx.ip });
  return { user: publicUser(u), ...session };
}

export const logout = (sessionId) => query('UPDATE sessions SET revoked_at = now() WHERE id = $1', [sessionId]);

export async function me(userId, sessionId) {
  const u = (await query('SELECT * FROM users WHERE id = $1', [userId])).rows[0];
  const s = (await query('SELECT csrf_token FROM sessions WHERE id = $1', [sessionId])).rows[0];
  return { user: publicUser(u), csrfToken: s.csrf_token };
}

export async function forgotPassword(email) {
  const u = (await query(`SELECT * FROM users WHERE email = $1 AND status = 'active'`, [email])).rows[0];
  if (!u) return; // always respond identically so emails cannot be enumerated
  const token = randomToken();
  await query(
    `INSERT INTO password_reset_tokens(user_id, token_hash, expires_at) VALUES ($1,$2, now() + make_interval(hours => $3))`,
    [u.id, sha256(token), RESET_TTL_H],
  );
  await sendMail({ to: u.email, ...tpl.resetPassword(u.full_name, token) }).catch(() => {});
}

export async function resetPassword(token, newPassword, ip) {
  const hash = await hashPassword(newPassword);
  await withTx(async (db) => {
    const { rows } = await db.query(
      `UPDATE password_reset_tokens SET used_at = now()
        WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING user_id`,
      [sha256(token)],
    );
    if (!rows[0]) throw badRequest('Reset link is invalid or has expired');
    const userId = rows[0].user_id;
    await db.query('UPDATE users SET password_hash = $2, failed_logins = 0, locked_until = NULL WHERE id = $1', [userId, hash]);
    await db.query('UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [userId]);
    await db.query('UPDATE password_reset_tokens SET used_at = now() WHERE user_id = $1 AND used_at IS NULL', [userId]);
    await audit(db, { actorId: userId, action: 'auth.password_reset', entityType: 'user', entityId: userId, ip });
  });
}

export async function changePassword(userId, sessionId, { currentPassword, newPassword }, ip) {
  const u = (await query('SELECT password_hash FROM users WHERE id = $1', [userId])).rows[0];
  if (!(await argon2.verify(u.password_hash, currentPassword).catch(() => false))) throw badRequest('Current password is incorrect');
  const hash = await hashPassword(newPassword);
  await withTx(async (db) => {
    await db.query('UPDATE users SET password_hash = $2 WHERE id = $1', [userId, hash]);
    // revoke every other session
    await db.query('UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND id <> $2 AND revoked_at IS NULL', [userId, sessionId]);
    await audit(db, { actorId: userId, action: 'auth.password_changed', entityType: 'user', entityId: userId, ip });
  });
}

export async function updateProfile(userId, { fullName, phone }) {
  const { rows } = await query(
    `UPDATE users SET full_name = COALESCE($2, full_name), phone = CASE WHEN $4 THEN $3 ELSE phone END
      WHERE id = $1 RETURNING *`,
    [userId, fullName ?? null, phone ?? null, phone !== undefined],
  );
  return publicUser(rows[0]);
}

export async function listSessions(userId, currentId) {
  const { rows } = await query(
    `SELECT id, row_number() OVER (ORDER BY created_at, id) AS display_no, ip, user_agent, created_at, last_seen_at FROM sessions
      WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now() ORDER BY created_at DESC`,
    [userId],
  );
  return rows.map((r) => ({ id: r.id, number: r.display_no, ip: r.ip, userAgent: r.user_agent, createdAt: r.created_at, current: r.id === currentId }));
}

export async function revokeSession(userId, sessionId) {
  await query('UPDATE sessions SET revoked_at = now() WHERE id = $1 AND user_id = $2', [sessionId, userId]);
}

/** Deactivates the account. Refuses while the user solely owns a company that still has other members. */
export async function deactivateAccount(userId, password, ip) {
  const u = (await query('SELECT password_hash FROM users WHERE id = $1', [userId])).rows[0];
  if (!(await argon2.verify(u.password_hash, password).catch(() => false))) throw badRequest('Password is incorrect');
  await withTx(async (db) => {
    const blocking = await db.query(
      `SELECT w.name FROM workspace_members m JOIN workspaces w ON w.id = m.workspace_id
        WHERE m.user_id = $1 AND m.role = 'owner' AND m.status = 'active' AND w.type = 'company' AND w.status <> 'archived'
          AND EXISTS (SELECT 1 FROM workspace_members o WHERE o.workspace_id = w.id AND o.status = 'active' AND o.user_id <> $1)`,
      [userId],
    );
    if (blocking.rowCount) throw conflict(`Transfer ownership of ${blocking.rows.map((r) => r.name).join(', ')} before deactivating`);
    await db.query(`UPDATE users SET status = 'deactivated' WHERE id = $1`, [userId]);
    await db.query('UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [userId]);
    await db.query(`UPDATE devices SET is_active = false WHERE user_id = $1`, [userId]);
    await db.query(`UPDATE workspace_members SET status = 'removed' WHERE user_id = $1 AND role <> 'owner'`, [userId]);
    await audit(db, { actorId: userId, action: 'user.deactivated', entityType: 'user', entityId: userId, ip });
  });
}
