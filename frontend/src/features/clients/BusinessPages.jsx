import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { business } from '../../api/index.js';
import { apiError } from '../../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { useDebouncedValue, useListParams } from '../../hooks/useListParams.js';
import { Async, Badge, Button, Card, ConfirmDialog, EmptyState, Field, Modal, PageHeader, Spinner } from '../../components/common/ui.jsx';
import { DataTable } from '../../components/common/DataTable.jsx';
import { CurrencyField } from '../../components/common/CurrencyField.jsx';
import { Icon } from '../../components/common/Icon.jsx';
import { useToast } from '../../components/common/Toast.jsx';
import { NOTE_TONE, PAYMENT_STATUS, CLIENT_METHODS, downloadBlob, formatDate, formatDateTime, formatMoney, moneyList, offsetLabel, todayISO } from '../../utils/format.js';
import { BASE, ClientLink, PaymentStatusBadge, ServiceLink, Tabs, useLookups } from './shared.jsx';
import { PaymentsTable } from './ClientsPages.jsx';

// ------------------------------------------------------------------ calendar
const addMonth = (ym, n) => { const [y, m] = ym.split('-').map(Number); const t = y * 12 + (m - 1) + n; return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, '0')}`; };
const TONE_CLASS = { active: 'success', expiring_soon: 'warn', expired: 'danger', renewal_pending: 'info', renewed: 'success' };

export function CalendarPage() {
  const { workspace } = useAuth();
  const [month, setMonth] = useState(todayISO(workspace.timezone).slice(0, 7));
  const state = useAsync(() => business.services.calendar(workspace.id, month), [workspace.id, month]);
  const today = todayISO(workspace.timezone);
  const byDay = useMemo(() => {
    const m = new Map();
    for (const s of state.data ?? []) m.set(s.expiryDate, [...(m.get(s.expiryDate) ?? []), s]);
    return m;
  }, [state.data]);
  const [y, mo] = month.split('-').map(Number);
  const first = new Date(Date.UTC(y, mo - 1, 1));
  const days = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  const lead = (first.getUTCDay() + 6) % 7; // Monday first
  const cells = [...Array(lead).fill(null), ...Array.from({ length: days }, (_, i) => i + 1)];
  const label = first.toLocaleDateString(undefined, { month: 'long', year: 'numeric', timeZone: 'UTC' });
  return (
    <>
      <PageHeader icon="calendar" title="Renewal Calendar" subtitle="Services by their renewal date" actions={(
        <>
          <Button variant="secondary" icon="prev" aria-label="Previous month" onClick={() => setMonth(addMonth(month, -1))} />
          <Button variant="secondary" onClick={() => setMonth(today.slice(0, 7))}>Today</Button>
          <Button variant="secondary" icon="forward" aria-label="Next month" onClick={() => setMonth(addMonth(month, 1))} />
        </>
      )} />
      <Card title={label} icon="calendar">
        {state.loading && !state.data ? <Spinner /> : state.error ? <p className="error-text" role="alert">{state.error}</p> : (
          <>
            <div className="cal" role="grid" aria-label={label}>
              {['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((d) => <div key={d} className="cal-head" role="columnheader">{d}</div>)}
              {cells.map((d, i) => {
                const iso = d ? `${month}-${String(d).padStart(2, '0')}` : null;
                const items = iso ? byDay.get(iso) ?? [] : [];
                return (
                  <div key={i} role="gridcell" className={`cal-cell ${d ? '' : 'is-blank'} ${iso === today ? 'is-today' : ''} ${items.length ? 'has-items' : ''}`}>
                    {d && <div className="cal-day">{d}</div>}
                    {items.map((s) => (
                      <Link key={s.id} to={`${BASE}/services/${s.id}`} className={`cal-item cal-${TONE_CLASS[s.displayStatus] ?? 'info'}`} title={`${s.clientName}: ${s.name} (${formatMoney(s.totalAmount, s.currency)})`}>
                        <strong>{s.clientName}</strong> {s.name}
                      </Link>
                    ))}
                  </div>
                );
              })}
            </div>
            <p className="muted" style={{ marginBottom: 0 }}>{(state.data ?? []).length} renewal{(state.data ?? []).length === 1 ? '' : 's'} in {label}.</p>
          </>
        )}
      </Card>
    </>
  );
}

// ------------------------------------------------------------------ payments
export function BusinessPaymentsPage() {
  const { workspace, can } = useAuth();
  const toast = useToast();
  const list = useListParams({ filters: ['clientId', 'status', 'method', 'from', 'to'], defaults: { sort: 'date', order: 'desc' } });
  const f = list.values;
  const [text, setText] = useDebouncedValue(f.q, (q) => list.set({ q }));
  const lookups = useLookups();
  const state = useAsync(() => business.payments.list(workspace.id, list.query), [workspace.id, list.key]);
  const [editing, setEditing] = useState(null);
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try { await business.payments.update(workspace.id, editing.id, { status }); toast.success('Payment updated'); setEditing(null); state.reload(); } catch (e) { toast.error(apiError(e).message); } finally { setBusy(false); }
  };
  return (
    <>
      <PageHeader icon="payments" title="Payments" subtitle="Payments your team recorded, made outside this system" />
      <Card pad={false}>
        <div className="filters">
          <Field label={<><Icon name="search" /> Search</>} type="search" placeholder="Client, service, reference or invoice" value={text} onChange={(e) => setText(e.target.value)} />
          <Field label="Client" as="select" value={f.clientId} onChange={(e) => list.set({ clientId: e.target.value })}>
            <option value="">All clients</option>{lookups.clients.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </Field>
          <Field label="Status" as="select" value={f.status} onChange={(e) => list.set({ status: e.target.value })}>
            <option value="">Any</option>{Object.entries(PAYMENT_STATUS).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
          </Field>
          <Field label="Method" as="select" value={f.method} onChange={(e) => list.set({ method: e.target.value })}>
            <option value="">Any</option>{CLIENT_METHODS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </Field>
          <Field label="Paid from" type="date" value={f.from} onChange={(e) => list.set({ from: e.target.value })} />
          <Field label="Paid to" type="date" value={f.to} onChange={(e) => list.set({ to: e.target.value })} />
        </div>
        {state.data?.totals?.length > 0 && <p className="muted" style={{ padding: '0 1rem' }}>Collected in this view: <strong>{moneyList(state.data.totals)}</strong></p>}
        <PaymentsTable state={state} list={list} />
        {can('clients.write') && state.data?.items?.length > 0 && (
          <div style={{ padding: '0 1rem 1rem' }}>
            <Field label="Change the status of a payment" as="select" value="" onChange={(e) => { const p = state.data.items.find((x) => x.id === e.target.value); if (p) { setEditing(p); setStatus(p.status); } }}>
              <option value="">Choose a payment on this page…</option>
              {state.data.items.map((p) => <option key={p.id} value={p.id}>#{p.number} · {p.clientName} · {formatMoney(p.amount, p.currency)} · {PAYMENT_STATUS[p.status].label}</option>)}
            </Field>
          </div>
        )}
      </Card>
      {editing && (
        <Modal title={`Payment #${editing.number}`} onClose={() => setEditing(null)} footer={(<><Button variant="secondary" onClick={() => setEditing(null)}>Cancel</Button><Button icon="save" loading={busy} onClick={save}>Save</Button></>)}>
          <div className="stack">
            <p className="muted" style={{ margin: 0 }}>{editing.clientName} · {editing.serviceName} · {formatMoney(editing.amount, editing.currency)}</p>
            <Field label="Status" as="select" value={status} onChange={(e) => setStatus(e.target.value)}>{Object.entries(PAYMENT_STATUS).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}</Field>
            <p className="muted" style={{ margin: 0 }}>Amounts and dates of recorded payments cannot be changed. If one was wrong, mark it Refunded or Failed and record a new one.</p>
          </div>
        </Modal>
      )}
    </>
  );
}

