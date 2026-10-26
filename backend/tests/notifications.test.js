import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { start, stop, newUser, newCompany, addMember, pool, outbox } from './helpers.js';
import { addDays, todayIn } from '../src/utils/dates.js';
import { dispatchDue, claimBatch, processOne, MAX_ATTEMPTS, recoverStale } from '../src/services/dispatcher.js';
import { ProviderError } from '../src/services/push.js';

before(start);
after(stop);

const today = () => todayIn('UTC');
const TOKEN = 'x'.repeat(40);

/** Providers that record calls and can be told to fail. */
function mocks({ mail, push } = {}) {
  const calls = { mail: [], push: [] };
  return {
    calls,
    sendMail: async (m) => { calls.mail.push(m); if (mail) throw mail; return { provider: 'mock' }; },
    sendPush: async (p) => { calls.push.push(p); if (push) throw push; return { provider: 'fcm', messageId: 'm1' }; },
  };
}

/** Company + a renewal expiring today, so the day-0 reminder is due immediately. */
async function dueRenewal(extra = {}) {
  const owner = await newUser('nown');
  const wid = await newCompany(owner);
  const base = `/workspaces/${wid}`;
  const r = (await owner.post(`${base}/renewals`, {
    name: 'Due now', startDate: addDays(today(), -300), expiryDate: today(), frequency: 'yearly', expectedCost: '1', currency: 'USD', ...extra,
  })).data;
  await makeDue(r.id);
  return { owner, wid, base, r };
}

// reminders wait for 09:00 workspace time; force them due so tests do not depend on the clock
async function makeDue(renewalId) {
  await pool.query("UPDATE notifications SET scheduled_for = now(), next_attempt_at = now() WHERE renewal_id = $1 AND status = 'pending'", [renewalId]);
}
const mine = (userId) => pool.query('SELECT * FROM notifications WHERE user_id = $1 ORDER BY channel', [userId]);

async function run(owner, providers) {
  // only process this test's rows: claim everything due, ours are among them
  return dispatchDue(providers, 500);
}

test('due reminders are delivered over every channel with provider responses recorded', async () => {
  const { owner, r } = await dueRenewal();
  await owner.post('/devices', { platform: 'android', token: TOKEN + 'a' });
  const p = mocks();
  await run(owner, p);
  const rows = (await mine(owner.id)).rows.filter((n) => n.renewal_id === r.id && n.kind === 'reminder');
  assert.equal(rows.length, 3);
  assert.ok(rows.every((n) => n.status === 'sent'), JSON.stringify(rows.map((n) => [n.channel, n.status, n.last_error])));
  assert.ok(p.calls.mail.some((m) => m.to === owner.email && /expires today/.test(m.subject)));
  assert.ok(p.calls.push.some((x) => x.token === TOKEN + 'a'));
  assert.equal(rows.find((n) => n.channel === 'push').provider_response.results[0].messageId, 'm1');
  // inbox shows it; mark read
  const inbox = await owner.get('/notifications');
  assert.ok(inbox.data.items.some((n) => n.renewalId === r.id));
  assert.ok(inbox.data.unreadCount >= 1);
  assert.equal((await owner.post('/notifications/read-all')).status, 200);
  assert.equal((await owner.get('/notifications?unread=true')).data.items.length, 0);
});

test('transient failures retry with exponential backoff, then fail permanently', async () => {
  const { owner, r } = await dueRenewal();
  const p = mocks({ mail: new Error('ETIMEDOUT') });
  await run(owner, p);
  let email = (await pool.query(`SELECT * FROM notifications WHERE renewal_id=$1 AND channel='email' AND kind='reminder'`, [r.id])).rows[0];
  assert.equal(email.status, 'pending');
  assert.equal(email.attempts, 1);
  assert.match(email.last_error, /ETIMEDOUT/);
  const waitS = (new Date(email.next_attempt_at) - Date.now()) / 1000;
  assert.ok(waitS > 50 && waitS < 70, `first backoff ~60s, got ${waitS}`);

  // not due yet => not claimed
  assert.equal((await claimBatch(500)).filter((n) => n.id === email.id).length, 0);

  // exhaust retries
  for (let i = 1; i < MAX_ATTEMPTS; i++) {
    await pool.query('UPDATE notifications SET next_attempt_at = now() WHERE id = $1', [email.id]);
    await run(owner, p);
  }
  email = (await pool.query('SELECT * FROM notifications WHERE id = $1', [email.id])).rows[0];
  assert.equal(email.status, 'failed');
  assert.equal(email.attempts, MAX_ATTEMPTS);
  assert.ok(email.last_error);
});

