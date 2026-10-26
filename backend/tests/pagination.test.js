import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { start, stop, newUser, newCompany, addMember, newOperator } from './helpers.js';
import { addDays, todayIn } from '../src/utils/dates.js';
import { likePattern, pageMeta } from '../src/utils/pagination.js';

before(start);
after(stop);

const today = () => todayIn('UTC');
const renewal = (i) => ({
  name: `Item ${String(i).padStart(2, '0')}`, startDate: addDays(today(), -300), expiryDate: addDays(today(), 10 + i),
  frequency: 'yearly', expectedCost: String(i + 1), currency: 'USD',
});

test('pageMeta computes totals, pages and next/previous flags', () => {
  assert.deepEqual(pageMeta(1, 10, 248), { page: 1, pageSize: 10, total: 248, totalPages: 25, hasNextPage: true, hasPreviousPage: false });
  assert.deepEqual(pageMeta(25, 10, 248), { page: 25, pageSize: 10, total: 248, totalPages: 25, hasNextPage: false, hasPreviousPage: true });
  assert.deepEqual(pageMeta(1, 10, 0), { page: 1, pageSize: 10, total: 0, totalPages: 0, hasNextPage: false, hasPreviousPage: false });
  assert.equal(likePattern('50%_off'), '%50\\%\\_off%');
});

test('renewals: default page size is 10, every page is correct and IDs never repeat', async () => {
  const owner = await newUser('pg');
  const wid = await newCompany(owner);
  const base = `/workspaces/${wid}`;
  for (let i = 0; i < 25; i++) assert.equal((await owner.post(`${base}/renewals`, renewal(i))).status, 201);

  const p1 = await owner.get(`${base}/renewals?sort=name`);
  assert.equal(p1.data.length, 10);
  assert.deepEqual(p1.body.meta, { page: 1, pageSize: 10, total: 25, totalPages: 3, hasNextPage: true, hasPreviousPage: false });
  const p2 = await owner.get(`${base}/renewals?sort=name&page=2`);
  const p3 = await owner.get(`${base}/renewals?sort=name&page=3`);
  assert.equal(p2.data.length, 10);
  assert.equal(p3.data.length, 5);
  assert.equal(p3.body.meta.hasNextPage, false);
  assert.equal(p3.body.meta.hasPreviousPage, true);
  const ids = [...p1.data, ...p2.data, ...p3.data].map((r) => r.id);
  assert.equal(new Set(ids).size, 25, 'no record appears on two pages');
  assert.ok(ids.every((id) => /^[0-9a-f-]{36}$/.test(id)), 'real UUID primary keys are returned');

  // sorting changes the order, not the identity of a record
  const desc = await owner.get(`${base}/renewals?sort=name&order=desc&pageSize=100`);
  assert.equal(desc.data.length, 25);
  assert.deepEqual(new Set(desc.data.map((r) => r.id)), new Set(ids));

  for (const size of [25, 50, 100]) {
    const r = await owner.get(`${base}/renewals?pageSize=${size}`);
    assert.equal(r.body.meta.pageSize, size);
    assert.equal(r.data.length, Math.min(size, 25));
  }

  // search narrows the total, not just the page
  const q = await owner.get(`${base}/renewals?q=Item 2`);
  assert.equal(q.body.meta.total, 5);
  assert.equal(q.data.length, 5);

  // a page past the end keeps the true total so the client can move to the last valid page
  const past = await owner.get(`${base}/renewals?page=9`);
  assert.equal(past.data.length, 0);
  assert.equal(past.body.meta.total, 25);
  assert.equal(past.body.meta.totalPages, 3);

  // empty result
  const none = await owner.get(`${base}/renewals?q=zzzznothing`);
  assert.deepEqual(none.body.meta, { page: 1, pageSize: 10, total: 0, totalPages: 0, hasNextPage: false, hasPreviousPage: false });
});

test('invalid paging parameters are rejected, not passed to SQL', async () => {
  const owner = await newUser('pv');
  const wid = await newCompany(owner);
  const base = `/workspaces/${wid}`;
  for (const qs of ['pageSize=101', 'pageSize=0', 'page=0', 'page=abc', 'sort=name;drop table renewals', 'order=sideways']) {
    assert.equal((await owner.get(`${base}/renewals?${qs}`)).status, 400, qs);
  }
  assert.equal((await owner.get(`${base}/payments?sort=1;select`)).status, 400);
  const op = await newOperator();
  assert.equal((await op.get('/platform-admin/users?sort=password_hash')).status, 400);
  assert.equal((await op.get('/platform-admin/workspaces?sort=1;--')).status, 400);
});

