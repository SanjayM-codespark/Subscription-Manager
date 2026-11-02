// The 25-case login / register checklist, server side. Case numbers match the checklist.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { start, stop, apiBase, Client, newUser, newCompany, newOperator, outbox, uniq, pool, PASSWORD } from './helpers.js';

import { registerPaid } from './billing-helpers.js';
before(start);
after(stop);

const PHONE = '+91 98765 43210';
const verifyAndLogin = async (email, password = PASSWORD) => {
  const c = new Client();
  const mail = [...outbox].reverse().find((m) => m.to === email && /^(Verify your email|Payment received)/.test(m.subject));
  await c.post('/auth/verify-email', { token: /token=([\w-]+)/.exec(mail.text)[1] });
  const l = await c.post('/auth/login', { email, password });
  c.csrf = l.data?.csrfToken;
  return { c, res: l };
};
const register = (c, over = {}) => registerPaid(c, { email: `t-${uniq()}@test.local`, password: PASSWORD, fullName: 'Case', phone: PHONE, ...over });

test('1-3 required fields: both empty, email only missing, password only missing', async () => {
  const c = new Client();
  const both = await c.post('/auth/login', { email: '', password: '' });
  assert.equal(both.status, 400);
  assert.ok(both.body.error.details.email, 'email is reported');
  assert.ok(both.body.error.details.password, 'password is reported');
  const noEmail = await c.post('/auth/login', { email: '', password: 'something' });
  assert.equal(noEmail.status, 400);
  assert.ok(noEmail.body.error.details.email);
  assert.ok(!noEmail.body.error.details.password);
  const noPw = await c.post('/auth/login', { email: 'a@b.co', password: '' });
  assert.equal(noPw.status, 400);
  assert.ok(noPw.body.error.details.password);
  assert.ok(!noPw.body.error.details.email);
  assert.equal((await c.post('/auth/login', {})).status, 400, 'missing keys behave the same as empty values');
});

test('4-6 correct login works; wrong password and unknown email fail identically', async () => {
  const u = await newUser('c4');
  const c = new Client();
  const good = await c.post('/auth/login', { email: u.email, password: PASSWORD });
  assert.equal(good.status, 200);
  assert.equal(good.data.user.email, u.email);
  assert.ok(good.data.csrfToken);
  assert.ok(c.cookie.startsWith('sid='), 'session cookie issued');
  assert.ok(!JSON.stringify(good.body).includes('password'), 'no hash in the response');

  const wrong = await new Client().post('/auth/login', { email: u.email, password: 'Wrong-password-1' });
  const unknown = await new Client().post('/auth/login', { email: `nobody-${uniq()}@test.local`, password: 'Wrong-password-1' });
  assert.equal(wrong.status, 401);
  assert.equal(unknown.status, 401);
  assert.deepEqual(wrong.body, unknown.body, 'identical body: no hint which part was wrong or whether the account exists');
});

test('7 invalid email formats are rejected before any lookup', async () => {
  const c = new Client();
  for (const email of ['plainaddress', 'a@', '@b.co', 'a b@c.co', 'a@b', 'a@@b.co', 'a@b..co']) {
    const r = await c.post('/auth/login', { email, password: 'x' });
    assert.equal(r.status, 400, email);
    assert.ok(r.body.error.details.email, email);
  }
});

test('8-9 email is trimmed and case-insensitive on register and login', async () => {
  const base = `Mixed.Case-${uniq()}@Test.Local`;
  const reg = await register(new Client(), { email: `  ${base}  ` });
  assert.equal(reg.status, 201);
  assert.equal(reg.data.user.email, base.toLowerCase(), 'stored trimmed and lowercased');
  const { res } = await verifyAndLogin(base.toLowerCase());
  assert.equal(res.status, 200);
  for (const variant of [`  ${base.toLowerCase()}  `, base.toUpperCase(), base]) {
    assert.equal((await new Client().post('/auth/login', { email: variant, password: PASSWORD })).status, 200, JSON.stringify(variant));
  }
  // the same address in another case is the same account
  assert.equal((await register(new Client(), { email: base.toUpperCase() })).status, 409);
});

test('10 the password is case sensitive', async () => {
  const u = await newUser('c10');
  for (const pw of [PASSWORD.toUpperCase(), PASSWORD.toLowerCase().replace('c', 'C'), ` ${PASSWORD}`, `${PASSWORD} `]) {
    assert.equal((await new Client().post('/auth/login', { email: u.email, password: pw })).status, 401, JSON.stringify(pw));
  }
  assert.equal((await new Client().post('/auth/login', { email: u.email, password: PASSWORD })).status, 200);
});

