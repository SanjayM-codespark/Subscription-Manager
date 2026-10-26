import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { start, stop, newUser, newCompany, addMember, newOperator, OperatorClient, OPERATOR_TEMP_PASSWORD, OPERATOR_PASSWORD, pool, Client, PASSWORD } from './helpers.js';
import { addDays, todayIn } from '../src/utils/dates.js';
import { csvCell } from '../src/modules/reports/service.js';

before(start);
after(stop);

const today = () => todayIn('UTC');
const mk = (c, base, over) => c.post(`${base}/renewals`, {
  name: 'R', startDate: addDays(today(), -100), expiryDate: addDays(today(), 10), frequency: 'yearly', expectedCost: '10', currency: 'USD', ...over,
});

test('dashboard totals match underlying data and never mix currencies', async () => {
  const owner = await newUser('dash');
  const wid = await newCompany(owner);
  const base = `/workspaces/${wid}`;
  await mk(owner, base, { name: 'in3', expiryDate: addDays(today(), 3), expectedCost: '100' });
  await mk(owner, base, { name: 'in20', expiryDate: addDays(today(), 20), expectedCost: '50.50' });
  await mk(owner, base, { name: 'in20eur', expiryDate: addDays(today(), 20), expectedCost: '40', currency: 'EUR' });
  await mk(owner, base, { name: 'in90', expiryDate: addDays(today(), 90) });
  await mk(owner, base, { name: 'old', expiryDate: addDays(today(), -5), startDate: addDays(today(), -300) });
  const cancelled = (await mk(owner, base, { name: 'x' })).data;
  await owner.post(`${base}/renewals/${cancelled.id}/cancel`);
  const done = (await mk(owner, base, { name: 'paid', expiryDate: addDays(today(), 400) })).data;
  await owner.post(`${base}/renewals/${done.id}/payments`, { amount: '25', paymentDate: today(), method: 'cash' });
  await owner.post(`${base}/renewals/${done.id}/payments`, { amount: '5', paymentDate: today(), method: 'cash', currency: 'EUR' });
  const c = (await mk(owner, base, { name: 'to-complete', expiryDate: addDays(today(), 400) })).data;
  await owner.post(`${base}/renewals/${c.id}/complete`, {});

  const d = (await owner.get(`${base}/dashboard`)).data;
  assert.equal(d.summary.activeRenewals, 7); // 8 created, 1 cancelled
  assert.equal(d.summary.expiring7, 1);
  assert.equal(d.summary.expiring30, 3);
  assert.equal(d.summary.expired, 1);
  assert.equal(d.summary.completedThisMonth, 1);
  const cost = Object.fromEntries(d.summary.upcomingCost.map((x) => [x.currency, x.amount]));
  assert.deepEqual(cost, { USD: '150.50', EUR: '40.00' });
  const paid = Object.fromEntries(d.summary.paymentsThisMonth.map((x) => [x.currency, x.amount]));
  assert.deepEqual(paid, { USD: '25.00', EUR: '5.00' });
  assert.equal(d.lists.nextUpcoming[0].name, 'in3');
  assert.equal(d.lists.recentlyExpired[0].name, 'old');
  assert.equal(d.lists.recentlyCompleted.length, 1);
  assert.equal(d.lists.recentPayments.length, 2);
  assert.ok(d.charts.byCategory.length >= 1);
  assert.equal(d.charts.upcomingByMonth.reduce((s, m) => s + m.count, 0), 4); // in3, in20, in20eur, in90 (400-day items fall outside 12 months)
  // another user's dashboard for this workspace is closed
  const other = await newUser('o');
  assert.equal((await other.get(`${base}/dashboard`)).status, 404);
});

