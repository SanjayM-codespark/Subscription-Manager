import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { start, stop, newUser, newCompany, addMember, pool, uniq } from './helpers.js';
import { addDays, addMonths, todayIn } from '../src/utils/dates.js';
import { dispatchClientDue, MAX_ATTEMPTS } from '../src/services/client-dispatcher.js';
import { scheduleForTerm } from '../src/services/client-schedule.js';
import { ProviderError } from '../src/services/provider-error.js';

before(start);
after(stop);

const today = () => todayIn('UTC');

function mocks({ fail } = {}) {
  const calls = [];
  return { calls, sendMail: async (m) => { calls.push(m); if (fail) throw fail; return { provider: 'mock' }; } };
}

/** A company workspace for "our software company" with one client, ready for services. */
async function setup({ clientName = 'Mego Matrimony', clientEmail } = {}) {
  const owner = await newUser('co');
  const wid = await newCompany(owner, 'Spider Soft');
  const base = `/workspaces/${wid}`;
  const email = clientEmail ?? `accounts-${uniq()}@mego.test`;
  const c = await owner.post(`${base}/clients`, {
    companyName: clientName, contactPerson: 'Asha Rao', primaryEmail: email, phone: '+91 98765 43210', city: 'Chennai', country: 'India',
    notes: 'INTERNAL: pays late, escalate to the founder',
  });
  assert.equal(c.status, 201, JSON.stringify(c.body));
  return { owner, wid, base, client: c.data, email };
}

const svc = (clientId, over = {}) => ({
  clientId, name: 'SSL Certificate', domainName: 'megomatrimony.com', renewalPeriod: 'yearly', startDate: addDays(today(), -345), expiryDate: addDays(today(), 20),
  amount: '3000', currency: 'INR', ...over,
});

const makeDue = async (wid) => {
  await pool.query(`UPDATE client_notification_logs SET scheduled_for = now(), next_attempt_at = now() WHERE workspace_id = $1 AND status = 'pending'`, [wid]);
  await pool.query(`UPDATE notifications SET scheduled_for = now(), next_attempt_at = now() WHERE workspace_id = $1 AND status = 'pending' AND kind = 'client_reminder'`, [wid]);
};

const logs = async (wid, where = '') => (await pool.query(`SELECT * FROM client_notification_logs WHERE workspace_id = $1 ${where} ORDER BY created_at, seq_no`, [wid])).rows;

// --------------------------------------------------------------- clients
test('creating a client: ID is generated, details are kept, duplicates and bad input are refused', async () => {
  const { owner, base, client } = await setup();
  assert.equal(client.number, 1);
  assert.equal(client.code, 'CLT-0001');
  assert.equal(client.status, 'active');
  assert.equal(client.companyName, 'Mego Matrimony');
  const dup = await owner.post(`${base}/clients`, { companyName: 'mego matrimony', contactPerson: 'X', primaryEmail: 'x@y.test', phone: '+91 98765 43210' });
  assert.equal(dup.status, 409);
  const bad = await owner.post(`${base}/clients`, { companyName: 'Bad', contactPerson: 'X', primaryEmail: 'not-an-email', phone: '12' });
  assert.equal(bad.status, 400);
  const second = await owner.post(`${base}/clients`, { companyName: 'Another Client', contactPerson: 'Y', primaryEmail: 'y@another.test', phone: '+91 98765 43211' });
  assert.equal(second.data.number, 2);
  const list = await owner.get(`${base}/clients?sort=number&order=asc`);
  assert.equal(list.body.meta.total, 2);
  assert.deepEqual(list.data.map((c) => c.number), [1, 2]);
  const upd = await owner.patch(`${base}/clients/${client.id}`, { status: 'inactive' });
  assert.equal(upd.data.status, 'inactive');
  const blocked = await owner.post(`${base}/client-services`, svc(client.id));
  assert.equal(blocked.status, 409, 'an inactive client cannot get new services');
});

test('personal workspaces cannot use client management at all', async () => {
  const u = await newUser('pers');
  const r = await u.get(`/workspaces/${u.personalId}/clients`);
  assert.equal(r.status, 403);
  assert.equal((await u.post(`/workspaces/${u.personalId}/clients`, { companyName: 'X', contactPerson: 'X', primaryEmail: 'x@y.test', phone: '+91 98765 43210' })).status, 403);
  // and the personal renewal workflow still works exactly as before
  const rn = await u.post(`/workspaces/${u.personalId}/renewals`, { name: 'My domain', startDate: addDays(today(), -300), expiryDate: addDays(today(), 60), frequency: 'yearly', expectedCost: '10', currency: 'USD' });
  assert.equal(rn.status, 201);
});

