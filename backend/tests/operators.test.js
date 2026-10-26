import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { start, stop, newUser, newOperator, OperatorClient, OPERATOR_TEMP_PASSWORD, OPERATOR_PASSWORD, pool, Client, PASSWORD } from './helpers.js';

before(start);
after(stop);

test('operator and customer identities are fully separate', async () => {
  const op = await newOperator();
  const customer = await newUser('cust');

  // customers cannot sign in on the operator endpoint, and operators cannot sign in as customers
  const asCustomer = await new OperatorClient().post('/platform-admin/auth/login', { email: customer.email, password: PASSWORD });
  assert.equal(asCustomer.status, 401);
  const opOnCustomerLogin = await new Client().post('/auth/login', { email: op.email, password: OPERATOR_PASSWORD });
  assert.equal(opOnCustomerLogin.status, 401);

  // cookies are not interchangeable: an operator cookie opens no customer API and vice versa
  const swapped = new Client();
  swapped.cookie = op.cookie.replace('osid=', 'sid=');
  assert.equal((await swapped.get('/auth/me')).status, 401);
  const swappedOp = new OperatorClient();
  swappedOp.cookie = customer.cookie.replace('sid=', 'osid=');
  assert.equal((await swappedOp.get('/platform-admin/stats')).status, 401);

  assert.equal((await op.get('/workspaces')).status, 401); // operator session grants no tenant access
  assert.equal((await op.get('/platform-admin/stats')).status, 200);

  // customer accounts no longer carry an operator flag
  const me = await customer.get('/auth/me');
  assert.ok(!('isPlatformAdmin' in me.data.user));
});

test('operator must replace the temporary password before using the console', async () => {
  const op = await newOperator({ changePassword: false });
  const gated = await op.get('/platform-admin/stats');
  assert.equal(gated.status, 403);
  assert.equal(gated.body.error.code, 'PASSWORD_CHANGE_REQUIRED');
  const me = await op.get('/platform-admin/auth/me');
  assert.equal(me.status, 200);
  assert.equal(me.data.operator.mustChangePassword, true);

  const short = await op.post('/platform-admin/auth/change-password', { currentPassword: OPERATOR_TEMP_PASSWORD, newPassword: 'short' });
  assert.equal(short.status, 400);
  const wrong = await op.post('/platform-admin/auth/change-password', { currentPassword: 'not-the-password', newPassword: OPERATOR_PASSWORD });
  assert.equal(wrong.status, 400);
  const same = await op.post('/platform-admin/auth/change-password', { currentPassword: OPERATOR_TEMP_PASSWORD, newPassword: OPERATOR_TEMP_PASSWORD });
  assert.equal(same.status, 400);

  const ok = await op.post('/platform-admin/auth/change-password', { currentPassword: OPERATOR_TEMP_PASSWORD, newPassword: OPERATOR_PASSWORD });
  assert.equal(ok.status, 200);
  assert.equal((await op.get('/platform-admin/stats')).status, 200);

  // the old password no longer works, the new one does
  assert.equal((await new OperatorClient().post('/platform-admin/auth/login', { email: op.email, password: OPERATOR_TEMP_PASSWORD })).status, 401);
  assert.equal((await new OperatorClient().post('/platform-admin/auth/login', { email: op.email, password: OPERATOR_PASSWORD })).status, 200);
});

test('operator sessions: CSRF, logout, lockout, disabled accounts', async () => {
  const op = await newOperator();

  // state-changing requests need the per-session CSRF token
  const noCsrf = new OperatorClient();
  noCsrf.cookie = op.cookie;
  const refused = await noCsrf.post('/platform-admin/config/categories', { name: `NoCsrf-${Date.now()}` });
  assert.equal(refused.status, 403);

  // another session is revoked when the password is changed from a different one
  const second = new OperatorClient();
  const l2 = await second.post('/platform-admin/auth/login', { email: op.email, password: OPERATOR_PASSWORD });
  second.csrf = l2.data.csrfToken;
  assert.equal((await second.get('/platform-admin/stats')).status, 200);
  const NEXT = 'another-strong-pass-9012';
  assert.equal((await op.post('/platform-admin/auth/change-password', { currentPassword: OPERATOR_PASSWORD, newPassword: NEXT })).status, 200);
  assert.equal((await second.get('/platform-admin/stats')).status, 401);
  assert.equal((await op.get('/platform-admin/stats')).status, 200);

  // logout revokes the session
  assert.equal((await op.post('/platform-admin/auth/logout')).status, 200);
  assert.equal((await op.get('/platform-admin/stats')).status, 401);

  // repeated wrong passwords lock the account, even for the right password afterwards
  const attacker = new OperatorClient();
  for (let i = 0; i < 5; i++) assert.equal((await attacker.post('/platform-admin/auth/login', { email: op.email, password: 'wrong-password-123' })).status, 401);
  const locked = await attacker.post('/platform-admin/auth/login', { email: op.email, password: NEXT });
  assert.equal(locked.status, 401);
  assert.match(locked.body.error.message, /locked/i);

  // disabling an operator ends its sessions' usefulness immediately
  const op2 = await newOperator();
  await pool.query(`UPDATE operators SET status = 'disabled' WHERE id = $1`, [op2.id]);
  assert.equal((await op2.get('/platform-admin/stats')).status, 401);
  assert.equal((await new OperatorClient().post('/platform-admin/auth/login', { email: op2.email, password: OPERATOR_PASSWORD })).status, 401);
});

test('operator actions are audited under the operator, not a customer user', async () => {
  const op = await newOperator();
  const cat = await op.post('/platform-admin/config/categories', { name: `Audited-${Date.now()}` });
  assert.equal(cat.status, 201);
  const { rows } = await pool.query(
    `SELECT action, actor_user_id FROM audit_logs WHERE actor_operator_id = $1 ORDER BY id`, [op.id],
  );
  const actions = rows.map((r) => r.action);
  assert.ok(actions.includes('platform.operator_login'));
  assert.ok(actions.includes('platform.operator_password_changed'));
  assert.ok(actions.includes('platform.category_created'));
  assert.ok(rows.every((r) => r.actor_user_id === null));

  const list = await op.get('/platform-admin/audit?action=platform.');
  assert.ok(list.data.some((a) => a.action === 'platform.category_created' && a.actor === op.email && a.byOperator === true));
});