test('totals only count the caller workspace', async () => {
  const a = await newUser('iso-a');
  const b = await newUser('iso-b');
  const wa = await newCompany(a);
  const wb = await newCompany(b);
  for (let i = 0; i < 3; i++) await a.post(`/workspaces/${wa}/renewals`, renewal(i));
  for (let i = 0; i < 12; i++) await b.post(`/workspaces/${wb}/renewals`, renewal(i));
  assert.equal((await a.get(`/workspaces/${wa}/renewals`)).body.meta.total, 3);
  assert.equal((await b.get(`/workspaces/${wb}/renewals`)).body.meta.total, 12);
  assert.equal((await a.get(`/workspaces/${wb}/renewals`)).status, 404);
  assert.equal((await a.get(`/workspaces/${wb}/members?page=1`)).status, 404);
});

test('payments, members, invitations, categories, audit logs and devices are paged with real totals', async () => {
  const owner = await newUser('mix');
  const wid = await newCompany(owner);
  const base = `/workspaces/${wid}`;
  const r = (await owner.post(`${base}/renewals`, renewal(1))).data;
  for (let i = 0; i < 12; i++) {
    const p = await owner.post(`${base}/renewals/${r.id}/payments`, { amount: String(10 + i), currency: 'USD', paymentDate: today(), method: 'card', transactionRef: `REF-${i}` });
    assert.equal(p.status, 201);
  }
  const pay = await owner.get(`${base}/payments`);
  assert.equal(pay.data.items.length, 10);
  assert.equal(pay.body.meta.total, 12);
  assert.equal((await owner.get(`${base}/payments?page=2`)).data.items.length, 2);
  const qq = await owner.get(`${base}/payments?q=REF-3`); assert.equal(qq.status, 200, JSON.stringify(qq.body)); assert.equal(qq.body.meta.total, 1);
  const byAmount = await owner.get(`${base}/payments?sort=amount&order=desc&pageSize=1`);
  assert.equal(byAmount.data.items[0].amount, '21.00');
  assert.equal(pay.data.totals[0].count, 12, 'totals still cover every matching payment');

  for (let i = 0; i < 3; i++) await addMember(owner, wid, await newUser(`m${i}`));
  const everyone = await owner.get(`${base}/members`);
  assert.equal(everyone.data.length, 4, 'without ?page the whole list is returned (used by dropdowns)');
  const paged = await owner.get(`${base}/members?page=1&pageSize=2`);
  assert.equal(paged.data.length, 2);
  assert.equal(paged.body.meta.total, 4);
  assert.equal((await owner.get(`${base}/members?page=1&q=${encodeURIComponent('Test m1')}`)).body.meta.total, 1);

  for (let i = 0; i < 3; i++) await owner.post(`${base}/invitations`, { email: `inv${i}-${Date.now()}@test.local`, role: 'member' });
  const inv = await owner.get(`${base}/invitations?page=1&pageSize=2`);
  assert.equal(inv.body.meta.total, 3);
  assert.equal(inv.data.length, 2);

  const cats = await owner.get(`${base}/categories?page=1&pageSize=3`);
  assert.equal(cats.data.length, 3);
  assert.ok(cats.body.meta.total > 3);
  assert.ok((await owner.get(`${base}/categories`)).data.length === cats.body.meta.total);

  const audit = await owner.get(`${base}/audit-logs?pageSize=5`);
  assert.equal(audit.data.length, 5);
  assert.ok(audit.body.meta.total > 5);
  assert.equal((await owner.get(`${base}/audit-logs?pageSize=5&page=${audit.body.meta.totalPages + 3}`)).body.meta.total, audit.body.meta.total);

  assert.equal((await owner.get('/devices')).data.length, 0);
  assert.deepEqual((await owner.get('/devices?page=1')).body.meta, { page: 1, pageSize: 10, total: 0, totalPages: 0, hasNextPage: false, hasPreviousPage: false });
});

