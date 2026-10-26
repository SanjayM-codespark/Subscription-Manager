import { query } from '../config/db.js';
import { sha256 } from '../utils/crypto.js';
import { unauthorized, forbidden, AppError } from '../utils/errors.js';
import { asyncHandler } from '../utils/http.js';

// Operators never share a cookie, session table or CSRF token with customer accounts.
export const OPERATOR_COOKIE = 'osid';
const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Requires a valid operator session. Until the temporary password has been changed, only
 * routes mounted with { allowPasswordChange: true } (whoami, change password, logout) are reachable.
 */
export const requireOperator = ({ allowPasswordChange = false } = {}) => asyncHandler(async (req, _res, next) => {
  const raw = req.cookies?.[OPERATOR_COOKIE];
  if (!raw) throw unauthorized();
  const { rows } = await query(
    `SELECT s.id AS session_id, s.csrf_token, o.id, o.email, o.full_name, o.status, o.must_change_password
       FROM operator_sessions s JOIN operators o ON o.id = s.operator_id
      WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now()`,
    [sha256(raw)],
  );
  const row = rows[0];
  if (!row || row.status !== 'active') throw unauthorized();
  if (!SAFE.has(req.method) && req.get('x-csrf-token') !== row.csrf_token) throw forbidden('Invalid CSRF token');
  if (row.must_change_password && !allowPasswordChange) {
    throw new AppError(403, 'PASSWORD_CHANGE_REQUIRED', 'Change your temporary password to continue');
  }
  req.operator = { id: row.id, email: row.email, fullName: row.full_name, mustChangePassword: row.must_change_password };
  req.operatorSessionId = row.session_id;
  next();
});
