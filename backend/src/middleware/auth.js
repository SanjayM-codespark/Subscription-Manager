import { query } from '../config/db.js';
import { sha256 } from '../utils/crypto.js';
import { unauthorized, forbidden, emailNotVerified } from '../utils/errors.js';
import { asyncHandler } from '../utils/http.js';

export const SESSION_COOKIE = 'sid';
const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);
// everything an account that has not verified its email may still do
const UNVERIFIED_OK = /\/(auth\/(me|logout|resend-verification)|workspaces\/invitations\/accept)$/;

export const requireAuth = asyncHandler(async (req, _res, next) => {
  const raw = req.cookies?.[SESSION_COOKIE];
  if (!raw) throw unauthorized();
  const { rows } = await query(
    `SELECT s.id AS session_id, s.csrf_token, u.id, u.email, u.full_name, u.status, u.email_verified_at
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now()`,
    [sha256(raw)],
  );
  const row = rows[0];
  if (!row || row.status !== 'active') throw unauthorized();
  // CSRF: state-changing requests must echo the per-session token in a header
  if (!SAFE.has(req.method) && req.get('x-csrf-token') !== row.csrf_token) throw forbidden('Invalid CSRF token');
  if (!row.email_verified_at && !UNVERIFIED_OK.test(req.originalUrl.split('?')[0])) throw emailNotVerified();
  req.user = {
    id: row.id,
    email: row.email,
    fullName: row.full_name,
    emailVerified: !!row.email_verified_at,
  };
  req.sessionId = row.session_id;
  next();
});

