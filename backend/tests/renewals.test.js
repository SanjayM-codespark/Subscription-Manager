import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { start, stop, newUser, newCompany, addMember, pool } from './helpers.js';
import { addDays, todayIn } from '../src/utils/dates.js';
import { scheduleForPeriod } from '../src/services/reminders.js';

before(start);
after(stop);

const today = () => todayIn('UTC');
const body = (over = {}) => ({
  name: 'Domain example.com', vendor: 'Registrar', startDate: addDays(today(), -335), expiryDate: addDays(today(), 30),
  frequency: 'yearly', expectedCost: '12.50', currency: 'USD', ...over,
});

async function setup() {
  const owner = await newUser('own');
  const wid = await newCompany(owner);
  return { owner, wid, base: `/workspaces/${wid}` };
}

test('renewal CRUD, filters, sorting, pagination', async () => {
  const { owner, base } = await setup();
  const cats = (await owner.get(`${base}/categories`)).data;
  const domains = cats.find((c) => c.name === 'Domains');
  const mk = (over) => owner.post(`${base}/renewals`, body(over));
  const a = await mk({ name: 'Alpha', categoryId: domains.id, expiryDate: addDays(today(), 3), expectedCost: '5' });
  assert.equal(a.status, 201);
  assert.equal(a.data.condition, 'upcoming');
  await mk({ name: 'Bravo', expiryDate: addDays(today(), -2), startDate: addDays(today(), -300) });
  await mk({ name: 'Charlie', expiryDate: today(), expectedCost: '100' });

  const all = await owner.get(`${base}/renewals?sort=name`);
  assert.deepEqual(all.data.map((r) => r.name), ['Alpha', 'Bravo', 'Charlie']);
  assert.equal(all.body.meta.total, 3);
  const byCond = async (c) => (await owner.get(`${base}/renewals?condition=${c}`)).data.map((r) => r.name);
  assert.deepEqual(await byCond('expired'), ['Bravo']);
  assert.deepEqual(await byCond('due_today'), ['Charlie']);
  assert.deepEqual(await byCond('upcoming'), ['Alpha']);
  assert.deepEqual((await owner.get(`${base}/renewals?categoryId=${domains.id}`)).data.map((r) => r.name), ['Alpha']);
  assert.deepEqual((await owner.get(`${base}/renewals?q=brav`)).data.map((r) => r.name), ['Bravo']);
  assert.deepEqual((await owner.get(`${base}/renewals?sort=cost&order=desc&pageSize=1`)).data.map((r) => r.name), ['Charlie']);
  assert.equal((await owner.get(`${base}/renewals?pageSize=2&page=2`)).data.length, 1);
  assert.equal((await owner.get(`${base}/renewals?q=%25`)).data.length, 0, 'wildcards are escaped');

  const patched = await owner.patch(`${base}/renewals/${a.data.id}`, { expiryDate: addDays(today(), 10), notes: 'n' });
  assert.equal(patched.data.expiryDate, addDays(today(), 10));
  const per = await owner.get(`${base}/renewals/${a.data.id}/periods`);
  assert.equal(per.data.length, 1);
  assert.equal(per.data[0].periodEnd, addDays(today(), 10));

  assert.equal((await owner.post(`${base}/renewals`, body({ expiryDate: '2020-01-01' }))).status, 400);
  assert.equal((await owner.post(`${base}/renewals`, body({ frequency: 'custom' }))).status, 400);
  assert.equal((await owner.post(`${base}/renewals`, body({ expectedCost: '1.234' }))).status, 400);
  assert.equal((await owner.post(`${base}/renewals`, body({ startDate: '2025-02-30' }))).status, 400);

  assert.equal((await owner.post(`${base}/renewals/${a.data.id}/archive`)).data.status, 'archived');
  assert.equal((await owner.get(`${base}/renewals`)).data.length, 2, 'archived hidden by default');
  assert.equal((await owner.patch(`${base}/renewals/${a.data.id}`, { notes: 'x' })).status, 409);
});

