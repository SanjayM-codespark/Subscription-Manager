// Must set env before any app module is imported.
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'postgres://postgres@localhost:5432/renewal_management_test';
// fake credentials: the suite never reaches Razorpay (billing-helpers.js swaps the provider for an in-memory fake)
process.env.SETTINGS_ENCRYPTION_KEY = 'unit-suite-encryption-key-not-secret';
process.env.RAZORPAY_KEY_ID = 'rzp_test_unitsuite';
process.env.RAZORPAY_KEY_SECRET = 'unit-suite-key-secret';
process.env.RAZORPAY_WEBHOOK_SECRET = 'unit-suite-webhook-secret';

const { migrate } = await import('../src/migrate.js');
const { pool } = await import('../src/config/db.js');
const { createApp } = await import('../src/app.js');
const { outbox } = await import('../src/services/mailer.js');

export { pool, outbox };

let server;
let base;

export async function start() {
  await migrate();
  const cats = ['Software subscriptions', 'Domains', 'SSL certificates', 'Hosting', 'Insurance', 'Other'];
  for (const c of cats) await pool.query('INSERT INTO categories(name) VALUES ($1) ON CONFLICT DO NOTHING', [c]);
  for (const d of [30, 7, 1, 0]) await pool.query('INSERT INTO reminder_rules(days_before) VALUES ($1) ON CONFLICT DO NOTHING', [d]);
  await new Promise((r) => { server = createApp().listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}/api/v1`;
}

export const apiBase = () => base;

export async function stop() {
  await new Promise((r) => server.close(r));
  await pool.end();
}

export const uniq = () => Math.random().toString(36).slice(2, 10);

/** Minimal cookie-jar API client. */
export class Client {
  cookieName = 'sid';
  constructor() { this.cookie = ''; this.csrf = ''; }

  async req(method, path, body) {
    const headers = { 'content-type': 'application/json' };
    if (this.cookie) headers.cookie = this.cookie;
    if (this.csrf) headers['x-csrf-token'] = this.csrf;
    const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const set = res.headers.getSetCookie?.() ?? [];
    for (const c of set) {
      const [pair] = c.split(';');
      if (pair.startsWith(`${this.cookieName}=`)) this.cookie = pair.endsWith('=') ? '' : pair;
    }
    let json = null;
    try { json = await res.json(); } catch { /* empty */ }
    return { status: res.status, body: json, data: json?.data };
  }

  /** Raw binary request (receipt upload/download). */
  async raw(method, path, buf, type) {
    const headers = { cookie: this.cookie, 'x-csrf-token': this.csrf };
    if (type) headers['content-type'] = type;
    const res = await fetch(base + path, { method, headers, body: buf });
    const bytes = Buffer.from(await res.arrayBuffer());
    let json = null;
    try { json = JSON.parse(bytes.toString()); } catch { /* binary */ }
    return { status: res.status, bytes, type: res.headers.get('content-type'), body: json };
  }

  get(p) { return this.req('GET', p); }
  post(p, b = {}) { return this.req('POST', p, b); }
  patch(p, b = {}) { return this.req('PATCH', p, b); }
  put(p, b = {}) { return this.req('PUT', p, b); }
  del(p) { return this.req('DELETE', p); }
}

export const PASSWORD = 'correct-horse-battery';

/** Gives a user a subscription without payment (the way existing accounts are kept working). */
export async function grantSubscription(userId, planCode = 'business') {
  await pool.query(
    `INSERT INTO subscriptions(user_id, plan_id, status, billing_model) SELECT $1, id, 'active', 'complimentary' FROM subscription_plans WHERE code = $2
       ON CONFLICT (user_id) DO UPDATE SET plan_id = EXCLUDED.plan_id, status = 'active', billing_model = 'complimentary', current_period_end = NULL`,
    [userId, planCode],
  );
}

/**
 * A ready-to-use customer: verified account on a Business subscription (granted directly, as for pre-existing accounts)
 * and a signed-in client. Public sign-up needs a paid plan, which billing.test.js covers through the real flow.
 */
export async function newUser(label = 'u', { plan = 'business' } = {}) {
  const { createAccount, hashPassword } = await import('../src/modules/auth/service.js');
  const { withTx } = await import('../src/config/db.js');
  const c = new Client();
  c.email = `${label}-${uniq()}@test.local`.toLowerCase();
  const hash = await hashPassword(PASSWORD);
  const user = await withTx((db) => createAccount(db, { email: c.email, passwordHash: hash, fullName: `Test ${label}`, phone: '+91 98765 43210', emailVerified: true }));
  c.id = user.id;
  if (plan) await grantSubscription(user.id, plan);
  const login = await c.post('/auth/login', { email: c.email, password: PASSWORD });
  if (login.status !== 200) throw new Error(`login failed ${JSON.stringify(login.body)}`);
  c.csrf = login.data.csrfToken;
  const list = await c.get('/workspaces');
  c.personalId = list.data.find((w) => w.type === 'personal').id;
  return c;
}

export async function newCompany(owner, name = 'Acme') {
  const r = await owner.post('/workspaces', { name: `${name} ${uniq()}`, timezone: 'UTC', currency: 'USD' });
  if (r.status !== 201) throw new Error(`company failed ${JSON.stringify(r.body)}`);
  return r.data.id;
}

/** Invites `user` into workspace with role and accepts, via the real flow. */
export async function addMember(owner, workspaceId, user, role = 'member') {
  const inv = await owner.post(`/workspaces/${workspaceId}/invitations`, { email: user.email, role });
  if (inv.status !== 201) throw new Error(`invite failed ${JSON.stringify(inv.body)}`);
  const mail = [...outbox].reverse().find((m) => m.to === user.email && m.subject.startsWith('You are invited'));
  const token = /token=([\w-]+)/.exec(mail.text)[1];
  const acc = await user.post('/workspaces/invitations/accept', { token });
  if (acc.status !== 200) throw new Error(`accept failed ${JSON.stringify(acc.body)}`);
}

/** Client for the separate operator identity (own cookie, own sessions). */
export class OperatorClient extends Client {
  cookieName = 'osid';
}

export const OPERATOR_TEMP_PASSWORD = 'temporary-pass-1234';
export const OPERATOR_PASSWORD = 'operator-strong-pass-5678';

/** Creates an operator directly in the database; signs in and (by default) completes the forced password change. */
export async function newOperator({ changePassword = true } = {}) {
  const { hashOperatorPassword } = await import('../src/modules/platform-admin/operator-auth.js');
  const c = new OperatorClient();
  c.email = `op-${uniq()}@test.local`;
  const { rows } = await pool.query(
    'INSERT INTO operators(email, full_name, password_hash) VALUES ($1,$2,$3) RETURNING id',
    [c.email, 'Test Operator', await hashOperatorPassword(OPERATOR_TEMP_PASSWORD)],
  );
  c.id = rows[0].id;
  const login = await c.post('/platform-admin/auth/login', { email: c.email, password: OPERATOR_TEMP_PASSWORD });
  if (login.status !== 200) throw new Error(`operator login failed ${JSON.stringify(login.body)}`);
  c.csrf = login.data.csrfToken;
  if (changePassword) {
    const r = await c.post('/platform-admin/auth/change-password', { currentPassword: OPERATOR_TEMP_PASSWORD, newPassword: OPERATOR_PASSWORD });
    if (r.status !== 200) throw new Error(`operator password change failed ${JSON.stringify(r.body)}`);
  }
  return c;
}
