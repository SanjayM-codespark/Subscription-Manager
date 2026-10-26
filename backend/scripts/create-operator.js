// Creates a platform operator (or resets one's password with --reset). Operators can only be created
// from the server shell, never through the web app.
//
//   npm run create-operator -w backend -- ops@example.com "Ops Person"
//   npm run create-operator -w backend -- ops@example.com --reset
//
// A strong temporary password is generated and printed ONCE; the operator must change it at first
// sign-in. Set OPERATOR_PASSWORD to choose the temporary password yourself (min 12 characters).
import crypto from 'node:crypto';
import { pool } from '../src/config/db.js';
import { hashOperatorPassword, OPERATOR_MIN_PASSWORD } from '../src/modules/platform-admin/operator-auth.js';

const args = process.argv.slice(2);
const reset = args.includes('--reset');
const [rawEmail, ...rest] = args.filter((a) => a !== '--reset');
const email = rawEmail?.trim().toLowerCase();
const fullName = rest.join(' ').trim();
const fail = (m) => { console.error(m); process.exit(1); };

if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) fail('usage: npm run create-operator -w backend -- <email> "<Full name>"   (or: <email> --reset)');

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
const generate = () => Array.from(crypto.randomBytes(20), (b) => ALPHABET[b % ALPHABET.length]).join('');
const password = process.env.OPERATOR_PASSWORD || generate();
if (password.length < OPERATOR_MIN_PASSWORD) fail(`OPERATOR_PASSWORD must be at least ${OPERATOR_MIN_PASSWORD} characters`);
const hash = await hashOperatorPassword(password);

try {
  const existing = (await pool.query('SELECT id FROM operators WHERE email = $1', [email])).rows[0];
  if (reset) {
    if (!existing) fail(`no operator with email ${email}`);
    await pool.query(
      `UPDATE operators SET password_hash = $2, must_change_password = true, failed_logins = 0, locked_until = NULL, status = 'active' WHERE id = $1`,
      [existing.id, hash],
    );
    await pool.query('UPDATE operator_sessions SET revoked_at = now() WHERE operator_id = $1 AND revoked_at IS NULL', [existing.id]);
  } else {
    if (existing) fail(`an operator with email ${email} already exists (use --reset to issue a new temporary password)`);
    if (!fullName) fail('a full name is required: ... -- <email> "<Full name>"');
    await pool.query('INSERT INTO operators(email, full_name, password_hash) VALUES ($1,$2,$3)', [email, fullName, hash]);
  }
  console.log(`${reset ? 'Password reset for' : 'Operator created:'} ${email}`);
  if (!process.env.OPERATOR_PASSWORD) {
    console.log(`Temporary password (shown once, must be changed at first sign-in): ${password}`);
  } else {
    console.log('Temporary password: the value you supplied in OPERATOR_PASSWORD (must be changed at first sign-in)');
  }
  console.log('Sign in at /platform/login');
} finally {
  await pool.end();
}
