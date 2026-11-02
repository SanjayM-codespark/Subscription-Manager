import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { start, stop, newUser, newCompany, addMember, pool, outbox } from './helpers.js';
import { addDays, todayIn } from '../src/utils/dates.js';
import { dispatchDue, claimBatch, processOne, MAX_ATTEMPTS, recoverStale } from '../src/services/dispatcher.js';
import { ProviderError } from '../src/services/provider-error.js';

before(start);
after(stop);

const today = () => todayIn('UTC');
const TOKEN = 'x'.repeat(40);

/** Providers that record calls and can be told to fail. */
function mocks({ mail } = {}) {
  const calls = { mail: [] };
  return {
    calls,
    sendMail: async (m) => { calls.mail.push(m); if (mail) throw mail; return { provider: 'mock' }; },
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
  assert.deepEqual(rows.find((n) => n.channel === 'push').provider_response, { provider: 'browser', browsers: 1 });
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

test('a removed browser gets no alert; a user with no registered browser is skipped', async () => {
  const { owner, r } = await dueRenewal();
  const dev = await owner.post('/devices', { platform: 'web', token: TOKEN + 'gone' });
  await owner.del(`/devices/${dev.data.id}`);
  await run(owner, mocks());
  const push = (await pool.query(`SELECT * FROM notifications WHERE renewal_id=$1 AND channel='push' AND kind='reminder'`, [r.id])).rows[0];
  assert.equal(push.status, 'skipped');
  const none = await dueRenewal();
  await run(none.owner, mocks());
  const p2 = (await pool.query(`SELECT * FROM notifications WHERE renewal_id=$1 AND channel='push' AND kind='reminder'`, [none.r.id])).rows[0];
  assert.equal(p2.status, 'skipped');
  assert.match(p2.last_error, /no browser registered/);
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

// ------------------------------------------------------------------ browser alerts (no outside service)
const alertsFor = async (user, after = 0) => (await user.get(`/notifications/alerts?after=${after}`)).data;

test('browser alerts: a released reminder is offered once to the registered browser, then not again', async () => {
  const { owner, r } = await dueRenewal();
  await owner.post('/devices', { platform: 'web', token: TOKEN + 'alert1' });
  const start = (await owner.get('/notifications/alerts')).data;
  assert.deepEqual(start.items, [], 'no cursor yet: nothing replayed, only a starting cursor');
  assert.ok(start.cursor > 0);
  await run(owner, mocks());
  const first = await alertsFor(owner, 0);
  const mineAlert = first.items.find((a) => a.link === `/renewals/${r.id}`);
  assert.ok(mineAlert, 'the reminder is returned');
  assert.match(mineAlert.title, /expires today/);
  const again = await alertsFor(owner, first.cursor);
  assert.equal(again.items.length, 0, 'asking again from the new cursor returns nothing');
  assert.equal((await owner.get('/notifications/alerts?after=abc')).status, 400);
});

test('browser alerts are private to the user they belong to', async () => {
  const a = await dueRenewal();
  const b = await dueRenewal();
  await a.owner.post('/devices', { platform: 'web', token: TOKEN + 'privA' });
  await b.owner.post('/devices', { platform: 'web', token: TOKEN + 'privB' });
  await run(a.owner, mocks());
  const forB = (await alertsFor(b.owner, 0)).items;
  assert.ok(forB.every((x) => x.link === `/renewals/${b.r.id}`), 'only B\'s own reminders');
  assert.equal((await new (a.owner.constructor)().get('/notifications/alerts?after=0')).status, 401);
});

test('a completed or cancelled renewal sends no reminder and leaves nothing to alert about', async () => {
  // completed before the worker ran: pending reminders are cancelled and nothing is delivered
  const done = await dueRenewal({ frequency: 'yearly' });
  await done.owner.post('/devices', { platform: 'web', token: TOKEN + 'done1' });
  assert.equal((await done.owner.post(`${done.base}/renewals/${done.r.id}/complete`, {})).status, 200);
  const cancelledRows = (await pool.query(
    `SELECT count(*)::int n FROM notifications WHERE renewal_id=$1 AND kind='reminder' AND status='pending' AND renewal_period_id = (SELECT id FROM renewal_periods WHERE renewal_id=$1 AND status='completed')`, [done.r.id])).rows[0].n;
  assert.equal(cancelledRows, 0, 'reminders of the finished period are cancelled');
  await run(done.owner, mocks());
  assert.ok(!(await alertsFor(done.owner, 0)).items.some((x) => x.link === `/renewals/${done.r.id}` && /expires today/.test(x.title)), 'no alert for the completed period');

  // reminder already delivered, then the renewal is completed: it is marked read and no longer offered as an alert
  const late = await dueRenewal();
  await late.owner.post('/devices', { platform: 'web', token: TOKEN + 'late1' });
  await run(late.owner, mocks());
  assert.ok((await alertsFor(late.owner, 0)).items.some((x) => x.link === `/renewals/${late.r.id}`), 'delivered before completion');
  await late.owner.post(`${late.base}/renewals/${late.r.id}/complete`, {});
  assert.ok(!(await alertsFor(late.owner, 0)).items.some((x) => x.link === `/renewals/${late.r.id}` && /expires today/.test(x.title)), 'completed: no longer offered');
  const unread = (await pool.query(`SELECT count(*)::int n FROM notifications WHERE renewal_id=$1 AND kind='reminder' AND channel='in_app' AND read_at IS NULL AND renewal_period_id = (SELECT id FROM renewal_periods WHERE renewal_id=$1 AND status='completed')`, [late.r.id])).rows[0].n;
  assert.equal(unread, 0, 'the delivered reminder is marked read');

  // cancelled renewal behaves the same
  const gone = await dueRenewal();
  await gone.owner.post('/devices', { platform: 'web', token: TOKEN + 'gone2' });
  await run(gone.owner, mocks());
  await gone.owner.post(`${gone.base}/renewals/${gone.r.id}/cancel`, {});
  assert.ok(!(await alertsFor(gone.owner, 0)).items.some((x) => x.link === `/renewals/${gone.r.id}`), 'cancelled: no longer offered');
});

test('the time of day reminders go out is set per workspace, in its own timezone, and defaults to 09:00', async () => {
  const owner = await newUser('rtime');
  const wid = await newCompany(owner);
  const base = `/workspaces/${wid}`;
  const rules = (await owner.get(`${base}/reminder-rules`)).data;
  assert.deepEqual([rules.time, rules.timezone], ['09:00', 'UTC']);

  const expiry = addDays(today(), 20);
  const r = (await owner.post(`${base}/renewals`, { name: 'Timed', startDate: addDays(today(), -345), expiryDate: expiry, frequency: 'yearly', expectedCost: '1', currency: 'USD' })).data;
  const at = async () => (await pool.query(`SELECT DISTINCT to_char(scheduled_for AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') AS t FROM notifications WHERE renewal_id = $1 AND kind = 'reminder' AND status = 'pending' ORDER BY 1`, [r.id])).rows.map((x) => x.t);

  assert.deepEqual(await at(), [`${addDays(expiry, -7)} 09:00`, `${addDays(expiry, -1)} 09:00`, `${expiry} 09:00`].sort(), 'the old fixed hour is still the default');

  // choosing a time re-plans every pending reminder at that time
  const saved = await owner.put(`${base}/reminder-rules`, { days: [7, 1, 0], time: '17:45' });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.data.time, '17:45');
  assert.deepEqual(await at(), [`${addDays(expiry, -7)} 17:45`, `${addDays(expiry, -1)} 17:45`, `${expiry} 17:45`].sort());
  assert.equal((await owner.get(`${base}/reminder-rules`)).data.time, '17:45');

  // the time is read in the workspace's timezone, not UTC
  await pool.query(`UPDATE workspaces SET timezone = 'Asia/Kolkata' WHERE id = $1`, [wid]);
  await owner.put(`${base}/reminder-rules`, { days: [7, 1, 0], time: '09:30' });
  const ist = (await pool.query(`SELECT DISTINCT to_char(scheduled_for AT TIME ZONE 'Asia/Kolkata', 'HH24:MI') AS t FROM notifications WHERE renewal_id = $1 AND kind = 'reminder' AND status = 'pending'`, [r.id])).rows.map((x) => x.t);
  assert.deepEqual(ist, ['09:30'], '09:30 means 09:30 in India');

  // a day-of-expiry reminder whose time has already passed today goes out now, not tomorrow
  const due = (await owner.post(`${base}/renewals`, { name: 'Due today', startDate: addDays(today(), -300), expiryDate: todayIn('Asia/Kolkata'), frequency: 'yearly', expectedCost: '1', currency: 'USD' })).data;
  await owner.put(`${base}/reminder-rules`, { days: [0], time: '00:01' });
  const first = (await pool.query(`SELECT scheduled_for <= now() + interval '5 seconds' AS due FROM notifications WHERE renewal_id = $1 AND kind = 'reminder' AND status = 'pending' AND channel = 'in_app'`, [due.id])).rows[0];
  assert.equal(first.due, true);

  // validation and permissions
  for (const bad of ['9:00', '25:00', '12:60', 'noon', '']) assert.equal((await owner.put(`${base}/reminder-rules`, { days: [1], time: bad })).status, 400, JSON.stringify(bad));
  const member = await newUser('rtm');
  await addMember(owner, wid, member, 'member');
  assert.equal((await member.put(`${base}/reminder-rules`, { days: [1], time: '10:00' })).status, 403);
});

test('a test message can be worded like a renewal\'s real reminder, repeatedly, without touching the real reminders', async () => {
  const { owner, wid, base, r } = await dueRenewal({ name: 'Netflix - monthly' });
  // the real reminders for today have been sent once
  await run(owner, mocks());
  const real = async () => (await pool.query(`SELECT count(*)::int n FROM notifications WHERE renewal_id = $1 AND kind = 'reminder' AND status = 'sent'`, [r.id])).rows[0].n;
  const sentBefore = await real();
  assert.ok(sentBefore >= 2, 'email and in-app went out (push needs a registered browser)');

  for (let i = 0; i < 2; i++) assert.equal((await owner.post(`${base}/notifications/test`, { renewalId: r.id })).status, 201);
  const tests = (await pool.query(`SELECT title, body, link, channel, renewal_id FROM notifications WHERE user_id = $1 AND kind = 'test' AND renewal_id = $2 AND channel = 'push'`, [owner.id, r.id])).rows;
  assert.equal(tests.length, 2, 'every press queues a new test');
  assert.match(tests[0].title, /^Test: Netflix - monthly expires today$/);
  assert.match(tests[0].body, /test of the reminder, not a new reminder/);
  assert.equal(tests[0].link, `/renewals/${r.id}`);

  await run(owner, mocks());
  assert.equal((await pool.query(`SELECT count(*)::int n FROM notifications WHERE user_id = $1 AND kind = 'test' AND renewal_id = $2 AND status = 'sent'`, [owner.id, r.id])).rows[0].n >= 4, true, 'the tests were delivered');
  assert.equal(await real(), sentBefore, 'the real reminders are untouched and not sent again');

  // only a renewal of this workspace can be used, and the id must be valid
  const other = await dueRenewal();
  assert.equal((await owner.post(`${base}/notifications/test`, { renewalId: other.r.id })).status, 404);
  assert.equal((await owner.post(`${base}/notifications/test`, { renewalId: 'nope' })).status, 400);
  assert.equal((await owner.post(`${base}/notifications/test`, {})).status, 201, 'the plain test still works');
  void wid;
});