test('completion preserves history, records payment, opens next period', async () => {
  const { owner, base } = await setup();
  const r = (await owner.post(`${base}/renewals`, body({ startDate: '2025-01-31', expiryDate: '2025-02-27', frequency: 'monthly', expectedCost: '10' }))).data;
  const done = await owner.post(`${base}/renewals/${r.id}/complete`, {
    payment: { method: 'bank_transfer', transactionRef: 'TX1', paymentDate: today() }, nextCost: '11.00',
  });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.data.renewal.expiryDate, '2025-03-27');
  assert.equal(done.data.renewal.expectedCost, '11.00');
  assert.equal(done.data.payment.amount, '10.00');

  const periods = (await owner.get(`${base}/renewals/${r.id}/periods`)).data;
  assert.equal(periods.length, 2);
  const completed = periods.find((p) => p.status === 'completed');
  assert.equal(completed.periodEnd, '2025-02-27');
  assert.equal(completed.paidTotal, '10.00');
  assert.equal(periods.find((p) => p.status === 'current').periodStart, '2025-02-28');

  // payments list + totals per currency
  const pays = await owner.get(`${base}/payments`);
  assert.equal(pays.data.totals[0].total, '10.00');
  // audit written
  const aud = await pool.query(`SELECT 1 FROM audit_logs WHERE entity_id = $1 AND action = 'renewal.completed'`, [r.id]);
  assert.equal(aud.rowCount, 1);
});

test('one-time renewals do not create a new period; cancelled cannot be completed', async () => {
  const { owner, base } = await setup();
  const once = (await owner.post(`${base}/renewals`, body({ frequency: 'one_time' }))).data;
  const d = await owner.post(`${base}/renewals/${once.id}/complete`, {});
  assert.equal(d.status, 200);
  assert.equal(d.data.nextPeriodId, null);
  assert.equal(d.data.renewal.condition, 'renewed');
  assert.equal((await owner.post(`${base}/renewals/${once.id}/complete`, {})).status, 409);

  const c = (await owner.post(`${base}/renewals`, body())).data;
  assert.equal((await owner.post(`${base}/renewals/${c.id}/cancel`)).data.status, 'cancelled');
  assert.equal((await owner.post(`${base}/renewals/${c.id}/complete`, {})).status, 409);
  const periods = (await owner.get(`${base}/renewals/${c.id}/periods`)).data;
  assert.ok(periods.every((p) => p.status === 'cancelled'));
});

test('concurrent completion creates exactly one next period', async () => {
  const { owner, base } = await setup();
  const r = (await owner.post(`${base}/renewals`, body())).data;
  const results = await Promise.all([1, 2, 3].map(() => owner.post(`${base}/renewals/${r.id}/complete`, {})));
  // all three are serial under the row lock, each legitimately completes one period
  assert.ok(results.every((x) => x.status === 200));
  const { rows } = await pool.query(`SELECT status, count(*)::int AS n FROM renewal_periods WHERE renewal_id = $1 GROUP BY status`, [r.id]);
  const m = Object.fromEntries(rows.map((x) => [x.status, x.n]));
  assert.equal(m.current, 1);
  assert.equal(m.completed, 3);
});

test('reminders are scheduled, deduplicated, and cancelled on completion', async () => {
  const { owner, base } = await setup();
  const r = (await owner.post(`${base}/renewals`, body({ expiryDate: addDays(today(), 8) }))).data;
  const count = () => pool.query(`SELECT count(*)::int n FROM notifications WHERE renewal_id=$1 AND status='pending' AND kind='reminder'`, [r.id]).then((x) => x.rows[0].n);
  // offsets 30 (past, skipped), 7, 1, 0 => 3 reminders x 3 channels
  assert.equal(await count(), 9);
  const per = await pool.query(`SELECT id FROM renewal_periods WHERE renewal_id=$1 AND status='current'`, [r.id]);
  await scheduleForPeriod(pool, per.rows[0].id);
  await scheduleForPeriod(pool, per.rows[0].id);
  assert.equal(await count(), 9, 'rescheduling is idempotent');
  await owner.patch(`${base}/renewals/${r.id}`, { expiryDate: addDays(today(), 40) });
  assert.equal(await count(), 12, 'edit replans: 30,7,1,0 x 3 channels');
  await owner.post(`${base}/renewals/${r.id}/cancel`);
  assert.equal(await count(), 0);
});