// -------------------------------------------------------------- services
test('one client holds many services, each with its own date and amount; duplicates are refused', async () => {
  const { owner, base, client } = await setup();
  const rows = [
    ['Domain Registration', 'megomatrimony.com', 25, '1200'],
    ['SSL Certificate', 'megomatrimony.com', 30, '3000'],
    ['Website Hosting', null, 45, '6000'],
    ['Business Email', 'megomatrimony.com', 75, '2400'],
  ];
  for (const [name, domainName, days, amount] of rows) {
    const r = await owner.post(`${base}/client-services`, svc(client.id, { name, domainName, expiryDate: addDays(today(), days), amount }));
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.data.clientName, 'Mego Matrimony');
    assert.equal(r.data.currentTermNo, 1);
  }
  const list = await owner.get(`${base}/client-services?clientId=${client.id}&sort=expiry`);
  assert.equal(list.body.meta.total, 4);
  assert.deepEqual(list.data.map((s) => s.name), rows.map((r) => r[0]));
  const dup = await owner.post(`${base}/client-services`, svc(client.id, { name: 'ssl certificate', expiryDate: addDays(today(), 40) }));
  assert.equal(dup.status, 409);
  const profile = await owner.get(`${base}/clients/${client.id}`);
  assert.equal(profile.data.summary.totalServices, 4);
  assert.equal(profile.data.summary.activeServices, 4);
  assert.equal(profile.data.summary.upcomingRenewals, 2, 'domain (25d) and SSL (30d) fall inside the 30-day window');
  assert.equal(profile.data.summary.overdueRenewals, 0);
  assert.deepEqual(profile.data.summary.renewalAmount, [{ currency: 'INR', amount: '12600.00' }]);
  // tax is added to the total
  const taxed = await owner.post(`${base}/client-services`, svc(client.id, { name: 'API Services', domainName: null, taxAmount: '540', amount: '3000' }));
  assert.equal(taxed.data.totalAmount, '3540.00');
});

test('the service reference is encrypted at rest and only returned by an explicit, logged request', async () => {
  const { owner, base, client } = await setup();
  const s = (await owner.post(`${base}/client-services`, svc(client.id, { reference: 'ACCT-SECRET-4411' }))).data;
  assert.equal(s.hasReference, true);
  assert.ok(!JSON.stringify((await owner.get(`${base}/client-services`)).body).includes('ACCT-SECRET-4411'));
  assert.ok(!JSON.stringify((await owner.get(`${base}/client-services/${s.id}`)).body).includes('ACCT-SECRET-4411'));
  const raw = (await pool.query('SELECT reference_enc FROM client_services WHERE id = $1', [s.id])).rows[0].reference_enc;
  assert.ok(raw && !raw.includes('ACCT-SECRET'));
  const shown = await owner.get(`${base}/client-services/${s.id}/reference`);
  assert.equal(shown.data.reference, 'ACCT-SECRET-4411');
  const act = await owner.get(`${base}/clients/${client.id}/activity`);
  assert.ok(act.data.some((a) => a.action === 'service.reference_viewed'));
  assert.ok(!JSON.stringify(act.body).includes('ACCT-SECRET-4411'));
});

test('service categories: defaults exist, administrators add and rename their own', async () => {
  const { owner, base } = await setup();
  const cats = await owner.get(`${base}/service-categories`);
  for (const n of ['Domain Registration', 'SSL Certificate', 'Website Hosting', 'Cloud Hosting', 'Business Email', 'Software License', 'Software Maintenance',
    'Server Maintenance', 'Website Maintenance', 'Mobile Application Maintenance', 'API Services', 'Other Services']) {
    assert.ok(cats.data.some((c) => c.name === n && c.isSystem), n);
  }
  const mine = await owner.post(`${base}/service-categories`, { name: 'Penetration Testing' });
  assert.equal(mine.status, 201);
  assert.equal((await owner.post(`${base}/service-categories`, { name: 'penetration testing' })).status, 409);
  assert.equal((await owner.patch(`${base}/service-categories/${mine.data.id}`, { name: 'Security Audit' })).data.name, 'Security Audit');
  const sys = cats.data.find((c) => c.isSystem);
  assert.equal((await owner.patch(`${base}/service-categories/${sys.id}`, { name: 'Hacked' })).status, 404, 'default categories are not editable');
});

// -------------------------------------------------- renewal date calculations
test('renewing computes the next term from the old expiry, by period, with month-end clamping', async () => {
  const { owner, base, client } = await setup();
  const pay = (amount, status = 'paid') => ({ paymentDate: today(), amount, method: 'bank_transfer', transactionRef: `T-${uniq()}`, status });
  const mk = async (name, renewalPeriod, expiryDate, extra = {}) =>
    (await owner.post(`${base}/client-services`, svc(client.id, { name, domainName: null, renewalPeriod, startDate: addMonths(expiryDate, -12), expiryDate, ...extra }))).data;

  const yearly = await mk('Yearly', 'yearly', '2026-11-15', { amount: '1000' });
  let r = await owner.post(`${base}/client-services/${yearly.id}/renew`, { payment: pay('1000.00') });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.data.term.periodStart, '2026-11-15');
  assert.equal(r.data.term.periodEnd, '2027-11-15');
  assert.equal(r.data.service.expiryDate, '2027-11-15');

  const monthly = await mk('Monthly', 'monthly', '2026-01-31', { amount: '100' });
  r = await owner.post(`${base}/client-services/${monthly.id}/renew`, { payment: pay('100.00') });
  assert.equal(r.data.service.expiryDate, '2026-02-28', 'Jan 31 + 1 month clamps to the end of February');

  const quarterly = await mk('Quarterly', 'quarterly', '2026-11-30', { amount: '100' });
  assert.equal((await owner.post(`${base}/client-services/${quarterly.id}/renew`, { payment: pay('100.00') })).data.service.expiryDate, '2027-02-28');

  const half = await mk('Half', 'half_yearly', '2026-08-31', { amount: '100' });
  assert.equal((await owner.post(`${base}/client-services/${half.id}/renew`, { payment: pay('100.00') })).data.service.expiryDate, '2027-02-28');

  const custom = await mk('Custom', 'custom', '2026-05-10', { amount: '100', customIntervalMonths: 18 });
  assert.equal((await owner.post(`${base}/client-services/${custom.id}/renew`, { payment: pay('100.00') })).data.service.expiryDate, '2027-11-10');

  // staff may also type the new expiry date; it must be after the term start
  const manual = await mk('Manual', 'yearly', '2026-06-01', { amount: '100' });
  assert.equal((await owner.post(`${base}/client-services/${manual.id}/renew`, { newExpiryDate: '2026-05-01', payment: pay('100.00') })).status, 400);
  assert.equal((await owner.post(`${base}/client-services/${manual.id}/renew`, { newExpiryDate: '2028-06-01', payment: pay('100.00') })).data.service.expiryDate, '2028-06-01');
});