test('reports: filters, CSV export, formula injection neutralised, access scoped', async () => {
  const owner = await newUser('rep');
  const wid = await newCompany(owner);
  const base = `/workspaces/${wid}`;
  const mem = await newUser('repm');
  await addMember(owner, wid, mem, 'member');
  await mk(owner, base, { name: '=HYPERLINK("http://evil","x")', vendor: '+cmd|calc', expiryDate: addDays(today(), 5), assignedUserId: mem.id });
  await mk(owner, base, { name: 'plain, with comma', expiryDate: addDays(today(), 50) });
  await mk(owner, base, { name: 'eur one', expiryDate: addDays(today(), 7), currency: 'EUR' });

  const all = (await owner.get(`${base}/reports/upcoming`)).data;
  assert.equal(all.rows.length, 3);
  const ranged = (await owner.get(`${base}/reports/upcoming?from=${today()}&to=${addDays(today(), 10)}&currency=USD`)).data;
  assert.equal(ranged.rows.length, 1);
  assert.equal((await owner.get(`${base}/reports/upcoming?assignedUserId=${mem.id}`)).data.rows.length, 1);

  const csv = await owner.raw('GET', `${base}/reports/upcoming?format=csv`);
  assert.equal(csv.status, 200);
  assert.match(csv.type, /text\/csv/);
  const text = csv.bytes.toString('utf8');
  assert.ok(text.includes(`"'=HYPERLINK(""http://evil"",""x"")"`), text);
  assert.ok(text.includes("'+cmd|calc"));
  assert.ok(text.includes('"plain, with comma"'));
  assert.ok(!/(^|,)=HYPERLINK/m.test(text));
  assert.equal(csvCell('@SUM(A1)'), "'@SUM(A1)");
  assert.equal(csvCell('-5'), '-5');
  assert.equal(csvCell('\t=1'), "'\t=1");

  // other types return rows/columns consistently
  for (const t of ['expired', 'history', 'payments-monthly', 'cost-by-category', 'completions', 'employee-assignments']) {
    const r = await owner.get(`${base}/reports/${t}`);
    assert.equal(r.status, 200, t);
    assert.ok(r.data.columns.length > 0);
  }
  assert.equal((await owner.get(`${base}/reports/employee-assignments`)).data.rows.length, 2);
  assert.equal((await owner.get(`/workspaces/${owner.personalId}/reports/employee-assignments`)).status, 400);
  assert.equal((await owner.get(`${base}/reports/nonsense`)).status, 400);

  // outsider cannot export; audit logs are admin-only
  const out = await newUser('out');
  assert.equal((await out.get(`${base}/reports/upcoming?format=csv`)).status, 404);
  assert.equal((await mem.get(`${base}/audit-logs`)).status, 403);
  const logs = await owner.get(`${base}/audit-logs`);
  assert.equal(logs.status, 200);
  assert.ok(logs.data.some((l) => l.action === 'renewal.created'));
  assert.ok(logs.data.some((l) => l.action === 'report.exported'));
});

test('platform admin: stats, suspension, no access to tenant data', async () => {
  const admin = await newOperator();
  const owner = await newUser('tenant');
  const wid = await newCompany(owner);
  const base = `/workspaces/${wid}`;
  const r = (await mk(owner, base, { name: 'SECRET-CONTRACT' })).data;

  // regular users are refused
  assert.equal((await owner.get('/platform-admin/stats')).status, 401); // a customer session is not an operator session
  assert.equal((await new Client().get('/platform-admin/stats')).status, 401);

  const stats = await admin.get('/platform-admin/stats');
  assert.equal(stats.status, 200);
  assert.ok(stats.data.workspaces.companies >= 1);
  assert.equal(stats.data.health.database, 'ok');

  // tenant data stays closed to the operator, even with the exact IDs: an operator session is not a customer session
  assert.equal((await admin.get(`${base}/renewals`)).status, 401);
  assert.equal((await admin.get(`${base}/renewals/${r.id}`)).status, 401);
  assert.equal((await admin.get(`${base}/dashboard`)).status, 401);
  for (const path of ['/stats', '/users', '/workspaces', '/notifications', '/audit', '/config']) {
    assert.ok(!JSON.stringify((await admin.get(`/platform-admin${path}`)).body).includes('SECRET-CONTRACT'), path);
  }

  const list = await admin.get(`/platform-admin/workspaces?q=${encodeURIComponent('Acme')}`);
  const mine = list.data.find((w) => w.id === wid);
  assert.equal(mine.renewals, 1);
  assert.equal((await admin.get(`/platform-admin/users?q=${owner.email}`)).data[0].email, owner.email);

  // suspension blocks the tenant immediately, reactivation restores, both audited
  assert.equal((await admin.patch(`/platform-admin/workspaces/${wid}/status`, { status: 'suspended', reason: 'abuse' })).status, 200);
  assert.equal((await owner.get(`${base}/renewals`)).status, 403);
  assert.equal((await admin.patch(`/platform-admin/workspaces/${wid}/status`, { status: 'active' })).status, 200);
  assert.equal((await owner.get(`${base}/renewals`)).status, 200);
  const audit = await admin.get('/platform-admin/audit?action=workspace.');
  assert.ok(audit.data.some((a) => a.action === 'workspace.suspended' && a.workspaceId === wid));

  // user suspension revokes sessions
  assert.equal((await admin.patch(`/platform-admin/users/${owner.id}/status`, { status: 'suspended' })).status, 200);
  assert.equal((await owner.get('/auth/me')).status, 401);
  assert.equal((await new Client().post('/auth/login', { email: owner.email, password: PASSWORD })).status, 401);

  // system config
  const cfg = await admin.post('/platform-admin/config/categories', { name: `Sys-${Date.now()}` });
  assert.equal(cfg.status, 201);
  assert.equal((await admin.get('/platform-admin/notifications')).status, 200);
});
