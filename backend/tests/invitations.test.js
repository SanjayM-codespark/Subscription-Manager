import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { registerPaid } from './billing-helpers.js';
import { start, stop, Client, newUser, newCompany, outbox, uniq, pool, PASSWORD } from './helpers.js';

before(start);
after(stop);

const inviteToken = (email) => {
  const mail = [...outbox].reverse().find((m) => m.to === email && m.subject.startsWith('You are invited'));
  return /token=([\w-]+)/.exec(mail.text)[1];
};

test('a brand-new person can join from an invitation: preview, register with the invited address, accept', async () => {
  const owner = await newUser('inviter');
  const wid = await newCompany(owner, 'Globex');
  const email = `newbie-${uniq()}@test.local`;
  assert.equal((await owner.post(`/workspaces/${wid}/invitations`, { email, role: 'manager' })).status, 201);
  const token = inviteToken(email);

  // no account and no session needed to see what the invitation is for
  const anon = new Client();
  const preview = await anon.get(`/auth/invitation-preview?token=${token}`);
  assert.equal(preview.status, 200);
  assert.equal(preview.data.email, email);
  assert.equal(preview.data.role, 'manager');
  assert.equal(preview.data.hasAccount, false);
  assert.match(preview.data.workspaceName, /Globex/);
  assert.equal((await anon.get('/auth/invitation-preview?token=not-a-real-token-0000')).status, 400);

  // registering from the invitation link proves the mailbox, so no separate verification step is needed
  const c = new Client();
  assert.equal((await c.post('/auth/register', { email, password: PASSWORD, fullName: 'New Person', phone: '+91 98765 43210', inviteToken: token })).status, 201);
  assert.equal((await anon.get(`/auth/invitation-preview?token=${token}`)).data.hasAccount, true);
  const login = await c.post('/auth/login', { email, password: PASSWORD });
  c.csrf = login.data.csrfToken;
  assert.equal((await c.post('/workspaces/invitations/accept', { token })).status, 200);

  // they are a member with the invited role, and the invitation proved their mailbox
  const ws = await c.get('/workspaces');
  const joined = ws.data.find((w) => w.id === wid);
  assert.equal(joined.role, 'manager');
  const row = await pool.query('SELECT email_verified_at FROM users WHERE email = $1', [email]);
  assert.ok(row.rows[0].email_verified_at);

  // single use, and the preview no longer reveals it
  assert.equal((await anon.get(`/auth/invitation-preview?token=${token}`)).status, 400);
  assert.equal((await c.post('/workspaces/invitations/accept', { token })).status, 400);
});

test('an invitation cannot be accepted by an account with a different email, verified or not', async () => {
  const owner = await newUser('inv2');
  const wid = await newCompany(owner);
  const email = `target-${uniq()}@test.local`;
  await owner.post(`/workspaces/${wid}/invitations`, { email, role: 'member' });
  const token = inviteToken(email);

  // registering someone else's address with this invitation token does not verify it
  const other = new Client();
  const otherEmail = `other-${uniq()}@test.local`;
  const refused = await other.post('/auth/register', { email: otherEmail, password: PASSWORD, fullName: 'Other', phone: '+91 98765 43210', inviteToken: token });
  assert.equal(refused.status, 403, 'an invitation for another address does not open the free sign-up');
  assert.equal(refused.body.error.code, 'PLAN_REQUIRED');
  await registerPaid(other, { email: otherEmail, password: PASSWORD, fullName: 'Other', phone: '+91 98765 43210' });
  assert.equal((await other.post('/auth/login', { email: otherEmail, password: PASSWORD })).status, 403, 'still has to verify its own mailbox');
  const row = await pool.query('SELECT email_verified_at FROM users WHERE email = $1', [otherEmail]);
  assert.equal(row.rows[0].email_verified_at, null);

  // a verified account with a different address is refused and stays as it was
  const verified = await newUser('other-v');
  assert.equal((await verified.post('/workspaces/invitations/accept', { token })).status, 403);
});