// ------------------------------------------------- payments + history
test('renewal needs a payment; part payments leave a balance that later payments settle; over-payment is refused', async () => {
  const { owner, base, client } = await setup();
  const s = (await owner.post(`${base}/client-services`, svc(client.id, { amount: '1000', taxAmount: '180' }))).data;
  const body = (payment, extra = {}) => ({ expectedExpiryDate: s.expiryDate, payment, ...extra });
  const p = (amount, status) => ({ paymentDate: today(), amount, method: 'upi', transactionRef: 'UPI-1', status });

  assert.equal((await owner.post(`${base}/client-services/${s.id}/renew`, { expectedExpiryDate: s.expiryDate })).status, 400, 'no payment, no renewal');
  assert.equal((await owner.post(`${base}/client-services/${s.id}/renew`, body(p('500', 'paid')))).status, 400, 'Paid must cover the total');
  assert.equal((await owner.post(`${base}/client-services/${s.id}/renew`, body(p('2000', 'paid')))).status, 400, 'over-payment');
  assert.equal((await owner.get(`${base}/client-services/${s.id}`)).data.currentTermNo, 1, 'failed attempts changed nothing');

  const r = await owner.post(`${base}/client-services/${s.id}/renew`, body({ ...p('500', 'partially_paid'), invoiceNumber: 'INV-77' }));
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.data.payment.invoiceNumber, 'INV-77');
  assert.equal(r.data.payment.currency, 'INR');
  assert.equal(r.data.term.paymentStatus, 'partial');
  assert.equal(r.data.term.balance, 680);
  // the same screen submitted twice does not renew twice
  assert.equal((await owner.post(`${base}/client-services/${s.id}/renew`, body(p('500', 'partially_paid')))).status, 409);

  const termId = r.data.term.id;
  assert.equal((await owner.post(`${base}/service-renewals/${termId}/payments`, p('680.00', 'partially_paid'))).status, 400, 'this settles it, so it must say Paid');
  const last = await owner.post(`${base}/service-renewals/${termId}/payments`, p('680.00', 'paid'));
  assert.equal(last.status, 201);
  const terms = await owner.get(`${base}/service-renewals?serviceId=${s.id}`);
  assert.equal(terms.data.find((t) => t.id === termId).paymentStatus, 'paid');
  const pays = await owner.get(`${base}/renewal-payments?clientId=${client.id}`);
  assert.equal(pays.body.meta.total, 2);
  assert.deepEqual(pays.data.totals, [{ currency: 'INR', amount: '1180.00' }]);
  // a refund can be marked later and then no longer counts as collected
  const refunded = await owner.patch(`${base}/renewal-payments/${last.data.id}`, { status: 'refunded' });
  assert.equal(refunded.data.status, 'refunded');
  assert.equal((await owner.get(`${base}/service-renewals?serviceId=${s.id}`)).data.find((t) => t.id === termId).paymentStatus, 'partial');
  const wrongCurrency = await owner.post(`${base}/service-renewals/${termId}/payments`, { ...p('1', 'failed'), currency: 'USD' });
  assert.equal(wrongCurrency.status, 400);
});

test('renewal history is preserved: every term stays, nothing is overwritten', async () => {
  const { owner, base, client } = await setup();
  const s = (await owner.post(`${base}/client-services`, svc(client.id, { name: 'Domain Registration', domainName: 'mego.test', amount: '1000', startDate: '2025-11-15', expiryDate: '2026-11-15' }))).data;
  const pay = (amount) => ({ paymentDate: today(), amount, method: 'bank_transfer', transactionRef: `R-${uniq()}`, status: 'paid' });
  await owner.post(`${base}/client-services/${s.id}/renew`, { amount: '1100', payment: pay('1100.00') });
  await owner.post(`${base}/client-services/${s.id}/renew`, { amount: '1200', payment: pay('1200.00') });
  const h = await owner.get(`${base}/client-services/${s.id}/history`);
  assert.deepEqual(h.data.terms.map((t) => [t.termNo, t.periodStart, t.periodEnd, t.amount, t.status]), [
    [3, '2027-11-15', '2028-11-15', '1200.00', 'current'],
    [2, '2026-11-15', '2027-11-15', '1100.00', 'renewed'],
    [1, '2025-11-15', '2026-11-15', '1000.00', 'renewed'],
  ]);
  assert.equal(h.data.payments.length, 2);
  // editing the price for the NEXT renewal does not rewrite what was charged for a paid term
  await owner.patch(`${base}/client-services/${s.id}`, { amount: '1500' });
  const after = await owner.get(`${base}/client-services/${s.id}/history`);
  assert.equal(after.data.terms[0].amount, '1200.00');
  assert.equal((await owner.get(`${base}/client-services/${s.id}`)).data.amount, '1500.00');
  // the audit trail names every staff action
  const act = (await owner.get(`${base}/clients/${client.id}/activity`)).data.map((a) => a.action);
  for (const a of ['client.created', 'service.created', 'service.renewed', 'payment.recorded', 'service.amount_changed']) assert.ok(act.includes(a), a);
  const dateChange = await owner.patch(`${base}/client-services/${s.id}`, { expiryDate: '2028-12-01' });
  assert.equal(dateChange.data.expiryDate, '2028-12-01');
  const log = (await owner.get(`${base}/clients/${client.id}/activity`)).data.find((a) => a.action === 'service.expiry_changed');
  assert.deepEqual([log.details.from, log.details.to], ['2028-11-15', '2028-12-01']);
});