test('operator lists are paged and sortable on allowlisted columns only', async () => {
  const op = await newOperator();
  for (const path of ['users', 'workspaces', 'notifications', 'audit']) {
    const r = await op.get(`/platform-admin/${path}?pageSize=2`);
    assert.equal(r.status, 200, path);
    assert.ok(r.body.meta.total >= r.data.length);
    assert.equal(r.body.meta.pageSize, 2);
    const last = await op.get(`/platform-admin/${path}?pageSize=2&page=${r.body.meta.totalPages + 5}`);
    assert.equal(last.data.length, 0);
    assert.equal(last.body.meta.total, r.body.meta.total, `${path}: total stays correct past the last page`);
  }
  const byEmail = await op.get('/platform-admin/users?sort=email&order=asc&pageSize=5');
  const emails = byEmail.data.map((u) => u.email.toLowerCase());
  assert.deepEqual(emails, [...emails].sort());
  const bySize = await op.get('/platform-admin/workspaces?sort=members&order=desc&pageSize=3');
  assert.equal(bySize.status, 200);
});

test('record numbers run 1, 2, 3 within each workspace and never repeat or shift', async () => {
  const a = await newUser('num-a');
  const b = await newUser('num-b');
  const wa = await newCompany(a);
  const wb = await newCompany(b);
  const made = [];
  for (let i = 0; i < 12; i++) made.push((await a.post(`/workspaces/${wa}/renewals`, renewal(i))).data);
  assert.deepEqual(made.map((r) => r.number), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  // a different company starts again at 1
  assert.equal((await b.post(`/workspaces/${wb}/renewals`, renewal(0))).data.number, 1);

  // the number belongs to the record: it survives sorting and paging
  const p2 = await a.get(`/workspaces/${wa}/renewals?sort=name&order=desc&page=2`);
  assert.deepEqual(p2.data.map((r) => r.number), [2, 1]);

  // payments number per workspace; periods per renewal
  const pay = await a.post(`/workspaces/${wa}/renewals/${made[0].id}/payments`, { amount: '5', currency: 'USD', paymentDate: today(), method: 'card' });
  assert.equal(pay.data.number, 1);
  assert.equal((await a.post(`/workspaces/${wa}/renewals/${made[1].id}/payments`, { amount: '6', currency: 'USD', paymentDate: today(), method: 'card' })).data.number, 2);
  const periods = (await a.get(`/workspaces/${wa}/renewals/${made[0].id}/periods`)).data;
  assert.deepEqual(periods.map((p) => p.number), [1]);

  // members and invitations are numbered per workspace
  assert.equal((await a.get(`/workspaces/${wa}/members`)).data[0].number, 1);
  const inv = await a.post(`/workspaces/${wa}/invitations`, { email: `n-${Date.now()}@test.local`, role: 'member' });
  assert.equal(inv.status, 201);
  assert.deepEqual((await a.get(`/workspaces/${wa}/invitations`)).data.map((i) => i.number), [1]);

  // a failed insert does not burn a number
  assert.equal((await a.post(`/workspaces/${wa}/renewals`, { ...renewal(1), name: '' })).status, 400);
  assert.equal((await a.post(`/workspaces/${wa}/renewals`, renewal(13))).data.number, 13);
});

test('operator users and companies: phone shown, Active / Suspended sections with counts', async () => {
  const op = await newOperator();
  const u = await newUser('tabs');
  const wid = await newCompany(u, 'TabsCo');

  const all = await op.get(`/platform-admin/users?q=${encodeURIComponent(u.email)}`);
  assert.equal(all.data[0].phone, '+91 98765 43210');
  assert.equal(all.body.meta.counts.active, 1);
  assert.equal(all.body.meta.counts.suspended ?? 0, 0);

  assert.equal((await op.patch(`/platform-admin/users/${u.id}/status`, { status: 'suspended' })).status, 200);
  const q = `q=${encodeURIComponent(u.email)}`;
  assert.equal((await op.get(`/platform-admin/users?${q}&status=active`)).data.length, 0);
  const susp = await op.get(`/platform-admin/users?${q}&status=suspended`);
  assert.equal(susp.data.length, 1);
  assert.equal(susp.body.meta.total, 1);
  assert.deepEqual([susp.body.meta.counts.active ?? 0, susp.body.meta.counts.suspended, susp.body.meta.counts.all], [0, 1, 1], 'counts ignore the selected tab');
  assert.equal((await op.get('/platform-admin/users?status=bogus')).status, 400);

  assert.equal((await op.patch(`/platform-admin/workspaces/${wid}/status`, { status: 'suspended' })).status, 200);
  const name = (await op.get('/platform-admin/workspaces?status=suspended&pageSize=100')).data.find((w) => w.id === wid);
  assert.ok(name, 'suspended company appears under Suspended');
  const act = await op.get(`/platform-admin/workspaces?status=active&q=${encodeURIComponent(name.name)}`);
  assert.equal(act.data.length, 0);
  assert.equal(act.body.meta.counts.suspended, 1);
});
