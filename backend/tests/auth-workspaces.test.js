import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { start, stop, Client, newUser, newCompany, addMember, outbox, uniq, PASSWORD, pool } from './helpers.js';

import { registerPaid } from './billing-helpers.js';
before(start);
after(stop);

test('registration creates personal workspace; hash never returned', async () => {
  const c = new Client();
  const email = `reg-${uniq()}@test.local`;
  const r = await registerPaid(c, { email: email.toUpperCase(), password: PASSWORD, fullName: 'Reg', phone: '+91 98765 43210' });
  assert.equal(r.status, 201);
  assert.equal(r.data.user.email, email);
  assert.ok(!JSON.stringify(r.body).includes('password'));
  const dup = await registerPaid(c, { email, password: PASSWORD, fullName: 'Dup', phone: '+91 98765 43210' });
  assert.equal(dup.status, 409);
  const weak = await registerPaid(c, { email: `w-${uniq()}@test.local`, password: 'short', fullName: 'W', phone: '+91 98765 43210' });
  assert.equal(weak.status, 400);
  assert.equal(r.data.user.phone, '+91 98765 43210');
  // a phone number is required and validated
  const noPhone = await registerPaid(c, { email: `np-${uniq()}@test.local`, password: PASSWORD, fullName: 'NP', phone: undefined });
  assert.equal(noPhone.status, 400);
  assert.equal((await registerPaid(c, { email: `bp-${uniq()}@test.local`, password: PASSWORD, fullName: 'BP', phone: 'call me' })).status, 400);
  // the email must be verified before a session is issued
  assert.equal((await c.post('/auth/login', { email, password: PASSWORD })).status, 403);
  const mail = [...outbox].reverse().find((m) => m.to === email && /^(Verify your email|Payment received)/.test(m.subject));
  await c.post('/auth/verify-email', { token: /token=([\w-]+)/.exec(mail.text)[1] });
  const login = await c.post('/auth/login', { email, password: PASSWORD });
  assert.equal(login.status, 200);
  c.csrf = login.data.csrfToken;
  const ws = await c.get('/workspaces');
  assert.equal(ws.data.length, 1);
  assert.equal(ws.data[0].type, 'personal');
  assert.equal(ws.data[0].role, 'owner');
});

test('unauthenticated requests are rejected; CSRF is enforced', async () => {
  const anon = new Client();
  assert.equal((await anon.get('/workspaces')).status, 401);
  assert.equal((await anon.get('/auth/me')).status, 401);
  const u = await newUser();
  const noCsrf = u.csrf;
  u.csrf = '';
  assert.equal((await u.post('/workspaces', { name: 'X' })).status, 403);
  u.csrf = noCsrf;
  assert.equal((await u.post('/workspaces', { name: 'X' })).status, 201);
});

test('wrong password, lockout after repeated failures', async () => {
  const u = await newUser();
  const c = new Client();
  assert.equal((await c.post('/auth/login', { email: u.email, password: 'wrong-password-1' })).status, 401);
  for (let i = 0; i < 4; i++) await c.post('/auth/login', { email: u.email, password: 'wrong-password-1' });
  const locked = await c.post('/auth/login', { email: u.email, password: PASSWORD });
  assert.equal(locked.status, 401);
  assert.match(locked.body.error.message, /locked/i);
});

test('password reset: single use, revokes sessions', async () => {
  const u = await newUser();
  await new Client().post('/auth/forgot-password', { email: u.email });
  const mail = [...outbox].reverse().find((m) => m.to === u.email && m.subject === 'Reset your password');
  const token = /token=([\w-]+)/.exec(mail.text)[1];
  const c = new Client();
  assert.equal((await c.post('/auth/reset-password', { token, password: 'brand-new-password-1' })).status, 200);
  assert.equal((await c.post('/auth/reset-password', { token, password: 'another-new-password' })).status, 400);
  assert.equal((await u.get('/auth/me')).status, 401, 'old session revoked');
  assert.equal((await c.post('/auth/login', { email: u.email, password: 'brand-new-password-1' })).status, 200);
  // unknown email responds identically
  assert.equal((await c.post('/auth/forgot-password', { email: 'nobody@test.local' })).status, 200);
});

test('logout revokes the session', async () => {
  const u = await newUser();
  assert.equal((await u.post('/auth/logout')).status, 200);
  assert.equal((await u.get('/auth/me')).status, 401);
});