// ------------------------------------------------------- notifications
test('reminders are planned once per interval and recipient, for the client and for our team', async () => {
  const { owner, wid, base, client, email } = await setup();
  await owner.put(`${base}/client-settings`, { clientReminderDays: [30, 15, 7, 3, 1, 0, -1], internalReminderDays: [30, 15, 7, 3, 1, 0, -1], internalEmails: ['renewals@ourcompany.test'], notifyClients: true, notifyInternal: true, expiringSoonDays: 30 });
  const s = (await owner.post(`${base}/client-services/`.replace(/\/$/, ''), svc(client.id, {
    expiryDate: addDays(today(), 20), clientNotificationEmails: ['billing@mego.test'], internalNotificationEmails: ['sales@ourcompany.test'], responsibleUserId: owner.id,
  }))).data;
  const rows = await logs(wid);
  // 20 days out: the 30-day reminder is already in the past, so 15, 7, 3, 1, 0, -1 remain
  const clientRows = rows.filter((r) => r.audience === 'client');
  assert.deepEqual([...new Set(clientRows.map((r) => r.days_before))].sort((a, b) => b - a), [15, 7, 3, 1, 0, -1]);
  assert.deepEqual([...new Set(clientRows.map((r) => r.recipient_email))].sort(), ['billing@mego.test', email].sort());
  const internal = rows.filter((r) => r.audience === 'internal');
  assert.deepEqual([...new Set(internal.map((r) => r.recipient_email))].sort(), ['renewals@ourcompany.test', 'sales@ourcompany.test', owner.email].sort());
  assert.equal(rows.length, 6 * 2 + 6 * 3);
  // the browser and in-app alerts for our team use the per-user pipeline
  const alerts = (await pool.query(`SELECT channel, count(*) AS c FROM notifications WHERE workspace_id = $1 AND kind = 'client_reminder' GROUP BY channel ORDER BY channel`, [wid])).rows;
  assert.deepEqual(alerts.map((a) => [a.channel, Number(a.c)]), [['in_app', 6], ['push', 6]]);

  // planning again (the worker does this every 15 minutes) creates nothing new
  const term = (await pool.query(`SELECT id FROM service_renewals WHERE service_id = $1`, [s.id])).rows[0];
  assert.equal(await scheduleForTerm(pool, term.id), 0);
  assert.equal((await logs(wid)).length, rows.length);
});

test('client email: right recipient, right wording, only that client\'s own information', async () => {
  const { owner, wid, base, client, email } = await setup();
  const other = await owner.post(`${base}/clients`, { companyName: 'Rival Matrimony', contactPerson: 'R', primaryEmail: 'rival@rival.test', phone: '+91 98765 43299', notes: 'INTERNAL secret about Rival' });
  await owner.post(`${base}/client-services`, svc(other.data.id, { name: 'Website Hosting', domainName: 'rival.test', amount: '9999', expiryDate: addDays(today(), 3) }));
  await owner.post(`${base}/client-services`, svc(client.id, { responsibleUserId: owner.id, notes: 'INTERNAL: renewal margin is thin', expiryDate: addDays(today(), 3) }));
  await makeDue(wid);
  const p = mocks();
  const out = await dispatchClientDue(p, 500);
  assert.ok(out.sent >= 1);
  const toClient = p.calls.filter((m) => m.to === email);
  assert.ok(toClient.length >= 1);
  const mail = toClient.find((m) => /Renewal Reminder/.test(m.subject));
  assert.equal(mail.subject, 'Renewal Reminder - Mego Matrimony - SSL Certificate');
  assert.match(mail.text, /Dear Mego Matrimony Team,/);
  assert.match(mail.text, /SSL Certificate service is approaching its renewal date/);
  assert.match(mail.text, /Domain: megomatrimony\.com/);
  assert.match(mail.text, /Renewal Amount: ₹3,000\.00/);
  assert.match(mail.text, /Please contact our team to proceed with the renewal\./);
  for (const m of toClient) {
    for (const secret of ['Rival', 'rival', 'INTERNAL', 'renewal margin', 'Assigned Employee', owner.email, '9999']) {
      assert.ok(!m.text.includes(secret) && !m.html.includes(secret), `client email leaked "${secret}"`);
    }
    assert.ok(!m.html.includes('/app/'), 'clients get no link into the staff app');
  }
  // and the other client's reminders only ever go to the other client
  assert.ok(p.calls.filter((m) => m.to === 'rival@rival.test').every((m) => !m.text.includes('Mego') && !m.text.includes('megomatrimony')));
  const sent = (await logs(wid, "AND status = 'sent'"));
  assert.ok(sent.every((r) => r.sent_at && r.provider_response?.provider === 'mock'));
});