test('payments: validation, correction workflow, receipts', async () => {
  const { owner, base } = await setup();
  const r = (await owner.post(`${base}/renewals`, body())).data;
  const pay = await owner.post(`${base}/renewals/${r.id}/payments`, { amount: 12.5, paymentDate: today(), method: 'upi', transactionRef: 'U1' });
  assert.equal(pay.status, 201);
  assert.equal(pay.data.amount, '12.50');
  assert.equal((await owner.post(`${base}/renewals/${r.id}/payments`, { amount: -1, paymentDate: today(), method: 'cash' })).status, 400);
  assert.equal((await owner.post(`${base}/renewals/${r.id}/payments`, { amount: 1, paymentDate: today(), method: 'bitcoin' })).status, 400);

  const fix = await owner.post(`${base}/payments/${pay.data.id}/correct`, { amount: '15', reason: 'typo' });
  assert.equal(fix.status, 201);
  assert.equal((await owner.post(`${base}/payments/${pay.data.id}/correct`, { amount: '16', reason: 'again' })).status, 409, 'already voided');
  const list = await owner.get(`${base}/payments`);
  assert.equal(list.data.items.length, 1);
  assert.equal(list.data.totals[0].total, '15.00', 'voided excluded from totals');

  // receipts: content is sniffed (not trusted from the header), stored privately, members-only download
  const rp = `${base}/payments/${fix.data.id}/receipt`;
  const pdf = Buffer.from('%PDF-1.4\n%fake receipt\n');
  assert.equal((await owner.raw('PUT', rp, Buffer.from('<script>alert(1)</script>'), 'application/pdf')).status, 400);
  assert.equal((await owner.raw('PUT', rp, pdf, 'application/pdf')).status, 200);
  const dl = await owner.raw('GET', rp);
  assert.equal(dl.status, 200);
  assert.equal(dl.type, 'application/pdf');
  assert.deepEqual(dl.bytes, pdf);
  const stranger = await newUser('stranger');
  assert.equal((await stranger.raw('GET', rp)).status, 404);
  assert.equal((await stranger.raw('PUT', rp, pdf, 'application/pdf')).status, 404);
});

test('SECURITY: Company A user cannot touch Company B renewals, periods, payments, categories', async () => {
  const a = await setup();
  const b = await setup();
  const rb = (await b.owner.post(`${b.base}/renewals`, body())).data;
  const pb = (await b.owner.post(`${b.base}/renewals/${rb.id}/payments`, { amount: 1, paymentDate: today(), method: 'cash' })).data;
  const periodB = (await b.owner.get(`${b.base}/renewals/${rb.id}/periods`)).data[0];
  const catB = (await b.owner.post(`${b.base}/categories`, { name: 'B-only' })).data;
  const ra = (await a.owner.post(`${a.base}/renewals`, body())).data;

  // via B's workspace id: not a member => 404 across the board
  const tries = [
    ['get', `${b.base}/renewals`], ['get', `${b.base}/renewals/${rb.id}`], ['patch', `${b.base}/renewals/${rb.id}`, { notes: 'x' }],
    ['post', `${b.base}/renewals/${rb.id}/cancel`], ['post', `${b.base}/renewals/${rb.id}/complete`, {}],
    ['get', `${b.base}/renewals/${rb.id}/periods`], ['get', `${b.base}/payments`], ['get', `${b.base}/payments/${pb.id}`],
    ['post', `${b.base}/payments/${pb.id}/correct`, { amount: '9', reason: 'x' }], ['get', `${b.base}/categories`],
    ['post', `${b.base}/renewals`, body()],
  ];
  for (const [m, p, d] of tries) assert.equal((await a.owner[m](p, d)).status, 404, `${m} ${p}`);

  // via A's own workspace id but B's record ids: still hidden
  assert.equal((await a.owner.get(`${a.base}/renewals/${rb.id}`)).status, 404);
  assert.equal((await a.owner.patch(`${a.base}/renewals/${rb.id}`, { notes: 'x' })).status, 404);
  assert.equal((await a.owner.post(`${a.base}/renewals/${rb.id}/complete`, {})).status, 404);
  assert.equal((await a.owner.get(`${a.base}/payments/${pb.id}`)).status, 404);
  assert.equal((await a.owner.post(`${a.base}/payments/${pb.id}/correct`, { amount: '9', reason: 'x' })).status, 404);
  assert.equal((await a.owner.patch(`${a.base}/categories/${catB.id}`, { name: 'hijack' })).status, 404);

  // payment cannot be attached to B's period through A's renewal
  const bad = await a.owner.post(`${a.base}/renewals/${ra.id}/payments`, { periodId: periodB.id, amount: 1, paymentDate: today(), method: 'cash' });
  assert.equal(bad.status, 400);
  // category from another workspace cannot be used
  assert.equal((await a.owner.post(`${a.base}/renewals`, body({ categoryId: catB.id }))).status, 400);
  assert.equal((await a.owner.patch(`${a.base}/renewals/${ra.id}`, { categoryId: catB.id })).status, 400);
  // assignee must be a member of the same workspace
  assert.equal((await a.owner.patch(`${a.base}/renewals/${ra.id}`, { assignedUserId: b.owner.id })).status, 400);

  // database-level defence: composite FK / trigger reject cross-tenant rows even if the app were bypassed
  await assert.rejects(pool.query(
    `INSERT INTO payments(workspace_id, renewal_id, renewal_period_id, amount, currency, payment_date, method, recorded_by)
     SELECT $1, $2, $3, 1, 'USD', current_date, 'cash', $4`, [a.wid ?? ra.workspaceId, ra.id, periodB.id, a.owner.id]));
  await assert.rejects(pool.query('UPDATE renewals SET category_id = $1 WHERE id = $2', [catB.id, ra.id]));

  // B data untouched
  assert.equal((await b.owner.get(`${b.base}/renewals/${rb.id}`)).data.notes, null);
});