test('an unverified account cannot sign in; it gets a new link and can enter after verifying', async () => {
  const c = new Client();
  const email = `unv-${uniq()}@test.local`;
  await registerPaid(c, { email, password: PASSWORD, fullName: 'U', phone: '+91 98765 43210' });
  const verifyMails = () => outbox.filter((m) => m.to === email && /^(Verify your email|Payment received)/.test(m.subject));
  assert.equal(verifyMails().length, 1);

  // wrong password still looks like any other failed login, and sends nothing
  assert.equal((await c.post('/auth/login', { email, password: 'wrong-password-1' })).status, 401);

  // right password, unverified: refused with a clear code, no session cookie
  await pool.query("UPDATE email_verification_tokens SET created_at = now() - interval '5 minutes' WHERE user_id = (SELECT id FROM users WHERE email = $1)", [email]);
  const blocked = await c.post('/auth/login', { email, password: PASSWORD });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.body.error.code, 'EMAIL_NOT_VERIFIED');
  assert.equal(c.cookie, '');
  assert.equal((await c.get('/workspaces')).status, 401);
  assert.equal(verifyMails().length, 2, 'a fresh verification link is mailed on the blocked attempt');

  // links are not spammed: an immediate retry does not send another
  await c.post('/auth/login', { email, password: PASSWORD });
  assert.equal(verifyMails().length, 2);

  // public resend answers the same for known, unknown and verified addresses
  const known = await c.post('/auth/resend-verification-email', { email });
  const unknown = await c.post('/auth/resend-verification-email', { email: `nobody-${uniq()}@test.local` });
  assert.equal(known.status, 200);
  assert.deepEqual(known.body, unknown.body);

  // after verifying with the link, sign-in works and the dashboard data is reachable
  const token = /token=([\w-]+)/.exec(verifyMails().at(-1).text)[1];
  assert.equal((await c.post('/auth/verify-email', { token })).status, 200);
  const ok = await c.post('/auth/login', { email, password: PASSWORD });
  assert.equal(ok.status, 200);
  c.csrf = ok.data.csrfToken;
  assert.equal((await c.get('/workspaces')).status, 200);
  assert.equal(ok.data.user.emailVerified, true);
});

test('a session that predates verification is locked out of everything except verification itself', async () => {
  const c = new Client();
  const email = `old-${uniq()}@test.local`;
  const reg = await registerPaid(c, { email, password: PASSWORD, fullName: 'Old', phone: '+91 98765 43210' });
  const { createSession } = await import('../src/modules/auth/service.js');
  const s = await createSession(reg.data.user.id, { ip: '127.0.0.1', userAgent: 'test' });
  c.cookie = `sid=${s.token}`; c.csrf = s.csrf;
  assert.equal((await c.get('/auth/me')).status, 200); // the app needs this to show the "verify" screen
  const blocked = await c.get('/workspaces');
  assert.equal(blocked.status, 403);
  assert.equal(blocked.body.error.code, 'EMAIL_NOT_VERIFIED');
  assert.equal((await c.post('/workspaces', { name: 'Nope' })).status, 403);
  assert.equal((await c.post('/auth/resend-verification')).status, 200);
});

test('invitations, roles, removal and access loss', async () => {
  const owner = await newUser('owner');
  const bob = await newUser('bob');
  const mallory = await newUser('mal');
  const wid = await newCompany(owner);

  // invitation for a different email cannot be accepted by someone else
  await owner.post(`/workspaces/${wid}/invitations`, { email: bob.email, role: 'member' });
  const mail = [...outbox].reverse().find((m) => m.to === bob.email && m.subject.startsWith('You are invited'));
  const token = /token=([\w-]+)/.exec(mail.text)[1];
  assert.equal((await mallory.post('/workspaces/invitations/accept', { token })).status, 403);
  assert.equal((await bob.post('/workspaces/invitations/accept', { token })).status, 200);
  assert.equal((await bob.post('/workspaces/invitations/accept', { token })).status, 400, 'single use');

  const members = await owner.get(`/workspaces/${wid}/members`);
  assert.equal(members.data.length, 2);

  // member cannot manage
  assert.equal((await bob.post(`/workspaces/${wid}/invitations`, { email: 'x@test.local', role: 'member' })).status, 403);
  assert.equal((await bob.patch(`/workspaces/${wid}`, { name: 'Hacked' })).status, 403);
  assert.equal((await bob.del(`/workspaces/${wid}`)).status, 403);
  assert.equal((await bob.post(`/workspaces/${wid}/transfer-ownership`, { userId: bob.id })).status, 403);

  // owner role changes
  assert.equal((await owner.patch(`/workspaces/${wid}/members/${bob.id}`, { role: 'admin' })).status, 200);
  // admin cannot touch owner or escalate
  assert.equal((await bob.patch(`/workspaces/${wid}/members/${owner.id}`, { role: 'member' })).status, 403);
  assert.equal((await bob.del(`/workspaces/${wid}/members/${owner.id}`)).status, 403);
  assert.equal((await bob.del(`/workspaces/${wid}`)).status, 403, 'admin cannot delete');

  // removed member loses access immediately
  assert.equal((await owner.del(`/workspaces/${wid}/members/${bob.id}`)).status, 200);
  assert.equal((await bob.get(`/workspaces/${wid}`)).status, 404);
  assert.equal((await bob.get(`/workspaces/${wid}/members`)).status, 404);
});

