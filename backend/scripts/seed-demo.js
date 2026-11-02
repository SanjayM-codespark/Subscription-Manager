// DEVELOPMENT ONLY. Creates a demo platform operator and a demo customer with known passwords, so the app can be tried
// straight after setup. The passwords are public (they are in the README), so this refuses to run in production.
//
//   npm run seed:demo                 create what is missing; leave existing accounts untouched
//   npm run seed:demo -- --reset      also set the documented passwords on accounts that already exist
//
// Run `npm run migrate` and `npm run seed` first.
import { env } from '../src/config/env.js';
import { pool, withTx } from '../src/config/db.js';
import { hashOperatorPassword } from '../src/modules/platform-admin/operator-auth.js';
import { createAccount, hashPassword } from '../src/modules/auth/service.js';
import { create as createRenewal } from '../src/modules/renewals/service.js';

export const DEMO = {
  operator: { email: 'operator@renewmanage.local', name: 'Demo Operator', password: 'Operator#Demo2026' },
  customer: { email: 'demo@example.com', name: 'Demo User', phone: '+91 98765 43210', password: 'Demo#Password2026' },
};

const fail = (m) => { console.error(m); process.exit(1); };
if (env.NODE_ENV === 'production') fail('seed:demo is for development only: it creates accounts with publicly documented passwords. Refusing to run in production.');
const reset = process.argv.includes('--reset');
const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

async function operator() {
  const o = DEMO.operator;
  const existing = (await pool.query('SELECT id FROM operators WHERE email = $1', [o.email])).rows[0];
  if (existing && !reset) return 'exists, password unchanged (use --reset to set the documented one)';
  const hash = await hashOperatorPassword(o.password);
  if (existing) {
    await pool.query(`UPDATE operators SET password_hash = $2, must_change_password = false, failed_logins = 0, locked_until = NULL, status = 'active' WHERE id = $1`, [existing.id, hash]);
    await pool.query('UPDATE operator_sessions SET revoked_at = now() WHERE operator_id = $1 AND revoked_at IS NULL', [existing.id]);
    return 'password reset';
  }
  // not forced to change the password at first sign-in, so the documented login works as written
  await pool.query('INSERT INTO operators(email, full_name, password_hash, must_change_password) VALUES ($1,$2,$3,false)', [o.email, o.name, hash]);
  return 'created';
}

const SAMPLES = [
  ['Company domain', 'Domains', 'Namecheap', 3, 14.98],
  ['SSL certificate', 'SSL certificates', 'Sectigo', 12, 89],
  ['Business insurance', 'Insurance', 'Acme Insurance', 26, 640],
  ['Design software licence', 'Software subscriptions', 'Figma', -2, 144],
];

async function customer() {
  const c = DEMO.customer;
  let user = (await pool.query('SELECT * FROM users WHERE email = $1', [c.email])).rows[0];
  let status;
  if (!user) {
    const hash = await hashPassword(c.password);
    user = await withTx((db) => createAccount(db, { email: c.email, passwordHash: hash, fullName: c.name, phone: c.phone, timezone: 'UTC', currency: 'USD', emailVerified: true }));
    status = 'created';
  } else if (reset) {
    await pool.query(`UPDATE users SET password_hash = $2, email_verified_at = COALESCE(email_verified_at, now()), status = 'active', failed_logins = 0, locked_until = NULL WHERE id = $1`, [user.id, await hashPassword(c.password)]);
    await pool.query('UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [user.id]);
    status = 'password reset';
  } else {
    status = 'exists, password unchanged (use --reset to set the documented one)';
  }
  // a Business subscription granted without payment: demo data, not a purchase
  await pool.query(
    `INSERT INTO subscriptions(user_id, plan_id, status, billing_model) SELECT $1, id, 'active', 'complimentary' FROM subscription_plans WHERE code = 'business'
     ON CONFLICT (user_id) DO NOTHING`, [user.id]);
  const ws = (await pool.query(`SELECT w.id, w.default_currency AS currency, w.timezone FROM workspaces w JOIN workspace_members m ON m.workspace_id = w.id WHERE m.user_id = $1 AND w.type = 'personal' LIMIT 1`, [user.id])).rows[0];
  if (ws && !(await pool.query('SELECT 1 FROM renewals WHERE workspace_id = $1 LIMIT 1', [ws.id])).rowCount) {
    for (const [name, category, vendor, inDays, cost] of SAMPLES) {
      const cat = (await pool.query('SELECT id FROM categories WHERE workspace_id IS NULL AND name = $1', [category])).rows[0];
      await createRenewal({ id: ws.id, currency: ws.currency, timezone: ws.timezone }, { id: user.id },
        { name, vendor, categoryId: cat?.id, startDate: day(inDays - 365), expiryDate: day(inDays), frequency: 'yearly', expectedCost: String(cost), currency: 'USD' }, null);
    }
    status += '; sample renewals added';
  }
  return status;
}

try {
  console.log(`Operator  ${DEMO.operator.email}: ${await operator()}`);
  console.log(`Customer  ${DEMO.customer.email}: ${await customer()}`);
  console.log('Passwords are listed in the README (development only).');
} finally {
  await pool.end();
}