test('internal email names the assigned employee and the client contact; overdue wording changes', async () => {
  const { owner, wid, base, client, email } = await setup();
  await owner.put(`${base}/client-settings`, { clientReminderDays: [3, 0, -1], internalReminderDays: [3, 0, -1], internalEmails: ['renewals@ourcompany.test'], notifyClients: true, notifyInternal: true, expiringSoonDays: 30 });
  await owner.post(`${base}/client-services`, svc(client.id, { responsibleUserId: owner.id, expiryDate: addDays(today(), 3) }));
  await makeDue(wid);
  const p = mocks();
  await dispatchClientDue(p, 500);
  const internal = p.calls.filter((m) => m.to === 'renewals@ourcompany.test');
  assert.ok(internal.length >= 1);
  const m = internal.find((x) => /^Upcoming/.test(x.subject));
  assert.ok(internal.some((x) => /^Overdue Client Renewal/.test(x.subject)), 'the day-after reminder says overdue');
  assert.ok(internal.some((x) => /^Client Renewal Due Today/.test(x.subject)), 'the day-of reminder says due today');
  assert.match(m.subject, /^Upcoming Client Renewal - Mego Matrimony - SSL Certificate$/);
  assert.match(m.text, /A client renewal is approaching\./);
  assert.match(m.text, new RegExp(`Assigned Employee: ${owner.fullName ?? 'Test co'}`));
  assert.match(m.text, new RegExp(`Client Email: ${email.replace('.', '\\.')}`));
  assert.match(m.text, /Please follow up with the client regarding the renewal\./);
  assert.match(m.html, /Open client/);
  assert.ok(p.calls.some((x) => x.to === owner.email), 'the responsible person is emailed');
  // our team's in-app alerts and browser alerts are released through the existing pipeline
  const { dispatchDue } = await import('../src/services/dispatcher.js');
  await owner.post('/devices', { platform: 'web', token: `tok-${uniq()}-${'x'.repeat(30)}` });
  // the shared test database holds other tests' due rows too, so keep going until the queue is empty
  for (let i = 0; i < 40; i++) if (!(await dispatchDue(mocks(), 500)).claimed) break;
  const inbox = await owner.get('/notifications');
  assert.ok(inbox.data.items.some((n) => /SSL Certificate \(Mego Matrimony\)/.test(n.title)));
  const team = await owner.get(`${base}/client-notifications?channel=push`);
  assert.ok(team.data.length >= 1);
  assert.ok(team.data.every((n) => n.status === 'sent'));
});

test('a reminder is never sent twice; manual resend is a deliberate new send; failures are recorded and can be retried', async () => {
  const { owner, wid, base, client } = await setup();
  await owner.put(`${base}/client-settings`, { clientReminderDays: [0], internalReminderDays: [0], internalEmails: [], notifyClients: true, notifyInternal: true, expiringSoonDays: 30 });
  const s = (await owner.post(`${base}/client-services`, svc(client.id, { expiryDate: today(), startDate: addDays(today(), -365) }))).data;
  await makeDue(wid);
  const p = mocks();
  await dispatchClientDue(p, 500);
  const first = p.calls.length;
  assert.ok(first >= 1);
  await makeDue(wid);
  await dispatchClientDue(p, 500);
  assert.equal(p.calls.length, first, 'nothing new is due, so nothing is sent again');

  const re = await owner.post(`${base}/client-services/${s.id}/send-reminder`, { audience: 'client' });
  assert.equal(re.status, 200);
  assert.equal(re.data.queued, 1);
  await dispatchClientDue(p, 500);
  assert.equal(p.calls.length, first + 1);
  assert.ok((await logs(wid)).some((r) => r.origin === 'manual' && r.status === 'sent'));

  // failures: permanent ones are recorded, and staff can retry
  await owner.post(`${base}/client-services/${s.id}/send-reminder`, { audience: 'client' });
  const bad = mocks({ fail: new ProviderError('mailbox does not exist', { permanent: true }) });
  await dispatchClientDue(bad, 500);
  const failed = (await owner.get(`${base}/client-notifications?status=failed`)).data;
  assert.equal(failed.length, 1);
  assert.equal(failed[0].lastError, 'mailbox does not exist');
  const retried = await owner.post(`${base}/client-notifications/${failed[0].id}/retry`);
  assert.equal(retried.status, 200);
  const good = mocks();
  await dispatchClientDue(good, 500);
  assert.equal((await owner.get(`${base}/client-notifications?status=failed`)).data.length, 0);
  assert.equal(good.calls.length, 1);
  // a sent one cannot be "retried"
  const sentOne = (await owner.get(`${base}/client-notifications?status=sent`)).data[0];
  assert.equal((await owner.post(`${base}/client-notifications/${sentOne.id}/retry`)).status, 409);
});

test('temporary failures back off and retry up to the limit', async () => {
  const { owner, wid, base, client } = await setup();
  await owner.put(`${base}/client-settings`, { clientReminderDays: [0], internalReminderDays: [0], internalEmails: [], notifyClients: true, notifyInternal: false, expiringSoonDays: 30 });
  await owner.post(`${base}/client-services`, svc(client.id, { expiryDate: today(), startDate: addDays(today(), -365) }));
  await makeDue(wid);
  const flaky = mocks({ fail: new Error('connection reset') });
  await dispatchClientDue(flaky, 500);
  let row = (await logs(wid))[0];
  assert.equal(row.status, 'pending');
  assert.equal(row.attempts, 1);
  assert.ok(new Date(row.next_attempt_at) > new Date(), 'the retry is scheduled for later');
  for (let i = 1; i < MAX_ATTEMPTS; i++) {
    await pool.query(`UPDATE client_notification_logs SET next_attempt_at = now() WHERE workspace_id = $1`, [wid]);
    await dispatchClientDue(flaky, 500);
  }
  row = (await logs(wid))[0];
  assert.equal(row.status, 'failed');
  assert.equal(row.attempts, MAX_ATTEMPTS);
});