// ------------------------------------------------------------- notifications
const CHANNELS = [{ value: 'email', label: 'Emails' }, { value: 'push', label: 'Browser alerts (our team)' }, { value: 'in_app', label: 'In-app (our team)' }];

export function BusinessNotificationsPage() {
  const { workspace, can } = useAuth();
  const toast = useToast();
  const list = useListParams({ filters: ['channel', 'audience', 'status', 'clientId'], defaults: { sort: 'created', order: 'desc', channel: 'email' } });
  const f = list.values;
  const [text, setText] = useDebouncedValue(f.q, (q) => list.set({ q }));
  const lookups = useLookups();
  const state = useAsync(() => business.notifications.list(workspace.id, list.query), [workspace.id, list.key]);
  const email = f.channel === 'email';
  const retry = async (n) => {
    try { await business.notifications.retry(workspace.id, n.id); toast.success('Queued to send again'); state.reload(); } catch (e) { toast.error(apiError(e).message); }
  };
  return (
    <>
      <PageHeader icon="notifications" title="Notifications" subtitle="Every reminder sent about a client's service, to the client and to your team" />
      <Card pad={false}>
        <Tabs label="Channel" tabs={CHANNELS} value={f.channel} onChange={(v) => list.set({ channel: v, audience: '', clientId: '' })} />
        <div className="filters">
          <Field label={<><Icon name="search" /> Search</>} type="search" placeholder={email ? 'Recipient, subject or client' : 'Message or person'} value={text} onChange={(e) => setText(e.target.value)} />
          {email && (
            <>
              <Field label="Sent to" as="select" value={f.audience} onChange={(e) => list.set({ audience: e.target.value })}>
                <option value="">Client and team</option><option value="client">The client</option><option value="internal">Our team</option>
              </Field>
              <Field label="Client" as="select" value={f.clientId} onChange={(e) => list.set({ clientId: e.target.value })}>
                <option value="">All clients</option>{lookups.clients.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </Field>
            </>
          )}
          <Field label="Delivery status" as="select" value={f.status} onChange={(e) => list.set({ status: e.target.value })}>
            <option value="">Any</option>{['pending', 'sent', 'failed', 'skipped', 'cancelled'].map((s) => <option key={s} value={s}>{s[0].toUpperCase() + s.slice(1)}</option>)}
          </Field>
        </div>
        <DataTable caption="Notifications" rows={state.data?.items} meta={state.data?.meta} loading={state.loading} error={state.error} onRetry={state.reload}
          filtered={!!(f.q || f.audience || f.status || f.clientId)} onPage={list.setPage} onPageSize={list.setPageSize} sort={f.sort} order={f.order} onSort={list.setSort}
          empty={<EmptyState icon="notifications" title="No notifications yet" text="Reminders appear here as they are planned, sent or skipped." />}
          columns={[
            { key: 'when', header: 'Created', sortKey: 'created', render: (n) => formatDateTime(n.createdAt) },
            ...(email ? [{ key: 'cl', header: 'Client', sortKey: 'client', render: (n) => (n.clientId ? <ClientLink id={n.clientId} name={n.clientName} /> : '—') }] : []),
            { key: 'to', header: email ? 'Recipient' : 'Person', render: (n) => <>{n.recipient}{email && <div className="muted">{n.audience === 'client' ? 'Client' : 'Our team'}</div>}</> },
            { key: 'sub', header: 'Message', render: (n) => <>{n.subject}{n.daysBefore != null && <div className="muted">{offsetLabel(n.daysBefore)}{n.origin === 'manual' ? ' · sent by hand' : ''}</div>}</> },
            { key: 'sched', header: 'Scheduled for', render: (n) => formatDateTime(n.scheduledFor) },
            { key: 'sent', header: 'Sent', render: (n) => formatDateTime(n.sentAt) },
            { key: 'st', header: 'Status', sortKey: email ? 'status' : undefined, render: (n) => <><Badge tone={NOTE_TONE[n.status]}>{n.status}</Badge>{n.lastError && <div className="muted">{n.lastError}</div>}</> },
            ...(email && can('clients.write') ? [{ key: 'act', header: '', render: (n) => (['failed', 'skipped'].includes(n.status) ? <Button size="sm" variant="secondary" icon="retry" onClick={() => retry(n)}>Retry</Button> : null) }] : []),
          ]} />
      </Card>
    </>
  );
}

// ------------------------------------------------------------------- reports
export function BusinessReportsPage() {
  const { workspace } = useAuth();
  const toast = useToast();
  const catalog = useAsync(() => business.reports.catalog(workspace.id), [workspace.id]);
  const lookups = useLookups();
  const [f, setF] = useState({ type: 'upcoming', clientId: '', categoryId: '', currency: '', from: '', to: '' });
  const [result, setResult] = useState({ loading: false, error: '', data: null });
  const set = (patch) => setF((s) => ({ ...s, ...patch }));
  const params = { clientId: f.clientId, categoryId: f.categoryId, currency: f.currency.toUpperCase(), from: f.from, to: f.to };
  const [tick, setTick] = useState(0);
  // the report runs by itself when the page opens and whenever the report or a filter changes (a half-typed currency waits)
  useEffect(() => {
    if (params.currency && params.currency.length !== 3) return undefined;
    let stale = false;
    setResult((r) => ({ loading: true, error: '', data: r.data }));
    const timer = setTimeout(async () => {
      try {
        const data = await business.reports.run(workspace.id, f.type, params);
        if (!stale) setResult({ loading: false, error: '', data });
      } catch (e) { if (!stale) setResult({ loading: false, error: apiError(e).message, data: null }); }
    }, 150);
    return () => { stale = true; clearTimeout(timer); };
  }, [workspace.id, f.type, f.clientId, f.categoryId, f.currency, f.from, f.to, tick]); // eslint-disable-line react-hooks/exhaustive-deps
  const csv = async () => {
    try { downloadBlob(await business.reports.csv(workspace.id, f.type, params), `client-${f.type}-${todayISO(workspace.timezone)}.csv`); } catch (e) { toast.error(apiError(e).message); }
  };
  const d = result.data;
  return (
    <>
      <PageHeader icon="reports" title="Reports" subtitle="Renewals, revenue and payments by client and service" />
      <Card pad={false}>
        <div className="filters">
          <Async state={catalog}>{(types) => (
            <Field label="Report" as="select" value={f.type} onChange={(e) => set({ type: e.target.value })}>
              {types.map((t) => <option key={t.type} value={t.type}>{t.title}</option>)}
            </Field>
          )}</Async>
          <Field label="Client" as="select" value={f.clientId} onChange={(e) => set({ clientId: e.target.value })}><option value="">All clients</option>{lookups.clients.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</Field>
          <Field label="Service category" as="select" value={f.categoryId} onChange={(e) => set({ categoryId: e.target.value })}><option value="">All categories</option>{lookups.categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</Field>
          <CurrencyField label="Currency" anyLabel="Any currency" value={f.currency} onChange={(e) => set({ currency: e.target.value })} />
          <Field label="From" type="date" value={f.from} onChange={(e) => set({ from: e.target.value })} />
          <Field label="To" type="date" value={f.to} onChange={(e) => set({ to: e.target.value })} />
          <div className="filter-actions">
            <Button icon="retry" variant="secondary" loading={result.loading} onClick={() => setTick((n) => n + 1)}>Refresh</Button>
            <Button variant="secondary" icon="csv" onClick={csv}>Export CSV</Button>
          </div>
        </div>
        <div className="card-body">
          {result.error && <div className="form-error" role="alert">{result.error}</div>}
          {result.loading && !d && <Spinner />}
          {d && (
            <>
              <p className="muted">{d.title}: {d.rows.length} row{d.rows.length === 1 ? '' : 's'}. Amounts are never added together across currencies.</p>
              {d.rows.length === 0 ? <EmptyState icon="info" title="No rows" text="Nothing matches these filters." /> : (
                <div className="table-wrap"><table className="table">
                  <thead><tr>{d.columns.map((c) => <th key={c} scope="col">{c}</th>)}</tr></thead>
                  <tbody>{d.rows.map((r, i) => <tr key={i}>{r.map((v, j) => <td key={j} data-label={d.columns[j]}>{/^\d{4}-\d{2}-\d{2}$/.test(String(v)) ? formatDate(v) : v ?? '—'}</td>)}</tr>)}</tbody>
                </table></div>
              )}
            </>
          )}
        </div>
      </Card>
    </>
  );
}

// ---------------------------------------------------------------- categories
export function ServiceCategoriesPage() {
  const { workspace, can } = useAuth();
  const toast = useToast();
  const manage = can('clients.manage');
  const state = useAsync(() => business.categories.list(workspace.id, manage), [workspace.id, manage]);
  const [name, setName] = useState('');
  const [editing, setEditing] = useState(null);
  const [removing, setRemoving] = useState(null);
  const [error, setError] = useState('');
  const run = async (fn, ok) => { setError(''); try { await fn(); toast.success(ok); state.reload(); return true; } catch (e) { setError(apiError(e).message); return false; } };
  const add = async (e) => { e.preventDefault(); if (name.trim() && await run(() => business.categories.create(workspace.id, name.trim()), 'Category added')) setName(''); };
  return (
    <>
      <PageHeader icon="categories" title="Service Categories" subtitle="How you group the services you sell" />
      {manage && (
        <Card icon="add" title="Add a category">
          <form className="row" onSubmit={add}>
            <Field label="Name" value={name} onChange={(e) => setName(e.target.value)} maxLength={100} />
            <Button type="submit" icon="add" style={{ alignSelf: 'end' }}>Add category</Button>
          </form>
          {error && <div className="form-error" role="alert" style={{ marginTop: '.75rem' }}>{error}</div>}
        </Card>
      )}
      <Card pad={false}>
        <DataTable caption="Service categories" rows={state.data ?? []} loading={state.loading} error={state.error} onRetry={state.reload}
          columns={[
            { key: 'name', header: 'Category', render: (c) => <strong>{c.name}</strong> },
            { key: 'type', header: 'Type', render: (c) => (c.isSystem ? <Badge tone="neutral">Default</Badge> : <Badge tone="info">Yours</Badge>) },
            { key: 'n', header: 'Services', className: 'num', render: (c) => c.services },
            { key: 'st', header: 'Status', render: (c) => (c.isActive ? <Badge tone="success">Active</Badge> : <Badge tone="neutral">Inactive</Badge>) },
            ...(manage ? [{ key: 'act', header: '', render: (c) => (c.isSystem ? null : (
              <span className="row" style={{ gap: '.35rem' }}>
                <Button size="sm" variant="secondary" icon="edit" onClick={() => setEditing({ ...c })}>Rename</Button>
                <Button size="sm" variant="secondary" icon={c.isActive ? 'cancel' : 'confirm'} onClick={() => run(() => business.categories.update(workspace.id, c.id, { isActive: !c.isActive }), c.isActive ? 'Category switched off' : 'Category switched on')}>{c.isActive ? 'Switch off' : 'Switch on'}</Button>
                <Button size="sm" variant="secondary" icon="delete" aria-label={`Remove ${c.name}`} onClick={() => setRemoving(c)} />
              </span>)) }] : []),
          ]} />
      </Card>
      {editing && (
        <Modal title="Rename category" onClose={() => setEditing(null)} footer={(<><Button variant="secondary" onClick={() => setEditing(null)}>Cancel</Button><Button icon="save" onClick={async () => { if (await run(() => business.categories.update(workspace.id, editing.id, { name: editing.name }), 'Category renamed')) setEditing(null); }}>Save</Button></>)}>
          <Field label="Name" value={editing.name} onChange={(e) => setEditing({ ...editing, name: e.target.value })} maxLength={100} />
        </Modal>
      )}
      {removing && (
        <ConfirmDialog danger title={`Remove ${removing.name}?`} message={removing.services ? `${removing.services} service(s) use this category, so it will be switched off instead of deleted.` : 'This category is not used by any service and will be deleted.'}
          confirmLabel="Remove" onConfirm={async () => { await run(() => business.categories.remove(workspace.id, removing.id), 'Category removed'); setRemoving(null); }} onClose={() => setRemoving(null)} />
      )}
    </>
  );
}

// ------------------------------------------------------------------ settings
const parseDays = (s) => [...new Set(String(s).split(/[,\s]+/).filter(Boolean).map(Number))];
const validDays = (a) => a.length > 0 && a.every((n) => Number.isInteger(n) && n >= -365 && n <= 365);

export function BusinessSettingsPage() {
  const { workspace, can } = useAuth();
  const state = useAsync(() => business.settings.get(workspace.id), [workspace.id]);
  const manage = can('clients.manage');
  return (
    <>
      <PageHeader icon="settings" title="Settings" subtitle="Who is reminded, and when" />
      <Async state={state}>{(s) => <SettingsForm initial={s} manage={manage} />}</Async>
    </>
  );
}

function SettingsForm({ initial, manage }) {
  const { workspace } = useAuth();
  const toast = useToast();
  const [v, setV] = useState({
    clientDays: initial.clientReminderDays.join(', '), internalDays: initial.internalReminderDays.join(', '), internalEmails: initial.internalEmails.join(', '),
    notifyClients: initial.notifyClients, notifyInternal: initial.notifyInternal, expiringSoonDays: String(initial.expiringSoonDays),
    senderName: initial.senderName ?? '', emailSignature: initial.emailSignature ?? '',
  });
  const [errors, setErrors] = useState({});
  const [serverError, setServerError] = useState('');
  const [busy, setBusy] = useState(false);
  const set = (patch) => setV((s) => ({ ...s, ...patch }));
  const preview = (str) => { const a = parseDays(str); return validDays(a) ? [...a].sort((x, y) => y - x) : []; };

  const submit = async (e) => {
    e.preventDefault();
    const err = {};
    const cd = parseDays(v.clientDays); const idays = parseDays(v.internalDays);
    if (!validDays(cd)) err.clientDays = 'Enter whole numbers between -365 and 365, separated by commas. Example: 30, 15, 7, 3, 1, 0, -1';
    if (!validDays(idays)) err.internalDays = 'Enter whole numbers between -365 and 365, separated by commas';
    const emails = v.internalEmails.split(/[,;\s]+/).filter(Boolean);
    if (emails.some((m) => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(m))) err.internalEmails = 'Enter valid email addresses, separated by commas';
    const soon = Number(v.expiringSoonDays);
    if (!Number.isInteger(soon) || soon < 1 || soon > 365) err.expiringSoonDays = 'Enter a number of days between 1 and 365';
    setErrors(err);
    if (Object.keys(err).length) return;
    setBusy(true); setServerError('');
    try {
      await business.settings.save(workspace.id, {
        clientReminderDays: cd, internalReminderDays: idays, internalEmails: emails, notifyClients: v.notifyClients, notifyInternal: v.notifyInternal,
        expiringSoonDays: soon, senderName: v.senderName || null, emailSignature: v.emailSignature || null,
      });
      toast.success('Settings saved. Reminders that have not been sent yet were re-planned.');
    } catch (x) { setServerError(apiError(x).message); } finally { setBusy(false); }
  };

  const days = (list) => <ul className="list" style={{ marginTop: '.5rem' }}>{list.map((d) => <li key={d}><span>{offsetLabel(d)}</span></li>)}</ul>;
  return (
    <form onSubmit={submit} noValidate>
      {serverError && <div className="form-error" role="alert" style={{ marginBottom: '1rem' }}>{serverError}</div>}
      {!manage && <div className="banner banner-info"><span><Icon name="info" />Only owners and admins can change these settings.</span></div>}
      <div className="grid grid-2">
        <Card icon="email" title="Reminders to clients">
          <div className="stack">
            <label className="checkbox"><input type="checkbox" checked={v.notifyClients} disabled={!manage} onChange={(e) => set({ notifyClients: e.target.checked })} />Email clients before their services expire</label>
            <Field label="Days before expiry" disabled={!manage} value={v.clientDays} error={errors.clientDays} onChange={(e) => set({ clientDays: e.target.value })}
              hint="Separate with commas. 0 is the expiry date itself; a negative number is a reminder after expiry (overdue)." />
            {days(preview(v.clientDays))}
          </div>
        </Card>
        <Card icon="team" title="Reminders to our team">
          <div className="stack">
            <label className="checkbox"><input type="checkbox" checked={v.notifyInternal} disabled={!manage} onChange={(e) => set({ notifyInternal: e.target.checked })} />Notify our team (email, browser alert and in-app)</label>
            <Field label="Days before expiry" disabled={!manage} value={v.internalDays} error={errors.internalDays} onChange={(e) => set({ internalDays: e.target.value })} />
            {days(preview(v.internalDays))}
            <Field label="Internal notification emails" disabled={!manage} placeholder="renewals@yourcompany.com, sales@yourcompany.com" value={v.internalEmails} error={errors.internalEmails}
              hint="These addresses get every client renewal reminder. The responsible person is always included." onChange={(e) => set({ internalEmails: e.target.value })} />
          </div>
        </Card>
      </div>
      <Card icon="settings" title="Wording and status">
        <div className="form-grid">
          <Field label={'Mark as "Expiring soon" within (days)'} inputMode="numeric" disabled={!manage} value={v.expiringSoonDays} error={errors.expiringSoonDays} onChange={(e) => set({ expiringSoonDays: e.target.value })} />
          <Field label="Sign-off on client emails" disabled={!manage} placeholder="Our Software Solutions Team" value={v.emailSignature} onChange={(e) => set({ emailSignature: e.target.value })} />
        </div>
      </Card>
      {manage && <div className="row"><Button type="submit" icon="save" loading={busy}>Save settings</Button></div>}
    </form>
  );
}