test('permanent provider error fails immediately without retry', async () => {
  const { owner, r } = await dueRenewal();
  await run(owner, mocks({ mail: new ProviderError('550 mailbox unavailable', { permanent: true }) }));
  const email = (await pool.query(`SELECT * FROM notifications WHERE renewal_id=$1 AND channel='email' AND kind='reminder'`, [r.id])).rows[0];
  assert.equal(email.status, 'failed');
  assert.equal(email.attempts, 1);
});

test('invalid push tokens are deactivated; no devices => skipped', async () => {
  const { owner, r } = await dueRenewal();
  const dev = await owner.post('/devices', { platform: 'ios', token: TOKEN + 'bad' });
  await run(owner, mocks({ push: new ProviderError('not registered', { permanent: true, invalidToken: true }) }));
  const d = (await pool.query('SELECT is_active FROM devices WHERE id = $1', [dev.data.id])).rows[0];
  assert.equal(d.is_active, false);
  const push = (await pool.query(`SELECT * FROM notifications WHERE renewal_id=$1 AND channel='push' AND kind='reminder'`, [r.id])).rows[0];
  assert.equal(push.status, 'sent'); // the attempt completed; the dead token was cleaned up
  const none = await dueRenewal();
  await run(none.owner, mocks());
  const p2 = (await pool.query(`SELECT * FROM notifications WHERE renewal_id=$1 AND channel='push' AND kind='reminder'`, [none.r.id])).rows[0];
  assert.equal(p2.status, 'skipped');
  assert.match(p2.last_error, /no active devices/);
});

test('user and workspace preferences disable channels', async () => {
  const { owner, wid, base, r } = await dueRenewal();
  await owner.post('/devices', { platform: 'android', token: TOKEN + 'pref' });
  assert.equal((await owner.put(`${base}/notification-preferences`, { emailEnabled: false, pushEnabled: true })).status, 200);
  const p = mocks();
  await run(owner, p);
  const rows = Object.fromEntries((await pool.query(`SELECT channel, status, last_error FROM notifications WHERE renewal_id=$1 AND kind='reminder'`, [r.id])).rows.map((x) => [x.channel, x]));
  assert.equal(rows.email.status, 'skipped');
  assert.equal(rows.push.status, 'sent');
  assert.ok(!p.calls.mail.some((m) => m.to === owner.email && m.subject.includes('Due now')));

  // workspace policy overrides user preference
  const w2 = await dueRenewal();
  await w2.owner.post('/devices', { platform: 'android', token: TOKEN + 'pol' });
  await w2.owner.put(`${w2.base}/reminder-rules`, { days: [0], channels: { email: true, push: false } });
  await makeDue(w2.r.id); // rules change re-plans the rows
  await run(w2.owner, mocks());
  const push = (await pool.query(`SELECT status, last_error FROM notifications WHERE renewal_id=$1 AND channel='push' AND kind='reminder'`, [w2.r.id])).rows[0];
  assert.equal(push.status, 'skipped');
  assert.match(push.last_error, /push disabled/);
  void wid;
});

test('cancelled renewal, removed member: nothing is sent', async () => {
  const { owner, wid, base, r } = await dueRenewal();
  const bob = await newUser('bob');
  await addMember(owner, wid, bob, 'member');
  await owner.patch(`${base}/renewals/${r.id}`, { assignedUserId: bob.id });
  const before = (await pool.query(`SELECT count(*)::int n FROM notifications WHERE renewal_id=$1 AND user_id=$2 AND status='pending'`, [r.id, bob.id])).rows[0].n;
  assert.equal(before, 3);
  await owner.del(`${base}/members/${bob.id}`);
  const after = (await pool.query(`SELECT count(*)::int n FROM notifications WHERE renewal_id=$1 AND user_id=$2 AND status='pending'`, [r.id, bob.id])).rows[0].n;
  assert.equal(after, 0, 'removal cancels pending notifications');

  // a row that slipped through (race) is still caught at send time
  const { owner: o2, base: b2, r: r2 } = await dueRenewal();
  const claimed = await claimBatch(500);
  for (const n of claimed.filter((x) => x.renewal_id === r2.id)) {
    await pool.query(`UPDATE renewals SET status='cancelled' WHERE id=$1`, [r2.id]);
    assert.equal(await processOne(n, mocks()), 'skipped');
  }
  assert.ok(claimed.some((x) => x.renewal_id === r2.id));
  void o2; void b2;
});