test('roles: member read-only, assignee member may complete/pay only own', async () => {
  const { owner, wid, base } = await setup();
  const mem = await newUser('mem');
  const mgr = await newUser('mgr');
  await addMember(owner, wid, mem, 'member');
  await addMember(owner, wid, mgr, 'manager');
  const mine = (await owner.post(`${base}/renewals`, body({ name: 'mine', assignedUserId: mem.id }))).data;
  const other = (await owner.post(`${base}/renewals`, body({ name: 'other' }))).data;

  assert.equal((await mem.get(`${base}/renewals`)).data.length, 2);
  assert.equal((await mem.post(`${base}/renewals`, body())).status, 403);
  assert.equal((await mem.patch(`${base}/renewals/${mine.id}`, { notes: 'x' })).status, 403);
  assert.equal((await mem.post(`${base}/renewals/${mine.id}/cancel`)).status, 403);
  assert.equal((await mem.post(`${base}/categories`, { name: 'nope' })).status, 403);
  assert.equal((await mem.post(`${base}/renewals/${other.id}/complete`, {})).status, 403);
  assert.equal((await mem.post(`${base}/renewals/${other.id}/payments`, { amount: 1, paymentDate: today(), method: 'cash' })).status, 403);
  assert.equal((await mem.post(`${base}/renewals/${mine.id}/payments`, { amount: 1, paymentDate: today(), method: 'cash' })).status, 201);
  assert.equal((await mem.post(`${base}/renewals/${mine.id}/complete`, {})).status, 200);

  assert.equal((await mgr.post(`${base}/renewals`, body({ name: 'by manager' }))).status, 201);
  assert.equal((await mgr.post(`${base}/categories`, { name: 'Team cat' })).status, 201);
  assert.equal((await mgr.post(`${base}/invitations`.replace('/invitations', '/invitations'), { email: 'a@b.co', role: 'member' })).status, 403);
});

test('suspended workspace is blocked', async () => {
  const { owner, wid, base } = await setup();
  await pool.query(`UPDATE workspaces SET status='suspended' WHERE id=$1`, [wid]);
  assert.equal((await owner.get(`${base}/renewals`)).status, 403);
  assert.equal((await owner.post(`${base}/renewals`, body())).status, 403);
});