test('11 passwords with special characters, spaces and unicode are accepted as typed', async () => {
  for (const pw of ['P@ss w0rd!#$%^&*()_+-=[]{};\':",./<>?`~\\|', 'пароль-密码-🔐-1234567', '   spaces  inside   ']) {
    const email = `sp-${uniq()}@test.local`;
    assert.equal((await register(new Client(), { email, password: pw })).status, 201, pw);
    const { res } = await verifyAndLogin(email, pw);
    assert.equal(res.status, 200, `login with ${pw}`);
    assert.equal((await new Client().post('/auth/login', { email, password: `${pw}x` })).status, 401);
  }
});

test('12 very long input is refused safely', async () => {
  const c = new Client();
  const longEmail = `${'a'.repeat(250)}@test.local`;
  assert.equal((await c.post('/auth/login', { email: longEmail, password: 'x' })).status, 400);
  assert.equal((await c.post('/auth/login', { email: 'a@b.co', password: 'p'.repeat(129) })).status, 400);
  assert.equal((await register(c, { password: 'p'.repeat(129) })).status, 400);
  assert.equal((await register(c, { fullName: 'n'.repeat(201) })).status, 400);
  // an oversized body is rejected by the server before it is parsed, and the server stays up
  const huge = await c.post('/auth/login', { email: 'a@b.co', password: 'x'.repeat(200_000) });
  assert.ok([400, 413].includes(huge.status));
  assert.equal((await c.get('/auth/me')).status, 401, 'server still answering');
  // the longest accepted password (128) works end to end
  const email = `lp-${uniq()}@test.local`;
  const pw = 'Ab1!'.repeat(32);
  assert.equal((await register(new Client(), { email, password: pw })).status, 201);
  assert.equal((await verifyAndLogin(email, pw)).res.status, 200);
});

test('13 SQL injection does not bypass authentication or damage data', async () => {
  const victim = await newUser('c13');
  const c = new Client();
  const payloads = ["' OR '1'='1", "' OR 1=1 --", "admin'--", "'; DROP TABLE users; --", '" OR ""="', "') OR ('1'='1"];
  for (const p of payloads) {
    const asPassword = await c.post('/auth/login', { email: victim.email, password: p });
    assert.equal(asPassword.status, 401, `password ${p}`);
    const asEmail = await c.post('/auth/login', { email: p, password: p });
    assert.equal(asEmail.status, 400, `email ${p}`);
    const embedded = await c.post('/auth/login', { email: `${p}@test.local`, password: p });
    assert.ok([400, 401].includes(embedded.status), `embedded ${p}`);
    assert.equal(c.cookie, '', 'never a session');
  }
  // injection text in a free-text field is stored as plain data
  const name = "Robert'); DROP TABLE users;--";
  const email = `sqli-${uniq()}@test.local`;
  assert.equal((await register(new Client(), { email, fullName: name })).status, 201);
  const { rows } = await pool.query('SELECT full_name FROM users WHERE email = $1', [email]);
  assert.equal(rows[0].full_name, name);
  assert.ok((await pool.query('SELECT count(*)::int AS n FROM users')).rows[0].n > 0, 'users table intact');
  // query-string injection on list endpoints is rejected by validation
  const wid = await newCompany(victim);
  assert.equal((await victim.get(`/workspaces/${wid}/renewals?sort=name;drop table users`)).status, 400);
  assert.equal((await victim.get(`/workspaces/${wid}/renewals?q=${encodeURIComponent("' OR 1=1 --")}`)).status, 200);
});