test('duplicate scheduler runs and parallel claims never double-send', async () => {
  const { owner, r } = await dueRenewal();
  const p = mocks();
  const [a, b] = await Promise.all([claimBatch(500), claimBatch(500)]);
  const ids = [...a, ...b].map((n) => n.id);
  assert.equal(new Set(ids).size, ids.length, 'a row is claimed by exactly one worker');
  for (const n of [...a, ...b]) await processOne(n, p);
  const sentMail = p.calls.mail.filter((m) => m.to === owner.email && m.subject.includes('Due now'));
  assert.equal(sentMail.length, 1);
  void r;
});

test('stale processing rows (crashed worker) are recovered', async () => {
  const { r } = await dueRenewal();
  const claimed = (await claimBatch(500)).filter((n) => n.renewal_id === r.id);
  assert.ok(claimed.length);
  await pool.query(`UPDATE notifications SET locked_at = now() - interval '10 minutes' WHERE id = ANY($1)`, [claimed.map((n) => n.id)]);
  assert.ok(await recoverStale() >= claimed.length);
  const again = (await claimBatch(500)).filter((n) => n.renewal_id === r.id);
  assert.equal(again.length, claimed.length);
});

test('reminder rules: admin only, replans, validation', async () => {
  const { owner, wid, base, r } = await dueRenewal({ expiryDate: addDays(today(), 20) });
  const mem = await newUser('rm');
  await addMember(owner, wid, mem, 'member');
  assert.deepEqual((await mem.get(`${base}/reminder-rules`)).data.days, [30, 7, 1, 0]);
  assert.equal((await mem.put(`${base}/reminder-rules`, { days: [5] })).status, 403);
  assert.equal((await owner.put(`${base}/reminder-rules`, { days: [] })).status, 400);
  const res = await owner.put(`${base}/reminder-rules`, { days: [10, 3] });
  assert.deepEqual(res.data.days, [10, 3]);
  const dates = (await pool.query(`SELECT DISTINCT scheduled_for::date d FROM notifications WHERE renewal_id=$1 AND status='pending' ORDER BY 1`, [r.id])).rows.length;
  assert.equal(dates, 2);
  // members control only their own preferences
  assert.equal((await mem.put(`${base}/notification-preferences`, { emailEnabled: false, pushEnabled: false })).status, 200);
  assert.equal((await owner.get(`${base}/notification-preferences`)).data.emailEnabled, true);
});

test('devices: register, take over token, deactivate; test notification flow', async () => {
  const a = await newUser('da');
  const b = await newUser('db');
  const t = TOKEN + 'shared';
  const d = await a.post('/devices', { platform: 'android', token: t });
  assert.equal(d.status, 201);
  assert.ok(!JSON.stringify(d.body).includes(t), 'token is never echoed back');
  await b.post('/devices', { platform: 'android', token: t });
  assert.equal((await a.get('/devices')).data.length, 0, 'token reassigned to the latest user');
  assert.equal((await a.del(`/devices/${d.data.id}`)).status, 404, 'cannot touch another user device');
  assert.equal((await a.post('/devices', { platform: 'blackberry', token: t })).status, 400);

  // send-test-notification end to end through the worker path
  const base = `/workspaces/${a.personalId}`;
  assert.equal((await a.post(`${base}/notifications/test`)).status, 201);
  const p = mocks();
  await run(a, p);
  assert.ok(p.calls.mail.some((m) => m.to === a.email && m.subject === 'Test notification'));
  assert.ok((await a.get('/notifications')).data.items.some((n) => n.kind === 'test'));
  void outbox;
});

test('SECURITY: notifications and delivery logs are private', async () => {
  const a = await dueRenewal();
  const b = await dueRenewal();
  await run(a.owner, mocks());
  const mineB = (await b.owner.get('/notifications')).data.items;
  assert.ok(mineB.every((n) => n.workspaceId === b.wid));
  assert.equal((await a.owner.get(`${b.base}/notifications/deliveries`)).status, 404);
  const nid = mineB[0]?.id;
  if (nid) assert.equal((await a.owner.post(`/notifications/${nid}/read`)).status, 404);
  const dl = await a.owner.get(`${a.base}/notifications/deliveries`);
  assert.equal(dl.status, 200);
  assert.ok(dl.data.every((n) => n.workspaceId === a.wid));
});