test('client consent and notification settings are respected', async () => {
  const { owner, wid, base, client } = await setup();
  await owner.put(`${base}/client-settings`, { clientReminderDays: [0, -1], internalReminderDays: [0], internalEmails: ['team@ourcompany.test'], notifyClients: true, notifyInternal: true, expiringSoonDays: 30 });
  await owner.post(`${base}/client-services`, svc(client.id, { expiryDate: today(), startDate: addDays(today(), -365) }));
  assert.ok((await logs(wid, "AND audience = 'client' AND status = 'pending'")).length >= 1);

  const off = await owner.put(`${base}/clients/${client.id}/notification-preferences`, { emailEnabled: false, consentNote: 'Asked by phone to stop emails' });
  assert.equal(off.data.emailEnabled, false);
  assert.equal((await logs(wid, "AND audience = 'client' AND status = 'pending'")).length, 0, 'unsent client emails are cancelled when consent is withdrawn');
  assert.ok((await logs(wid, "AND audience = 'internal' AND status = 'pending'")).length >= 1, 'our own team is still told');
  const refused = await owner.post(`${base}/client-services/${(await owner.get(`${base}/client-services`)).data[0].id}/send-reminder`, { audience: 'client' });
  assert.equal(refused.status, 409);

  // a row that slipped through is skipped at send time
  await pool.query(
    `INSERT INTO client_notification_logs(workspace_id, client_id, audience, template, recipient_email, subject, body_text, dedupe_key, status)
     VALUES ($1,$2,'client','client_reminder','late@mego.test','s','b',$3,'pending')`, [wid, client.id, `test:${uniq()}`]);
  const p = mocks();
  await dispatchClientDue(p, 500);
  assert.ok(!p.calls.some((m) => m.to === 'late@mego.test'));
  assert.ok((await logs(wid, "AND recipient_email = 'late@mego.test'"))[0].last_error.includes('off'));

  const on = await owner.put(`${base}/clients/${client.id}/notification-preferences`, { emailEnabled: true });
  assert.equal(on.data.emailEnabled, true);
  assert.ok((await logs(wid, "AND audience = 'client' AND status = 'pending' AND recipient_email <> 'late@mego.test'")).length >= 1, 'switching it back on plans the reminders again');
});

test('renewing cancels the old reminders and plans the next term; cancelling a service stops everything', async () => {
  const { owner, wid, base, client } = await setup();
  await owner.put(`${base}/client-settings`, { clientReminderDays: [10, 5, 0], internalReminderDays: [10, 5, 0], internalEmails: ['team@ourcompany.test'], notifyClients: true, notifyInternal: true, expiringSoonDays: 30 });
  const s = (await owner.post(`${base}/client-services`, svc(client.id, { expiryDate: addDays(today(), 12), amount: '500' }))).data;
  const pending1 = (await logs(wid, "AND status = 'pending'")).length;
  assert.ok(pending1 > 0);
  const r = await owner.post(`${base}/client-services/${s.id}/renew`, { payment: { paymentDate: today(), amount: '500', method: 'cash', status: 'paid' } });
  assert.equal(r.status, 201);
  const old = await logs(wid, `AND service_renewal_id = '${(await owner.get(`${base}/client-services/${s.id}/history`)).data.terms[1].id}'`);
  assert.ok(old.every((x) => x.status === 'cancelled'), 'reminders for the closed term are cancelled');
  const next = await logs(wid, `AND service_renewal_id = '${r.data.term.id}'`);
  assert.ok(next.length > 0 && next.every((x) => x.status === 'pending'));
  assert.ok(next.every((x) => new Date(x.scheduled_for) > new Date(Date.now() + 300 * 86400000)), 'new reminders count from the new expiry date');
  const c = await owner.post(`${base}/client-services/${s.id}/cancel`);
  assert.equal(c.data.displayStatus, 'cancelled');
  assert.equal((await logs(wid, "AND status = 'pending'")).length, 0);
  assert.equal((await owner.post(`${base}/client-services/${s.id}/renew`, { payment: { paymentDate: today(), amount: '500', method: 'cash', status: 'paid' } })).status, 409);
  assert.equal((await owner.post(`${base}/client-services/${s.id}/reactivate`)).data.status, 'active');
});

test('worker safety net plans reminders for terms created without them', async () => {
  const { owner, wid, base, client } = await setup();
  await owner.post(`${base}/client-services`, svc(client.id, { expiryDate: addDays(today(), 8) }));
  await pool.query('DELETE FROM client_notification_logs WHERE workspace_id = $1', [wid]);
  await pool.query('DELETE FROM notifications WHERE workspace_id = $1 AND kind = $2', [wid, 'client_reminder']);
  const { planAllClientReminders } = await import('../src/services/client-schedule.js');
  await planAllClientReminders(pool);
  assert.ok((await logs(wid)).length > 0);
});