test('14 HTML / JavaScript input is stored as text and never served as markup', async () => {
  const xss = '<script>alert(1)</script><img src=x onerror=alert(2)>';
  assert.equal((await register(new Client(), { email: `${xss}@test.local` })).status, 400, 'not a valid email');
  const email = `xss-${uniq()}@test.local`;
  const reg = await register(new Client(), { email, fullName: xss });
  assert.equal(reg.status, 201);
  assert.equal(reg.data.user.fullName, xss, 'kept verbatim as data');
  const { c } = await verifyAndLogin(email);
  const me = await c.get('/auth/me');
  assert.equal(me.data.user.fullName, xss);
  // JSON content type + nosniff: a browser will not interpret the payload as HTML
  const res = await fetch(`${apiBase()}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password: xss }) });
  assert.match(res.headers.get('content-type'), /application\/json/);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.ok(!(await res.text()).includes('<script>'), 'input is never echoed back into an error');
  // the verification mail escapes the name
  const mail = [...outbox].reverse().find((m) => m.to === email && /^(Verify your email|Payment received)/.test(m.subject));
  assert.ok(!mail.html.includes('<script>'), 'HTML mail escapes user text');
  assert.ok(mail.html.includes('&lt;script&gt;'));
});

test('15a lockout: 5 wrong passwords lock the account, even for the right password, and a reset clears it', async () => {
  const u = await newUser('c15');
  const c = new Client();
  for (let i = 0; i < 4; i++) assert.equal((await c.post('/auth/login', { email: u.email, password: `wrong-${i}-pass-word` })).status, 401);
  assert.equal((await c.post('/auth/login', { email: u.email, password: PASSWORD })).status, 200, 'under the threshold, the right password still works and resets the counter');
  for (let i = 0; i < 5; i++) await c.post('/auth/login', { email: u.email, password: `wrong-${i}-pass-word` });
  const locked = await c.post('/auth/login', { email: u.email, password: PASSWORD });
  assert.equal(locked.status, 401);
  assert.match(locked.body.error.message, /locked/i);
  const { rows } = await pool.query('SELECT locked_until FROM users WHERE email = $1', [u.email]);
  assert.ok(rows[0].locked_until > new Date(), 'lock is stored with an expiry');
  await pool.query("UPDATE users SET locked_until = now() - interval '1 minute' WHERE email = $1", [u.email]);
  assert.equal((await c.post('/auth/login', { email: u.email, password: PASSWORD })).status, 200, 'lock expires by itself');
});

test('15b rate limit: production limits stop a flood of login attempts (HTTP 429)', async () => {
  const out = execFileSync(process.execPath, [fileURLToPath(new URL('./limiter-probe.mjs', import.meta.url))], { encoding: 'utf8', timeout: 30000 });
  const { statuses, retryAfter } = JSON.parse(out.trim().split('\n').pop());
  assert.deepEqual(statuses.slice(0, 20), Array(20).fill(401), 'first 20 attempts reach the handler');
  assert.deepEqual(statuses.slice(20), Array(5).fill(429), 'attempts 21+ are refused');
  assert.ok(Number(retryAfter) > 0, 'Retry-After tells the client when to try again');
});

test('18 forgot / reset password: generic answer, single-use expiring link, sessions revoked, old password dead', async () => {
  const u = await newUser('c18');
  const anon = new Client();
  const known = await anon.post('/auth/forgot-password', { email: u.email });
  const unknown = await anon.post('/auth/forgot-password', { email: `nobody-${uniq()}@test.local` });
  assert.equal(known.status, 200);
  assert.deepEqual(known.body, unknown.body, 'same answer whether or not the account exists');
  assert.equal((await anon.post('/auth/forgot-password', { email: 'not-an-email' })).status, 400);
  const mails = outbox.filter((m) => m.to === u.email && /reset/i.test(m.subject));
  assert.equal(mails.length, 1);
  assert.equal(outbox.filter((m) => m.to.startsWith('nobody-')).length, 0, 'nothing is sent for an unknown address');
  const token = /token=([\w-]+)/.exec(mails[0].text)[1];

  assert.equal((await anon.post('/auth/reset-password', { token, password: 'short' })).status, 400, 'weak password refused, link still usable');
  assert.equal((await anon.post('/auth/reset-password', { token: 'x'.repeat(40), password: 'A-new-strong-pass-1' })).status, 400);
  assert.equal((await u.get('/workspaces')).status, 200);
  const NEW = 'A-new-strong-pass-1';
  assert.equal((await anon.post('/auth/reset-password', { token, password: NEW })).status, 200);
  assert.equal((await anon.post('/auth/reset-password', { token, password: 'Another-pass-2222' })).status, 400, 'the link works once');
  assert.equal((await u.get('/workspaces')).status, 401, 'existing sessions are signed out');
  assert.equal((await new Client().post('/auth/login', { email: u.email, password: PASSWORD })).status, 401, 'old password no longer works');
  assert.equal((await new Client().post('/auth/login', { email: u.email, password: NEW })).status, 200);

  // an expired link is refused
  await anon.post('/auth/forgot-password', { email: u.email });
  const t2 = /token=([\w-]+)/.exec(outbox.filter((m) => m.to === u.email && /reset/i.test(m.subject)).at(-1).text)[1];
  await pool.query("UPDATE password_reset_tokens SET expires_at = now() - interval '1 second' WHERE used_at IS NULL AND user_id = (SELECT id FROM users WHERE email = $1)", [u.email]);
  assert.equal((await anon.post('/auth/reset-password', { token: t2, password: 'Yet-another-pass-3' })).status, 400);
});

test('19-20 logout and expiry end the session server side, so Back/replay cannot reach protected data', async () => {
  const u = await newUser('c19');
  assert.equal((await u.get('/workspaces')).status, 200);
  const stale = u.cookie;
  assert.equal((await u.post('/auth/logout')).status, 200);
  const replay = new Client(); replay.cookie = stale;
  assert.equal((await replay.get('/workspaces')).status, 401, 'the old cookie is dead after logout');
  assert.equal((await replay.get('/auth/me')).status, 401);

  const v = await newUser('c20');
  assert.equal((await v.get('/workspaces')).status, 200);
  await pool.query("UPDATE sessions SET expires_at = now() - interval '1 second' WHERE user_id = (SELECT id FROM users WHERE email = $1)", [v.email]);
  assert.equal((await v.get('/workspaces')).status, 401, 'expired sessions are refused');
  assert.equal((await new Client().post('/auth/login', { email: v.email, password: PASSWORD })).status, 200, 'signing in again works');
});

test('21 many simultaneous logins are all handled; each success gets its own session', async () => {
  const u = await newUser('c21');
  const before = (await pool.query('SELECT count(*)::int AS n FROM sessions WHERE user_id = (SELECT id FROM users WHERE email = $1)', [u.email])).rows[0].n;
  const results = await Promise.all(Array.from({ length: 8 }, () => new Client().post('/auth/login', { email: u.email, password: PASSWORD })));
  assert.ok(results.every((r) => r.status === 200));
  assert.equal(new Set(results.map((r) => r.data.csrfToken)).size, 8, 'distinct sessions');
  const after = (await pool.query('SELECT count(*)::int AS n FROM sessions WHERE user_id = (SELECT id FROM users WHERE email = $1)', [u.email])).rows[0].n;
  assert.equal(after - before, 8);
});

test('25 tenant isolation: another company\'s data is unreachable by every route and ID', async () => {
  const a = await newUser('iso-a');
  const b = await newUser('iso-b');
  const wa = await newCompany(a);
  const wb = await newCompany(b);
  const r = (await a.post(`/workspaces/${wa}/renewals`, { name: 'Secret', startDate: '2026-01-01', expiryDate: '2027-01-01', frequency: 'yearly', expectedCost: '10', currency: 'USD' })).data;
  const pay = (await a.post(`/workspaces/${wa}/renewals/${r.id}/payments`, { amount: '5', currency: 'USD', paymentDate: '2026-02-01', method: 'card' })).data;

  // B uses A's workspace id
  for (const path of [`/workspaces/${wa}`, `/workspaces/${wa}/renewals`, `/workspaces/${wa}/renewals/${r.id}`, `/workspaces/${wa}/payments`, `/workspaces/${wa}/payments/${pay.id}`,
    `/workspaces/${wa}/members`, `/workspaces/${wa}/invitations`, `/workspaces/${wa}/categories`, `/workspaces/${wa}/audit-logs`, `/workspaces/${wa}/dashboard`, `/workspaces/${wa}/reports/upcoming`]) {
    assert.equal((await b.get(path)).status, 404, `GET ${path}`);
  }
  assert.equal((await b.patch(`/workspaces/${wa}/renewals/${r.id}`, { name: 'Hacked' })).status, 404);
  assert.equal((await b.post(`/workspaces/${wa}/renewals/${r.id}/cancel`)).status, 404);
  assert.equal((await b.post(`/workspaces/${wa}/invitations`, { email: 'x@test.local', role: 'admin' })).status, 404);
  // B uses A's record ids inside B's own workspace: not found, never A's data
  assert.equal((await b.get(`/workspaces/${wb}/renewals/${r.id}`)).status, 404);
  assert.equal((await b.get(`/workspaces/${wb}/payments/${pay.id}`)).status, 404);
  assert.equal((await b.post(`/workspaces/${wb}/renewals/${r.id}/payments`, { amount: '1', currency: 'USD', paymentDate: '2026-02-01', method: 'card' })).status, 404);
  // lists only ever count the caller's own rows
  assert.equal((await b.get(`/workspaces/${wb}/renewals`)).body.meta.total, 0);
  // the existence of A's workspace is not distinguishable from a random id
  assert.deepEqual((await b.get(`/workspaces/${wa}/renewals`)).body, (await b.get(`/workspaces/${'0'.repeat(8)}-0000-4000-8000-${'0'.repeat(12)}/renewals`)).body);
  // an operator session is not a customer session either
  const op = await newOperator();
  assert.equal((await op.get(`/workspaces/${wa}/renewals`)).status, 401);
  // A still sees everything
  assert.equal((await a.get(`/workspaces/${wa}/renewals/${r.id}`)).data.name, 'Secret');
  assert.equal((await b.get(`/workspaces/${wa}/renewals/${r.id}`)).status, 404);
});
