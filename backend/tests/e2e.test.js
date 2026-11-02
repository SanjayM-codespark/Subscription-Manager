import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { start, stop, Client, outbox, pool, uniq, PASSWORD } from './helpers.js';
import { addDays, todayIn } from '../src/utils/dates.js';
import { dispatchDue } from '../src/services/dispatcher.js';

import { registerPaid } from './billing-helpers.js';
before(start);
after(stop);

// Register -> create workspace -> add renewal -> schedule reminder -> send test notification
//          -> record payment -> complete renewal -> view history
test('end-to-end MVP flow', async () => {
  const today = todayIn('UTC');
  const sent = { mail: [] };
  const providers = {
    sendMail: async (m) => { sent.mail.push(m); return { provider: 'mock' }; },
  };

  // 1. register + verify + login
  const u = new Client();
  const email = `e2e-${uniq()}@test.local`;
  assert.equal((await registerPaid(u, { email, password: PASSWORD, fullName: 'E2E User', phone: '+91 98765 43210', timezone: 'UTC', planCode: 'business' })).status, 201);
  const verify = outbox.findLast((m) => m.to === email);
  assert.match(verify.html, /<a href=/, 'HTML template');
  assert.ok(verify.text.includes('/verify-email?token='), 'plain-text fallback');
  await u.post('/auth/verify-email', { token: /token=([\w-]+)/.exec(verify.text)[1] });
  const login = await u.post('/auth/login', { email, password: PASSWORD });
  u.csrf = login.data.csrfToken;
  assert.equal((await u.get('/auth/me')).data.user.emailVerified, true);

  // 2. company workspace
  const ws = (await u.post('/workspaces', { name: 'E2E Co', timezone: 'UTC', currency: 'USD' })).data;
  const base = `/workspaces/${ws.id}`;

  // 3. add renewal expiring in 8 days (30-day reminder is already past; 7/1/0 remain)
  const r = (await u.post(`${base}/renewals`, {
    name: 'Hosting plan', vendor: 'HostCo', startDate: addDays(today, -357), expiryDate: addDays(today, 8),
    frequency: 'yearly', expectedCost: '240', currency: 'USD',
  })).data;

  // 4. reminders are scheduled
  const pending = await pool.query(`SELECT channel, scheduled_for FROM notifications WHERE renewal_id=$1 AND status='pending'`, [r.id]);
  assert.equal(pending.rowCount, 9);

  // 5. test notification travels through the worker path on every channel
  await u.post('/devices', { platform: 'android', token: 'e2e-device-token-'.padEnd(40, 'x') });
  assert.equal((await u.post(`${base}/notifications/test`)).status, 201);
  const out = await dispatchDue(providers, 500);
  assert.ok(out.sent >= 3, JSON.stringify(out));
  assert.ok(sent.mail.some((m) => m.to === email && m.subject === 'Test notification'));
  const alerts = await u.get('/notifications/alerts?after=0');
  assert.ok(alerts.data.items.some((a) => a.title === 'Test notification'), 'the browser alert is ready to be picked up');
  const inbox = await u.get('/notifications');
  assert.ok(inbox.data.items.some((n) => n.kind === 'test'));

  // 6. record a payment, then 7. complete the renewal
  assert.equal((await u.post(`${base}/renewals/${r.id}/payments`, { amount: '240', paymentDate: today, method: 'card', transactionRef: 'INV-1' })).status, 201);
  const done = await u.post(`${base}/renewals/${r.id}/complete`, { nextCost: '260' });
  assert.equal(done.status, 200);
  assert.ok(done.data.renewal.expiryDate > addDays(today, 8));
  assert.equal(done.data.renewal.expectedCost, '260.00');

  // old reminders cancelled, new ones scheduled for the new period
  const old = await pool.query(`SELECT count(*)::int n FROM notifications WHERE renewal_period_id=$1 AND status='pending' AND kind='reminder'`, [done.data.completedPeriodId]);
  assert.equal(old.rows[0].n, 0);
  const fresh = await pool.query(`SELECT count(*)::int n FROM notifications WHERE renewal_period_id=$1 AND status='pending' AND kind='reminder'`, [done.data.nextPeriodId]);
  assert.ok(fresh.rows[0].n > 0);

  // 8. history preserved, payments listed, dashboard consistent
  const periods = (await u.get(`${base}/renewals/${r.id}/periods`)).data;
  assert.deepEqual(periods.map((p) => p.status).sort(), ['completed', 'current']);
  assert.equal(periods.find((p) => p.status === 'completed').paidTotal, '240.00');
  const pays = (await u.get(`${base}/renewals/${r.id}/payments`)).data;
  assert.equal(pays.items.length, 1);
  const dash = (await u.get(`${base}/dashboard`)).data;
  assert.equal(dash.summary.completedThisMonth, 1);
  assert.equal(dash.summary.paymentsThisMonth[0].amount, '240.00');
  const history = (await u.get(`${base}/reports/history`)).data;
  assert.equal(history.rows.length, 2);
  const csv = await u.raw('GET', `${base}/reports/history?format=csv`);
  assert.equal(csv.status, 200);
  const audit = (await u.get(`${base}/audit-logs`)).data.map((a) => a.action);
  for (const a of ['workspace.created', 'renewal.created', 'payment.recorded', 'renewal.completed']) assert.ok(audit.includes(a), a);
});
