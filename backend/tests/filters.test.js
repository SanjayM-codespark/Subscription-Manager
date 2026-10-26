// Every filter in the app, checked against known data: what must be included AND what must be excluded.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { start, stop, newUser, newCompany, addMember, newOperator } from './helpers.js';
import { addDays, todayIn } from '../src/utils/dates.js';

before(start);
after(stop);

const T = () => todayIn('UTC');
const names = (r) => r.data.map((x) => x.name).sort();

/** One company with a known mix of categories, assignees, currencies, statuses, dates and payments. */
async function world() {
  const owner = await newUser('flt-o');
  const member = await newUser('flt-m');
  const wid = await newCompany(owner, 'FilterCo');
  await addMember(owner, wid, member, 'member');
  const base = `/workspaces/${wid}`;
  const cats = (await owner.get(`${base}/categories`)).data;
  const cat = (n) => cats.find((c) => c.name === n).id;
  const mk = async (over) => (await owner.post(`${base}/renewals`, {
    vendor: 'V', frequency: 'yearly', startDate: addDays(T(), -300), ...over,
  })).data;
  const A = await mk({ name: 'Alpha', vendor: 'Acme Corp', categoryId: cat('Domains'), currency: 'USD', expectedCost: '100', expiryDate: addDays(T(), 5), assignedUserId: member.id });
  const B = await mk({ name: 'Bravo', vendor: 'Beta Ltd', categoryId: cat('Hosting'), currency: 'EUR', expectedCost: '200', expiryDate: addDays(T(), -3), startDate: addDays(T(), -360), assignedUserId: owner.id });
  const C = await mk({ name: 'Charlie', vendor: 'Acme Corp', categoryId: cat('Domains'), currency: 'INR', expectedCost: '300', expiryDate: addDays(T(), 40) });
  const D = await mk({ name: 'Delta', vendor: 'Delta Inc', currency: 'USD', expectedCost: '50', expiryDate: addDays(T(), 10), assignedUserId: member.id });
  const E = await mk({ name: 'Echo', vendor: 'Echo Co', categoryId: cat('Hosting'), currency: 'USD', expectedCost: '75', expiryDate: addDays(T(), 20) });
  const F = await mk({ name: 'Foxtrot', vendor: 'Fox', categoryId: cat('Insurance'), currency: 'USD', expectedCost: '10', expiryDate: T() });
  assert.equal((await owner.post(`${base}/renewals/${D.id}/cancel`)).status, 200);
  assert.equal((await owner.post(`${base}/renewals/${E.id}/archive`)).status, 200);
  const pay = (r, over) => owner.post(`${base}/renewals/${r.id}/payments`, { method: 'card', paymentDate: addDays(T(), -2), ...over });
  assert.equal((await pay(A, { amount: '100', currency: 'USD', method: 'card', paymentDate: addDays(T(), -10), transactionRef: 'INV-ALPHA' })).status, 201);
  assert.equal((await pay(B, { amount: '200', currency: 'EUR', method: 'upi', paymentDate: addDays(T(), -40), transactionRef: 'INV-BRAVO' })).status, 201);
  assert.equal((await pay(C, { amount: '300', currency: 'INR', method: 'bank_transfer', paymentDate: addDays(T(), -5), transactionRef: 'INV-CHARLIE' })).status, 201);
  assert.equal((await pay(F, { amount: '10', currency: 'USD', method: 'cash', paymentDate: addDays(T(), -1), transactionRef: 'INV-FOX' })).status, 201);
  // complete Foxtrot: gives the history/completions reports a completed period
  assert.equal((await owner.post(`${base}/renewals/${F.id}/complete`, {})).status, 200);
  return { owner, member, wid, base, cat, ids: { A, B, C, D, E, F } };
}