// ---------------------------------------------------------- tenant isolation
test('tenant isolation: another company cannot read, change or attach to this company\'s clients', async () => {
  const a = await setup();
  const svcA = (await a.owner.post(`${a.base}/client-services`, svc(a.client.id, { reference: 'SECRET-A' }))).data;
  const termA = (await a.owner.get(`${a.base}/client-services/${svcA.id}/history`)).data.terms[0];

  const b = await setup({ clientName: 'Beta Client' });
  // reading through B's own workspace id finds nothing of A's
  assert.equal((await b.owner.get(`${b.base}/clients/${a.client.id}`)).status, 404);
  assert.equal((await b.owner.get(`${b.base}/client-services/${svcA.id}`)).status, 404);
  assert.equal((await b.owner.get(`${b.base}/client-services/${svcA.id}/reference`)).status, 404);
  assert.equal((await b.owner.get(`${b.base}/client-services/${svcA.id}/history`)).status, 404);
  assert.equal((await b.owner.patch(`${b.base}/clients/${a.client.id}`, { companyName: 'Pwned' })).status, 404);
  assert.equal((await b.owner.patch(`${b.base}/client-services/${svcA.id}`, { name: 'Pwned' })).status, 404);
  assert.equal((await b.owner.post(`${b.base}/client-services/${svcA.id}/renew`, { payment: { paymentDate: today(), amount: '3000', method: 'cash', status: 'paid' } })).status, 404);
  assert.equal((await b.owner.post(`${b.base}/service-renewals/${termA.id}/payments`, { paymentDate: today(), amount: '1', method: 'cash', status: 'pending' })).status, 404);
  assert.equal((await b.owner.post(`${b.base}/client-services/${svcA.id}/send-reminder`, {})).status, 404);
  assert.equal((await b.owner.get(`${b.base}/clients/${a.client.id}/contacts`)).status, 404);
  // ids smuggled in a body are checked too
  assert.equal((await b.owner.post(`${b.base}/client-services`, svc(a.client.id, { name: 'Injected' }))).status, 400);
  assert.equal((await b.owner.post(`${b.base}/client-services`, svc(b.client.id, { name: 'Injected', categoryId: (await pool.query(`INSERT INTO service_categories(workspace_id, name) VALUES ($1, $2) RETURNING id`, [a.wid, `Private ${uniq()}`])).rows[0].id }))).status, 400);
  assert.equal((await b.owner.post(`${b.base}/client-services`, svc(b.client.id, { name: 'Injected 2', responsibleUserId: a.owner.id }))).status, 400);
  // lists only show their own
  assert.deepEqual((await b.owner.get(`${b.base}/clients`)).data.map((c) => c.companyName), ['Beta Client']);
  assert.equal((await b.owner.get(`${b.base}/client-services`)).body.meta.total, 0);
  assert.equal((await b.owner.get(`${b.base}/renewal-payments`)).body.meta.total, 0);
  // you cannot reach a workspace you do not belong to by guessing its id
  assert.equal((await b.owner.get(`${a.base}/clients`)).status, 404);
  assert.equal((await b.owner.get(`${a.base}/client-dashboard`)).status, 404);
  // nothing of A was changed
  assert.equal((await a.owner.get(`${a.base}/clients/${a.client.id}`)).data.companyName, 'Mego Matrimony');
});

test('roles: members can look but not change; managers work; only admins manage categories and settings', async () => {
  const { owner, wid, base, client } = await setup();
  const member = await newUser('mem');
  const manager = await newUser('mgr');
  const admin = await newUser('adm');
  await addMember(owner, wid, member, 'member');
  await addMember(owner, wid, manager, 'manager');
  await addMember(owner, wid, admin, 'admin');
  const s = (await owner.post(`${base}/client-services`, svc(client.id))).data;
  assert.equal((await member.get(`${base}/clients`)).status, 200);
  assert.equal((await member.get(`${base}/client-dashboard`)).status, 200);
  assert.equal((await member.post(`${base}/clients`, { companyName: 'Nope', contactPerson: 'N', primaryEmail: 'n@n.test', phone: '+91 98765 43210' })).status, 403);
  assert.equal((await member.patch(`${base}/client-services/${s.id}`, { name: 'Nope' })).status, 403);
  assert.equal((await member.get(`${base}/client-services/${s.id}/reference`)).status, 403);
  assert.equal((await member.put(`${base}/client-settings`, { clientReminderDays: [1], internalReminderDays: [1], internalEmails: [], notifyClients: true, notifyInternal: true })).status, 403);
  assert.equal((await manager.post(`${base}/clients`, { companyName: 'By manager', contactPerson: 'N', primaryEmail: 'm@n.test', phone: '+91 98765 43210' })).status, 201);
  assert.equal((await manager.post(`${base}/service-categories`, { name: 'Nope' })).status, 403);
  assert.equal((await admin.post(`${base}/service-categories`, { name: 'By admin' })).status, 201);
  assert.equal((await admin.put(`${base}/client-settings`, { clientReminderDays: [14, 3], internalReminderDays: [7], internalEmails: [], notifyClients: true, notifyInternal: true })).status, 200);
});

test('an ended subscription makes client management read-only', async () => {
  const { owner, wid, base, client } = await setup();
  await owner.post(`${base}/client-services`, svc(client.id));
  await pool.query(`UPDATE subscriptions SET billing_model = 'fixed_term', current_period_end = now() - interval '30 days' WHERE user_id = $1`, [owner.id]);
  assert.equal((await owner.get(`${base}/clients`)).status, 200, 'data stays visible');
  assert.equal((await owner.post(`${base}/clients`, { companyName: 'Late', contactPerson: 'N', primaryEmail: 'l@n.test', phone: '+91 98765 43210' })).status, 402);
  await pool.query("UPDATE client_notification_logs SET scheduled_for = now(), next_attempt_at = now() WHERE workspace_id = $1", [wid]);
  const p = mocks();
  await dispatchClientDue(p, 500);
  assert.equal(p.calls.length, 0, 'reminders are paused with the subscription');
});