test('ownership transfer keeps exactly one owner', async () => {
  const a = await newUser('a');
  const b = await newUser('b');
  const wid = await newCompany(a);
  await addMember(a, wid, b, 'admin');
  assert.equal((await a.post(`/workspaces/${wid}/transfer-ownership`, { userId: b.id })).status, 200);
  const owners = await pool.query(`SELECT user_id FROM workspace_members WHERE workspace_id=$1 AND role='owner' AND status='active'`, [wid]);
  assert.equal(owners.rowCount, 1);
  assert.equal(owners.rows[0].user_id, b.id);
  assert.equal((await a.del(`/workspaces/${wid}`)).status, 403);
  assert.equal((await b.del(`/workspaces/${wid}`)).status, 200);
  assert.equal((await b.get(`/workspaces/${wid}`)).status, 404);
});

test('tenant isolation: outsider cannot see or modify another workspace', async () => {
  const a = await newUser('compA');
  const b = await newUser('compB');
  const wa = await newCompany(a, 'A');
  const wb = await newCompany(b, 'B');
  for (const [m, p, body] of [
    ['get', `/workspaces/${wb}`], ['get', `/workspaces/${wb}/members`], ['get', `/workspaces/${wb}/invitations`],
    ['patch', `/workspaces/${wb}`, { name: 'x' }], ['del', `/workspaces/${wb}`],
    ['post', `/workspaces/${wb}/invitations`, { email: 'z@test.local', role: 'member' }],
    ['post', `/workspaces/${wb}/transfer-ownership`, { userId: a.id }],
  ]) {
    const r = await a[m](p, body);
    assert.equal(r.status, 404, `${m} ${p}`);
  }
  assert.equal((await a.get(`/workspaces/${wa}`)).status, 200);
  assert.equal((await b.get(`/workspaces/${wb}`)).status, 200);
  // personal workspaces are private too
  assert.equal((await a.get(`/workspaces/${b.personalId}`)).status, 404);
  // malformed ids do not error out
  assert.equal((await a.get('/workspaces/not-a-uuid')).status, 404);
});

test('personal workspace cannot invite or be deleted', async () => {
  const u = await newUser();
  assert.equal((await u.post(`/workspaces/${u.personalId}/invitations`, { email: 'q@test.local', role: 'member' })).status, 400);
  assert.equal((await u.del(`/workspaces/${u.personalId}`)).status, 400);
});

test('verification link tolerates repeat opens; unknown tokens are rejected', async () => {
  const c = new Client();
  const email = `ver-${uniq()}@test.local`;
  await registerPaid(c, { email, password: PASSWORD, fullName: 'Ver', phone: '+91 98765 43210' });
  const mail = [...outbox].reverse().find((m) => m.to === email && /^(Verify your email|Payment received)/.test(m.subject));
  const token = /token=([\w-]+)/.exec(mail.text)[1];
  assert.equal((await c.post('/auth/verify-email', { token })).status, 200);
  assert.equal((await c.post('/auth/verify-email', { token })).status, 200); // double render / mail scanner
  assert.equal((await c.post('/auth/verify-email', { token: 'x'.repeat(43) })).status, 400);
  const row = await pool.query('SELECT email_verified_at FROM users WHERE email = $1', [email]);
  assert.ok(row.rows[0].email_verified_at);
});