test('renewals list: every filter includes and excludes the right rows', async () => {
  const { owner, member, base, cat } = await world();
  const get = async (qs) => names(await owner.get(`${base}/renewals?pageSize=100&${qs}`));
  assert.deepEqual(await get(''), ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Foxtrot'], 'archived hidden by default');
  // search: name, vendor, case-insensitive, wildcards escaped
  assert.deepEqual(await get('q=alpha'), ['Alpha']);
  assert.deepEqual(await get('q=ACME'), ['Alpha', 'Charlie'], 'vendor search');
  assert.deepEqual(await get('q=zzz'), []);
  // category
  assert.deepEqual(await get(`categoryId=${cat('Domains')}`), ['Alpha', 'Charlie']);
  assert.deepEqual(await get(`categoryId=${cat('Hosting')}`), ['Bravo'], 'the archived Hosting renewal stays hidden');
  // status
  assert.deepEqual(await get('status=cancelled'), ['Delta']);
  assert.deepEqual(await get('status=archived'), ['Echo']);
  assert.deepEqual(await get('status=active'), ['Alpha', 'Bravo', 'Charlie', 'Foxtrot']);
  // condition (derived from dates)
  assert.deepEqual(await get('condition=expired'), ['Bravo']);
  assert.deepEqual(await get('condition=due_today'), []);
  assert.deepEqual(await get('condition=upcoming'), ['Alpha', 'Charlie']);
  assert.deepEqual(await get('condition=renewed'), ['Foxtrot'], 'completed one-time item has no open period');
  // assigned
  assert.deepEqual(await get(`assignedUserId=${member.id}`), ['Alpha', 'Delta']);
  assert.deepEqual(await get(`assignedUserId=${(await owner.get('/auth/me')).data.user.id}`), ['Bravo']);
  // expiry date window, inclusive on both ends
  assert.deepEqual(await get(`expiryFrom=${addDays(T(), 5)}&expiryTo=${addDays(T(), 10)}`), ['Alpha', 'Delta']);
  assert.deepEqual(await get(`expiryFrom=${addDays(T(), 6)}`), ['Charlie', 'Delta', 'Foxtrot'], 'Foxtrot was renewed for another year');
  assert.deepEqual(await get(`expiryTo=${addDays(T(), -1)}`), ['Bravo']);
  // combined filters narrow, never widen
  assert.deepEqual(await get(`categoryId=${cat('Domains')}&assignedUserId=${member.id}`), ['Alpha']);
  assert.deepEqual(await get(`categoryId=${cat('Domains')}&condition=expired`), []);
  // totals follow the filters
  assert.equal((await owner.get(`${base}/renewals?categoryId=${cat('Domains')}`)).body.meta.total, 2);
  assert.equal((await owner.get(`${base}/renewals?expiryFrom=not-a-date`)).status, 400);
  assert.equal((await owner.get(`${base}/renewals?categoryId=not-a-uuid`)).status, 400);
});

test('payments list: search, date range, method and currency filters', async () => {
  const { owner, base } = await world();
  const refs = async (qs) => (await owner.get(`${base}/payments?pageSize=100&${qs}`)).data.items.map((p) => p.transactionRef).sort();
  assert.deepEqual(await refs(''), ['INV-ALPHA', 'INV-BRAVO', 'INV-CHARLIE', 'INV-FOX']);
  assert.deepEqual(await refs('method=card'), ['INV-ALPHA']);
  assert.deepEqual(await refs('method=upi'), ['INV-BRAVO']);
  assert.deepEqual(await refs('method=cash'), ['INV-FOX']);
  assert.deepEqual(await refs(`from=${addDays(T(), -10)}`), ['INV-ALPHA', 'INV-CHARLIE', 'INV-FOX'], 'from is inclusive');
  assert.deepEqual(await refs(`to=${addDays(T(), -10)}`), ['INV-ALPHA', 'INV-BRAVO']);
  assert.deepEqual(await refs(`from=${addDays(T(), -10)}&to=${addDays(T(), -5)}`), ['INV-ALPHA', 'INV-CHARLIE']);
  assert.deepEqual(await refs('currency=EUR'), ['INV-BRAVO']);
  assert.deepEqual(await refs('q=charlie'), ['INV-CHARLIE'], 'search matches the renewal name');
  assert.deepEqual(await refs('q=INV-FOX'), ['INV-FOX'], 'and the reference');
  assert.deepEqual(await refs('method=card&currency=EUR'), []);
  const all = await owner.get(`${base}/payments?currency=USD`);
  assert.deepEqual(all.data.totals.map((t) => t.currency), ['USD'], 'totals follow the filters and never mix currencies');
  assert.equal((await owner.get(`${base}/payments?method=bitcoin`)).status, 400);
});

// ---------------------------------------------------------------- reports
const rows = async (owner, base, type, qs = '') => {
  const r = await owner.get(`${base}/reports/${type}${qs ? `?${qs}` : ''}`);
  assert.equal(r.status, 200, `${type}?${qs} -> ${JSON.stringify(r.body)}`);
  return r.data.rows;
};
const col = (report, name) => report.columns.indexOf(name);

test('reports: catalogue says which filters each report supports', async () => {
  const { owner, base } = await world();
  const cat = (await owner.get(`${base}/reports`)).data;
  assert.deepEqual(cat.map((r) => r.type).sort(), ['completions', 'cost-by-category', 'employee-assignments', 'expired', 'history', 'payments-monthly', 'upcoming']);
  const by = Object.fromEntries(cat.map((r) => [r.type, r]));
  assert.deepEqual(by.history.filters.status.sort(), ['cancelled', 'completed', 'current', 'lapsed']);
  assert.deepEqual(by['cost-by-category'].filters.status.sort(), ['active', 'archived', 'cancelled']);
  assert.equal(by.upcoming.filters.status, null);
  assert.equal(by['employee-assignments'].filters.dateRange, false);
  assert.equal(by.upcoming.filters.dateRange, true);
  assert.ok(cat.every((r) => r.filters.category && r.filters.currency));
});

test('reports: category, currency, assignee, date and status filters change the rows correctly', async () => {
  const { owner, member, base, cat } = await world();
  const uid = (await owner.get('/auth/me')).data.user.id;
  const names1 = async (type, qs, nameCol = 'Name') => {
    const r = (await owner.get(`${base}/reports/${type}${qs ? `?${qs}` : ''}`));
    assert.equal(r.status, 200, `${type}?${qs} ${JSON.stringify(r.body)}`);
    const i = r.data.columns.indexOf(nameCol);
    return r.data.rows.map((x) => x[i]).sort();
  };

  // upcoming: Alpha (+5) and Charlie (+40) are open and not yet expired
  assert.deepEqual(await names1('upcoming', ''), ['Alpha', 'Charlie']);
  assert.deepEqual(await names1('upcoming', `categoryId=${cat('Domains')}`), ['Alpha', 'Charlie']);
  assert.deepEqual(await names1('upcoming', `categoryId=${cat('Hosting')}`), [], 'Hosting has no upcoming item');
  assert.deepEqual(await names1('upcoming', 'currency=INR'), ['Charlie']);
  assert.deepEqual(await names1('upcoming', 'currency=EUR'), []);
  assert.deepEqual(await names1('upcoming', 'currency=usd'), ['Alpha'], 'currency is case-insensitive');
  assert.deepEqual(await names1('upcoming', `assignedUserId=${member.id}`), ['Alpha']);
  assert.deepEqual(await names1('upcoming', `from=${addDays(T(), 30)}`), ['Charlie']);
  assert.deepEqual(await names1('upcoming', `to=${addDays(T(), 10)}`), ['Alpha']);
  assert.deepEqual(await names1('upcoming', `categoryId=${cat('Domains')}&currency=INR&from=${addDays(T(), 30)}`), ['Charlie'], 'filters combine');

  // expired: only Bravo
  assert.deepEqual(await names1('expired', ''), ['Bravo']);
  assert.deepEqual(await names1('expired', `categoryId=${cat('Domains')}`), []);
  assert.deepEqual(await names1('expired', `assignedUserId=${uid}`), ['Bravo']);
  assert.deepEqual(await names1('expired', 'currency=EUR'), ['Bravo']);

  // history (periods): current periods of A,B,C,D,E + Foxtrot completed and its new current one
  const hist = async (qs) => names1('history', qs, 'Renewal');
  assert.equal((await hist('')).length, 7);
  assert.deepEqual(await hist('status=completed'), ['Foxtrot']);
  assert.deepEqual(await hist('status=lapsed'), []);
  assert.deepEqual(await hist('status=cancelled'), ['Delta'], 'the period of a cancelled renewal is selectable');
  assert.equal((await hist('status=current')).length, 5);
  assert.deepEqual(await hist(`categoryId=${cat('Domains')}`), ['Alpha', 'Charlie']);
  assert.deepEqual(await hist('currency=EUR'), ['Bravo']);
  assert.deepEqual(await hist(`assignedUserId=${member.id}`), ['Alpha', 'Delta']);
  assert.deepEqual(await hist(`categoryId=${cat('Domains')}&status=current`), ['Alpha', 'Charlie']);

  // monthly payments: one row per month and currency
  const pm = await rows(owner, base, 'payments-monthly');
  assert.ok(pm.length >= 3);
  const cur = async (qs) => [...new Set((await rows(owner, base, 'payments-monthly', qs)).map((r) => r[1]))].sort();
  assert.deepEqual(await cur('currency=EUR'), ['EUR']);
  assert.deepEqual(await cur('currency=INR'), ['INR']);
  assert.deepEqual(await cur(`categoryId=${cat('Domains')}`), ['INR', 'USD'], 'Alpha (USD) + Charlie (INR)');
  assert.deepEqual(await cur(`categoryId=${cat('Hosting')}`), ['EUR']);
  assert.deepEqual(await cur(`assignedUserId=${member.id}`), ['USD']);
  const total = async (qs) => (await rows(owner, base, 'payments-monthly', qs)).reduce((s, r) => s + Number(r[3]), 0);
  assert.equal(await total(`from=${addDays(T(), -10)}&to=${addDays(T(), -5)}&currency=INR`), 300);
  assert.equal(await total(`from=${addDays(T(), -3)}`), 10, 'only the payment of 1 day ago falls in the window');
  assert.equal(await total(`to=${addDays(T(), -41)}`), 0);

  // cost by category
  const cc = async (qs) => (await rows(owner, base, 'cost-by-category', qs)).map((r) => `${r[0]}:${r[1]}`).sort();
  assert.deepEqual(await cc(''), ['Domains:INR', 'Domains:USD', 'Hosting:EUR', 'Hosting:USD', 'Insurance:USD', 'Uncategorised:USD']);
  assert.deepEqual(await cc(`categoryId=${cat('Domains')}`), ['Domains:INR', 'Domains:USD']);
  assert.deepEqual(await cc('currency=EUR'), ['Hosting:EUR']);
  assert.deepEqual(await cc('status=cancelled'), ['Uncategorised:USD']);
  assert.deepEqual(await cc('status=archived'), ['Hosting:USD']);
  assert.deepEqual(await cc('status=active'), ['Domains:INR', 'Domains:USD', 'Hosting:EUR', 'Insurance:USD']);
  assert.deepEqual(await cc(`assignedUserId=${member.id}`), ['Domains:USD', 'Uncategorised:USD']);

  // completions: Foxtrot's completed period
  assert.deepEqual(await names1('completions', '', 'Renewal'), ['Foxtrot']);
  assert.deepEqual(await names1('completions', `categoryId=${cat('Insurance')}`, 'Renewal'), ['Foxtrot']);
  assert.deepEqual(await names1('completions', `categoryId=${cat('Domains')}`, 'Renewal'), []);
  assert.deepEqual(await names1('completions', 'currency=EUR', 'Renewal'), []);

  // employee assignments: one row per person; filters narrow what is counted
  const emp = async (qs) => (await rows(owner, base, 'employee-assignments', qs)).map((r) => `${r[0]}=${r[2]}`).sort();
  assert.deepEqual(await emp(''), [`Test flt-m=1`, `Test flt-o=1`, 'Unassigned=2'].sort());
  assert.deepEqual(await emp(`assignedUserId=${member.id}`), ['Test flt-m=1']);
  assert.deepEqual(await emp(`categoryId=${cat('Domains')}`), ['Test flt-m=1', 'Unassigned=1']);
  assert.deepEqual(await emp('currency=EUR'), ['Test flt-o=1']);
});

test('reports: a filter a report does not support is refused instead of silently ignored', async () => {
  const { owner, base } = await world();
  for (const [type, qs] of [['upcoming', 'status=active'], ['expired', 'status=current'], ['payments-monthly', 'status=active'], ['completions', 'status=completed'],
    ['employee-assignments', 'status=active'], ['employee-assignments', `from=${T()}`], ['history', 'status=active'], ['cost-by-category', 'status=current']]) {
    const r = await owner.get(`${base}/reports/${type}?${qs}`);
    assert.equal(r.status, 400, `${type}?${qs}`);
    assert.ok(r.body.error.message, 'says what is wrong');
  }
  assert.equal((await owner.get(`${base}/reports/upcoming?currency=US`)).status, 400, 'partial currency code is a validation error');
  assert.equal((await owner.get(`${base}/reports/upcoming?from=2026-02-30`)).status, 400);
  assert.equal((await owner.get(`${base}/reports/upcoming?from=${addDays(T(), 10)}&to=${addDays(T(), 1)}`)).status, 400, 'from after to');
  assert.equal((await owner.get(`${base}/reports/nope`)).status, 400);
  // CSV honours the same filters
  const csv = await owner.raw('GET', `${base}/reports/upcoming?format=csv&currency=INR`);
  assert.equal(csv.status, 200);
  const text = csv.bytes.toString();
  assert.ok(text.includes('Charlie') && !text.includes('Alpha'));
});

test('reports: available currencies come from the workspace data', async () => {
  const { owner, base } = await world();
  const r = await owner.get(`${base}/reports/upcoming`);
  assert.deepEqual(r.data.currencies, ['EUR', 'INR', 'USD']);
});

test('audit log: event-type filter; notification inbox: unread filter; delivery log: status filter', async () => {
  const { owner, base, ids } = await world();
  const total = (await owner.get(`${base}/audit-logs?pageSize=100`)).body.meta.total;
  const pay = (await owner.get(`${base}/audit-logs?action=payment.&pageSize=100`)).data;
  const ren = (await owner.get(`${base}/audit-logs?action=renewal.&pageSize=100`)).data;
  assert.ok(pay.length === 4 && pay.every((a) => a.action.startsWith('payment.')));
  assert.ok(ren.length >= 6 && ren.every((a) => a.action.startsWith('renewal.')));
  assert.ok(total > pay.length + ren.length - 1);
  assert.equal((await owner.get(`${base}/audit-logs?action=zzz.`)).body.meta.total, 0);

  // inbox unread filter
  const all = (await owner.get('/notifications?pageSize=100')).body.meta.total;
  assert.ok(all > 0);
  const one = (await owner.get('/notifications?pageSize=1')).data.items[0];
  assert.equal((await owner.post(`/notifications/${one.id}/read`)).status, 200);
  const unread = await owner.get('/notifications?unread=true&pageSize=100');
  assert.equal(unread.body.meta.total, all - 1);
  assert.ok(unread.data.items.every((n) => !n.readAt));
  assert.equal((await owner.get('/notifications?unread=false&pageSize=100')).body.meta.total, all);
  assert.equal(unread.data.unreadCount, all - 1);

  // delivery log status filter
  const del = (st) => owner.get(`${base}/notifications/deliveries?pageSize=100${st ? `&status=${st}` : ''}`);
  const everything = (await del('')).data;
  assert.ok(everything.length > 0);
  for (const st of ['pending', 'sent', 'failed']) {
    const r = await del(st);
    assert.ok(r.data.every((n) => n.status === st), st);
    assert.equal(r.body.meta.total, everything.filter((n) => n.status === st).length, st);
  }
  assert.equal((await del('bogus')).status, 400);
  void ids;
});

test('team and categories search; operator filters (users, companies, deliveries)', async () => {
  const { owner, member, wid, base } = await world();
  const found = async (path, q) => (await owner.get(`${base}/${path}?page=1&pageSize=100&q=${encodeURIComponent(q)}`));
  assert.equal((await found('members', 'flt-m')).body.meta.total, 1);
  assert.equal((await found('members', member.email)).body.meta.total, 1);
  assert.equal((await found('members', 'nobody-here')).body.meta.total, 0);
  await owner.post(`${base}/invitations`, { email: 'zed-invitee@test.local', role: 'member' });
  assert.equal((await found('invitations', 'zed-inv')).body.meta.total, 1);
  assert.equal((await found('invitations', 'nope')).body.meta.total, 0);
  assert.equal((await found('categories', 'domain')).body.meta.total, 1);
  assert.equal((await found('categories', 'zzz')).body.meta.total, 0);

  const op = await newOperator();
  const u1 = (await op.get(`/platform-admin/users?q=${encodeURIComponent(owner.email)}`)).data;
  assert.equal(u1.length, 1);
  assert.equal((await op.get(`/platform-admin/users?q=${encodeURIComponent('+91 98765')}`)).body.meta.total >= 1, true, 'phone search');
  const comp = (await op.get('/platform-admin/workspaces?q=FilterCo&pageSize=100')).data.find((w) => w.id === wid);
  assert.ok(comp);
  assert.equal((await op.get('/platform-admin/workspaces?q=zzzz-none')).body.meta.total, 0);
  assert.equal((await op.get('/platform-admin/workspaces?type=personal&pageSize=100')).data.every((w) => w.type === 'personal'), true);
  const nots = await op.get('/platform-admin/notifications?status=pending&pageSize=100');
  assert.ok(nots.data.every((n) => n.status === 'pending'));
  const emails = await op.get('/platform-admin/notifications?channel=email&pageSize=100');
  assert.ok(emails.data.every((n) => n.channel === 'email'));
  const both = await op.get('/platform-admin/notifications?channel=push&status=failed&pageSize=100');
  assert.ok(both.data.every((n) => n.channel === 'push' && n.status === 'failed'));
  assert.ok((await op.get('/platform-admin/audit?action=platform.')).data.every((a) => a.action.startsWith('platform.')));
});