// -------------------------------------------------- dashboard and reports
test('dashboard figures, filters and reports', async () => {
  const { owner, base, client } = await setup();
  const other = (await owner.post(`${base}/clients`, { companyName: 'Second Co', contactPerson: 'S', primaryEmail: 's@second.test', phone: '+91 98765 43212' })).data;
  const add = async (cid, name, days, amount, extra = {}) => (await owner.post(`${base}/client-services`, svc(cid, { name, domainName: null, expiryDate: addDays(today(), days), startDate: addDays(today(), days - 365), amount, ...extra }))).data;
  await add(client.id, 'Due today', 0, '100');
  const inFive = await add(client.id, 'In five', 5, '200');
  await add(client.id, 'In twenty', 20, '300');
  await add(client.id, 'Far away', 90, '400');
  await add(other.id, 'Overdue one', -4, '500');
  await owner.patch(`${base}/clients/${other.id}`, { status: 'inactive' });
  await owner.post(`${base}/client-services/${inFive.id}/renew`, { payment: { paymentDate: today(), amount: '100.00', method: 'upi', status: 'partially_paid' } });

  const d = (await owner.get(`${base}/client-dashboard`)).data;
  assert.equal(d.metrics.totalClients, 2);
  assert.equal(d.metrics.activeClients, 1);
  assert.equal(d.metrics.activeServices, 5);
  assert.equal(d.metrics.dueToday, 1);
  assert.equal(d.metrics.dueIn7Days, 1, 'the in-five-days service was renewed, so only today\'s is left');
  assert.equal(d.metrics.dueIn30Days, 2);
  assert.equal(d.metrics.overdue, 1);
  assert.equal(d.metrics.renewedThisMonth, 1);
  assert.deepEqual(d.metrics.upcomingAmount, [{ currency: 'INR', amount: '400.00' }]);
  assert.deepEqual(d.metrics.outstandingAmount, [{ currency: 'INR', amount: '600.00' }], 'overdue 500 + the 100 still owed on the part-paid renewal');
  assert.equal(d.overdue[0].name, 'Overdue one');
  assert.equal(d.upcoming[0].name, 'Due today');
  assert.equal(d.recentlyRenewed[0].serviceName, 'In five');
  assert.equal(d.recentPayments[0].amount, '100.00');
  assert.ok(Array.isArray(d.recentNotifications));
  assert.equal(d.clientSummary.find((c) => c.companyName === 'Mego Matrimony').services, 4);
  // filters
  const f = (await owner.get(`${base}/client-dashboard?clientId=${other.id}`)).data;
  assert.equal(f.metrics.activeServices, 1);
  assert.equal(f.metrics.overdue, 1);
  assert.equal(f.metrics.dueToday, 0);
  const range = (await owner.get(`${base}/client-dashboard?from=${addDays(today(), 10)}&to=${addDays(today(), 30)}`)).data;
  assert.equal(range.metrics.activeServices, 1);
  // list filters behind the dashboard cards
  assert.equal((await owner.get(`${base}/client-services?window=overdue`)).body.meta.total, 1);
  assert.equal((await owner.get(`${base}/client-services?window=today`)).body.meta.total, 1);
  assert.equal((await owner.get(`${base}/client-services?status=expired`)).body.meta.total, 1);
  assert.equal((await owner.get(`${base}/client-services?status=renewed`)).body.meta.total, 1);
  assert.equal((await owner.get(`${base}/client-services?q=twenty`)).body.meta.total, 1);
  const cal = (await owner.get(`${base}/client-services/calendar?month=${addDays(today(), 5).slice(0, 7)}`)).data;
  assert.ok(cal.length >= 1);

  // reports
  for (const type of ['client_wise', 'service_wise', 'upcoming', 'overdue', 'monthly_revenue', 'yearly_revenue', 'payment_collection', 'client_history']) {
    const r = await owner.get(`${base}/client-reports/${type}`);
    assert.equal(r.status, 200, `${type}: ${JSON.stringify(r.body)}`);
    assert.ok(r.data.rows.every((row) => row.length === r.data.columns.length), type);
  }
  assert.equal((await owner.get(`${base}/client-reports/overdue`)).data.rows.length, 1);
  assert.equal((await owner.get(`${base}/client-reports/client_wise?clientId=${other.id}`)).data.rows.length, 1);
  const monthly = (await owner.get(`${base}/client-reports/monthly_revenue`)).data.rows;
  assert.equal(monthly[0][2], '100.00');
  const csv = await fetch(`${(await import('./helpers.js')).apiBase()}${base}/client-reports/upcoming?format=csv`, { headers: { cookie: owner.cookie } });
  assert.equal(csv.status, 200);
  assert.match(await csv.text(), /Client,Service,Category/);
});

test('plan limit counts client services together with own renewals', async () => {
  const { owner, wid, base, client } = await setup();
  await pool.query(`UPDATE subscription_plans SET limits = jsonb_set(limits, '{maxActiveRenewals}', '2') WHERE code = 'business'`);
  try {
    assert.equal((await owner.post(`${base}/client-services`, svc(client.id, { name: 'One', domainName: null }))).status, 201);
    assert.equal((await owner.post(`${base}/renewals`, { name: 'Own', startDate: addDays(today(), -10), expiryDate: addDays(today(), 50), frequency: 'yearly', expectedCost: '1', currency: 'USD' })).status, 201);
    const over = await owner.post(`${base}/client-services`, svc(client.id, { name: 'Two', domainName: null }));
    assert.equal(over.status, 402);
    assert.equal(over.body.error.code, 'PLAN_LIMIT_REACHED');
  } finally {
    await pool.query(`UPDATE subscription_plans SET limits = jsonb_set(limits, '{maxActiveRenewals}', '1000') WHERE code = 'business'`);
  }
});
