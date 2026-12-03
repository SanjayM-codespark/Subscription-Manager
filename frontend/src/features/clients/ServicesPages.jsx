import { Fragment, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { business } from '../../api/index.js';
import { apiError } from '../../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { useDebouncedValue, useListParams } from '../../hooks/useListParams.js';
import { Async, Badge, Button, Card, ConfirmDialog, EmptyState, Field, PageHeader, Spinner } from '../../components/common/ui.jsx';
import { DataTable } from '../../components/common/DataTable.jsx';
import { CurrencyField } from '../../components/common/CurrencyField.jsx';
import { Icon } from '../../components/common/Icon.jsx';
import { useToast } from '../../components/common/Toast.jsx';
import { PERIODS, formatDate, formatDateTime, formatMoney, periodLabel, todayISO } from '../../utils/format.js';
import { BASE, ClientLink, PaymentStatusBadge, RecordPaymentModal, RenewModal, SendReminderModal, ServiceLink, ServiceStatusBadge, Tabs, TermStatusBadge, useLookups } from './shared.jsx';
import { PaymentsTable } from './ClientsPages.jsx';

const STATUSES = [['active', 'Active'], ['expiring_soon', 'Expiring soon'], ['expired', 'Expired'], ['renewal_pending', 'Renewal pending'], ['renewed', 'Renewed'], ['cancelled', 'Cancelled']];
const QUEUE_TABS = [
  { value: 'overdue', label: 'Overdue' }, { value: 'today', label: 'Due today' }, { value: '7', label: 'Next 7 days' }, { value: '30', label: 'Next 30 days' },
  { value: 'pending', label: 'Renewal pending' }, { value: 'all', label: 'All' },
];
const FILTERS = ['clientId', 'categoryId', 'status', 'assignedUserId', 'startMonth', 'expiryMonth', 'startFrom', 'startTo', 'expiryFrom', 'expiryTo', 'window'];

/**
 * One list for both screens. "Client Services" shows everything we sold; "Renewals" is the work queue: the same
 * services grouped by how soon they are due, with Renew and Remind buttons on each row.
 */
export function ServicesPage({ queue = false }) {
  const { workspace, can } = useAuth();
  const toast = useToast();
  const list = useListParams({ filters: FILTERS, defaults: { sort: 'expiry', order: 'asc', ...(queue ? { window: 'overdue' } : {}) } });
  const f = list.values;
  const [text, setText] = useDebouncedValue(f.q, (q) => list.set({ q }));
  const lookups = useLookups();
  // "all" is kept in the address as window=all so the tab can be told apart from the default (overdue)
  const tab = queue ? (f.window === 'all' ? (f.status === 'renewal_pending' ? 'pending' : 'all') : f.window) : '';
  const query = { ...list.query };
  if (query.window === 'all') delete query.window;
  const state = useAsync(() => business.services.list(workspace.id, query), [workspace.id, list.key]);
  const [renewing, setRenewing] = useState(null);
  const [reminding, setReminding] = useState(null);
  const writable = can('clients.write');
  const filtered = !!(f.q || FILTERS.some((k) => f[k]));

  const pickTab = (v) => {
    if (v === 'pending') list.set({ window: 'all', status: 'renewal_pending' });
    else if (v === 'all') list.set({ window: 'all', status: '' });
    else list.set({ window: v, status: '' });
  };
  const done = () => { setRenewing(null); setReminding(null); state.reload(); };
  const togglePending = async (s) => {
    try { await business.services.setPending(workspace.id, s.id, s.status !== 'renewal_pending'); toast.success(s.status === 'renewal_pending' ? 'Marked as not pending' : 'Marked as renewal pending'); state.reload(); } catch (e) { toast.error(apiError(e).message); }
  };

  const add = writable && <Link to={`${BASE}/services/new`} className="btn btn-primary"><Icon name="add" />Add service</Link>;
  return (
    <>
      <PageHeader icon={queue ? 'renew' : 'services'} title={queue ? 'Renewals' : 'Client Services'}
        subtitle={queue ? 'What is due, grouped by how soon' : 'Everything you have sold to your clients'} actions={add} />
      <Card pad={false}>
        {queue && <Tabs label="Renewal queue" tabs={QUEUE_TABS} value={tab} onChange={pickTab} />}
        <div className="filters">
          <Field label={<><Icon name="search" /> Search</>} type="search" placeholder="Service, domain, provider or client" value={text} onChange={(e) => setText(e.target.value)} />
          <Field label="Client" as="select" value={f.clientId} onChange={(e) => list.set({ clientId: e.target.value })}>
            <option value="">All clients</option>{lookups.clients.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </Field>
          <Field label="Service category" as="select" value={f.categoryId} onChange={(e) => list.set({ categoryId: e.target.value })}>
            <option value="">All categories</option>{lookups.categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </Field>
          {!queue && (
            <Field label="Status" as="select" value={f.status} onChange={(e) => list.set({ status: e.target.value })}>
              <option value="">All statuses</option>{STATUSES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
            </Field>
          )}
          <Field label="Assigned employee" as="select" value={f.assignedUserId} onChange={(e) => list.set({ assignedUserId: e.target.value })}>
            <option value="">Anyone</option>{lookups.members.map((m) => <option key={m.userId} value={m.userId}>{m.fullName}</option>)}
          </Field>
          <Field label="Start month" type="month" value={f.startMonth} onChange={(e) => list.set({ startMonth: e.target.value })} />
          <Field label="Expiry month" type="month" value={f.expiryMonth} onChange={(e) => list.set({ expiryMonth: e.target.value })} />
          <Field label="Starts from" type="date" value={f.startFrom} onChange={(e) => list.set({ startFrom: e.target.value })} />
          <Field label="Starts to" type="date" value={f.startTo} onChange={(e) => list.set({ startTo: e.target.value })} />
          <Field label="Expires from" type="date" value={f.expiryFrom} onChange={(e) => list.set({ expiryFrom: e.target.value })} />
          <Field label="Expires to" type="date" value={f.expiryTo} onChange={(e) => list.set({ expiryTo: e.target.value })} />
        </div>
        <DataTable caption={queue ? 'Renewals' : 'Client services'} rows={state.data?.items} meta={state.data?.meta} loading={state.loading} error={state.error} onRetry={state.reload}
          filtered={filtered} onPage={list.setPage} onPageSize={list.setPageSize} sort={f.sort} order={f.order} onSort={list.setSort}
          empty={<EmptyState icon={queue ? 'renew' : 'services'} title={queue ? 'Nothing here' : 'No services found'} text={filtered || queue ? 'No services match this view.' : 'Add the products and services you sold to a client.'} action={!queue && add} />}
          columns={[
            { key: 'cl', header: 'Client', sortKey: 'client', render: (s) => <ClientLink id={s.clientId} name={s.clientName} /> },
            { key: 'name', header: 'Service', sortKey: 'name', render: (s) => <><ServiceLink id={s.id} name={s.name} /><div className="muted">{s.categoryName ?? ''}{s.domainName ? ` · ${s.domainName}` : ''}</div></> },
            { key: 'start', header: 'Start date', sortKey: 'start', render: (s) => formatDate(s.startDate) },
            { key: 'exp', header: queue ? 'Renewal date' : 'End date', sortKey: 'expiry', render: (s) => <>{formatDate(s.expiryDate)}<div className="muted">{s.daysLeft < 0 ? `${-s.daysLeft} day${s.daysLeft === -1 ? '' : 's'} overdue` : s.daysLeft === 0 ? 'Today' : `in ${s.daysLeft} day${s.daysLeft === 1 ? '' : 's'}`}</div></> },
            { key: 'amt', header: 'Amount', sortKey: 'amount', className: 'num', render: (s) => formatMoney(s.totalAmount, s.currency) },
            { key: 'as', header: 'Assigned', render: (s) => s.responsibleName ?? '—' },
            { key: 'st', header: 'Status', render: (s) => <ServiceStatusBadge status={s.displayStatus} /> },
            ...(queue && writable ? [{ key: 'act', header: 'Actions', render: (s) => (s.status === 'cancelled' ? null : (
              <span className="row" style={{ gap: '.35rem' }}>
                <Button size="sm" icon="renew" onClick={() => setRenewing(s)}>Renew</Button>
                <Button size="sm" variant="secondary" icon="send" aria-label={`Send reminder for ${s.name}`} title="Send reminder now" onClick={() => setReminding(s)} />
                <Button size="sm" variant="secondary" icon="deadline" aria-label={s.status === 'renewal_pending' ? 'Clear renewal pending' : 'Mark renewal pending'} title={s.status === 'renewal_pending' ? 'Clear "renewal pending"' : 'Client agreed, payment awaited'} onClick={() => togglePending(s)} />
              </span>)) }] : []),
          ]} />
      </Card>
      {renewing && <RenewModal service={renewing} onClose={() => setRenewing(null)} onDone={done} />}
      {reminding && <SendReminderModal service={reminding} onClose={() => setReminding(null)} />}
    </>
  );
}

// ------------------------------------------------------------------ form
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Choose a date');
const amount = z.string().regex(/^\d{1,12}(\.\d{1,2})?$/, 'Enter an amount like 1200 or 1200.50');
const emailList = z.string().refine((s) => s.split(/[,;\s]+/).filter(Boolean).every((e) => z.string().email().safeParse(e).success), 'Enter valid email addresses, separated by commas');
const schema = z.object({
  clientId: z.string().min(1, 'Choose the client'),
  name: z.string().trim().min(1, 'Enter the service name').max(250),
  categoryId: z.string().optional(),
  description: z.string().trim().max(4000).optional(),
  provider: z.string().trim().max(250).optional(),
  domainName: z.string().trim().max(253).optional(),
  reference: z.string().max(500).optional(),
  purchaseDate: date.or(z.literal('')).optional(),
  startDate: date, expiryDate: date,
  renewalPeriod: z.enum(['monthly', 'quarterly', 'half_yearly', 'yearly', 'custom']),
  customIntervalMonths: z.string().optional(),
  amount, taxAmount: amount.or(z.literal('')).optional(),
  currency: z.string().trim().length(3, 'Use a 3-letter code').transform((s) => s.toUpperCase()),
  responsibleUserId: z.string().optional(), clientContactId: z.string().optional(),
  clientNotificationEmails: emailList.optional(), internalNotificationEmails: emailList.optional(),
  autoRenewal: z.boolean(),
  notes: z.string().trim().max(4000).optional(),
}).refine((d) => d.expiryDate >= d.startDate, { path: ['expiryDate'], message: 'Expiry cannot be before the start date' })
  .refine((d) => d.renewalPeriod !== 'custom' || (Number(d.customIntervalMonths) >= 1 && Number.isInteger(Number(d.customIntervalMonths))), { path: ['customIntervalMonths'], message: 'Enter the period in whole months' });

const list = (s) => (s ? s.split(/[,;\s]+/).filter(Boolean) : []);
const n = (s) => (s === '' || s === undefined ? null : s);

export function ServiceFormPage() {
  const { serviceId } = useParams();
  const { workspace } = useAuth();
  const existing = useAsync(() => (serviceId ? business.services.get(workspace.id, serviceId) : Promise.resolve(null)), [workspace.id, serviceId]);
  return (
    <>
      <PageHeader icon={serviceId ? 'edit' : 'add'} title={serviceId ? 'Edit service' : 'Add service'} />
      <Async state={existing}>{(s) => <ServiceForm initial={s} />}</Async>
    </>
  );
}

function ServiceForm({ initial }) {
  const { workspace } = useAuth();
  const navigate = useNavigate();
  const toast = useToast();
  const [params] = useSearchParams();
  const [serverError, setServerError] = useState('');
  const lookups = useLookups();
  const today = todayISO(workspace.timezone);
  const { register, handleSubmit, watch, setError, formState: { errors, isSubmitting } } = useForm({
    resolver: zodResolver(schema),
    defaultValues: initial ? {
      clientId: initial.clientId, name: initial.name, categoryId: initial.categoryId ?? '', description: initial.description ?? '', provider: initial.provider ?? '',
      domainName: initial.domainName ?? '', reference: '', purchaseDate: initial.purchaseDate ?? '', startDate: initial.startDate, expiryDate: initial.expiryDate,
      renewalPeriod: initial.renewalPeriod, customIntervalMonths: initial.customIntervalMonths ? String(initial.customIntervalMonths) : '', amount: initial.amount,
      taxAmount: initial.taxAmount, currency: initial.currency, responsibleUserId: initial.responsibleUserId ?? '', clientContactId: initial.clientContactId ?? '',
      clientNotificationEmails: initial.clientNotificationEmails.join(', '), internalNotificationEmails: initial.internalNotificationEmails.join(', '),
      autoRenewal: initial.autoRenewal, notes: initial.notes ?? '',
    } : {
      clientId: params.get('clientId') ?? '', name: '', categoryId: '', description: '', provider: '', domainName: '', reference: '', purchaseDate: today, startDate: today,
      expiryDate: '', renewalPeriod: 'yearly', customIntervalMonths: '', amount: '', taxAmount: '0', currency: workspace.defaultCurrency, responsibleUserId: '',
      clientContactId: '', clientNotificationEmails: '', internalNotificationEmails: '', autoRenewal: false, notes: '',
    },
  });
  const clientId = watch('clientId');
  const period = watch('renewalPeriod');
  const contacts = useAsync(() => (clientId ? business.clients.contacts(workspace.id, clientId) : Promise.resolve([])), [workspace.id, clientId]);
  const total = (Number(watch('amount') || 0) + Number(watch('taxAmount') || 0)).toFixed(2);

  // drop-downs need their options before saved values are applied, or they show the first option
  if (lookups.loading || !contacts.data) return <Spinner />;

  const submit = async (v) => {
    setServerError('');
    const body = {
      name: v.name, categoryId: n(v.categoryId), description: n(v.description), provider: n(v.provider), domainName: n(v.domainName),
      purchaseDate: n(v.purchaseDate), startDate: v.startDate, expiryDate: v.expiryDate, renewalPeriod: v.renewalPeriod,
      customIntervalMonths: v.renewalPeriod === 'custom' ? Number(v.customIntervalMonths) : null, amount: v.amount, taxAmount: v.taxAmount || '0', currency: v.currency,
      responsibleUserId: n(v.responsibleUserId), clientContactId: n(v.clientContactId), clientNotificationEmails: list(v.clientNotificationEmails),
      internalNotificationEmails: list(v.internalNotificationEmails), autoRenewal: v.autoRenewal, notes: n(v.notes),
    };
    if (v.reference) body.reference = v.reference;
    try {
      const saved = initial ? await business.services.update(workspace.id, initial.id, body) : await business.services.create(workspace.id, { ...body, clientId: v.clientId });
      toast.success(initial ? 'Service updated' : 'Service added');
      navigate(`${BASE}/services/${saved.id}`);
    } catch (e) {
      const err = apiError(e);
      for (const [field, message] of Object.entries(err.fields)) if (field !== '_') setError(field, { message });
      setServerError(err.message);
    }
  };

  return (
    <form onSubmit={handleSubmit(submit)} noValidate>
      {serverError && <div className="form-error" role="alert" style={{ marginBottom: '1rem' }}>{serverError}</div>}
      <Card icon="services" title="Service">
        <div className="form-grid">
          <Field className="span-2" label="Client" as="select" required disabled={!!initial} error={errors.clientId?.message} {...register('clientId')}>
            <option value="">Choose a client</option>{lookups.clients.filter((c) => c.status === 'active' || c.id === clientId).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </Field>
          <Field label="Service name" required error={errors.name?.message} {...register('name')} />
          <Field label="Service category" as="select" error={errors.categoryId?.message} {...register('categoryId')}>
            <option value="">Uncategorised</option>{lookups.categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </Field>
          <Field label="Service provider" hint="Who supplies it to you, for example the registrar" error={errors.provider?.message} {...register('provider')} />
          <Field label="Domain name / website URL" error={errors.domainName?.message} {...register('domainName')} />
          <Field className="span-2" label="Service description" as="textarea" error={errors.description?.message} {...register('description')} />
          <Field className="span-2" label="Account / service reference" type="password" autoComplete="off" error={errors.reference?.message}
            hint={initial?.hasReference ? 'A reference is saved (encrypted). Leave this empty to keep it, or type a new one to replace it.' : 'Optional. Stored encrypted and only shown on request.'} {...register('reference')} />
        </div>
      </Card>
      <Card icon="calendar" title="Dates and price">
        <div className="form-grid">
          <Field label="Purchase date" type="date" error={errors.purchaseDate?.message} {...register('purchaseDate')} />
          <Field label="Service start date" type="date" required error={errors.startDate?.message} {...register('startDate')} />
          <Field label="Current expiry date" type="date" required error={errors.expiryDate?.message} {...register('expiryDate')} />
          <Field label="Renewal period" as="select" error={errors.renewalPeriod?.message} {...register('renewalPeriod')}>{PERIODS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</Field>
          {period === 'custom' && <Field label="Period (months)" type="number" min="1" error={errors.customIntervalMonths?.message} {...register('customIntervalMonths')} />}
          <Field label="Renewal amount" inputMode="decimal" required error={errors.amount?.message} {...register('amount')} />
          <Field label="Tax amount (optional)" inputMode="decimal" error={errors.taxAmount?.message} {...register('taxAmount')} />
          <CurrencyField label="Currency" current={initial?.currency} error={errors.currency?.message} {...register('currency')} />
          <Field label="Total renewal amount" readOnly value={total} onChange={() => {}} />
          <Field label="Auto renewal" as="select" hint="A note only. Renewals are always recorded by your team." {...register('autoRenewal', { setValueAs: (v) => v === true || v === 'true' })}>
            <option value="false">No</option><option value="true">Yes</option>
          </Field>
        </div>
      </Card>
      <Card icon="email" title="People and notifications">
        <div className="form-grid">
          <Field label="Internal responsible person" as="select" error={errors.responsibleUserId?.message} {...register('responsibleUserId')}>
            <option value="">Unassigned</option>{lookups.members.map((m) => <option key={m.userId} value={m.userId}>{m.fullName}</option>)}
          </Field>
          <Field label="Client contact person" as="select" hint="Add more contacts on the client's page." {...register('clientContactId')}>
            <option value="">Client's main contact</option>{(contacts.data ?? []).filter((k) => k.isActive).map((k) => <option key={k.id} value={k.id}>{k.name} ({k.email})</option>)}
          </Field>
          <Field className="span-2" label="Client notification emails (optional)" placeholder="billing@client.com, owner@client.com" hint="Added to the client's primary email for this service." error={errors.clientNotificationEmails?.message} {...register('clientNotificationEmails')} />
          <Field className="span-2" label="Internal notification emails (optional)" placeholder="sales@yourcompany.com" hint="Added to your company's own notification addresses and the responsible person." error={errors.internalNotificationEmails?.message} {...register('internalNotificationEmails')} />
          <Field className="span-2" label="Internal notes" as="textarea" error={errors.notes?.message} {...register('notes')} />
        </div>
      </Card>
      <div className="row">
        <Button type="submit" icon={initial ? 'save' : 'add'} loading={isSubmitting}>{initial ? 'Save changes' : 'Add service'}</Button>
        <Button type="button" variant="secondary" icon="close" onClick={() => navigate(-1)}>Cancel</Button>
      </div>
    </form>
  );
}

// ---------------------------------------------------------------- detail
export function ServiceDetailPage() {
  const { serviceId } = useParams();
  const { workspace, can } = useAuth();
  const toast = useToast();
  const [tab, setTab] = useState('details');
  const [modal, setModal] = useState(null);
  const [confirm, setConfirm] = useState(null);
  const [revealed, setRevealed] = useState(null);
  const state = useAsync(() => business.services.get(workspace.id, serviceId), [workspace.id, serviceId]);
  const history = useAsync(() => business.services.history(workspace.id, serviceId), [workspace.id, serviceId]);
  const writable = can('clients.write');
  const reload = () => { state.reload(); history.reload(); };

  const run = async (fn, ok) => { try { await fn(); toast.success(ok); setConfirm(null); reload(); } catch (e) { toast.error(apiError(e).message); setConfirm(null); } };
  const reveal = async () => {
    try { const r = await business.services.reference(workspace.id, serviceId); setRevealed(r.reference ?? '(none)'); setTimeout(() => setRevealed(null), 30000); } catch (e) { toast.error(apiError(e).message); }
  };

  return (
    <Async state={state}>{(s) => {
      const cancelled = s.status === 'cancelled';
      return (
        <>
          <PageHeader icon="services" title={s.name} subtitle={`${s.code} · ${s.clientName}`} actions={(
            <>
              <ServiceStatusBadge status={s.displayStatus} />
              {writable && !cancelled && <Button icon="renew" onClick={() => setModal('renew')}>Renew</Button>}
              {writable && !cancelled && <Button variant="secondary" icon="send" onClick={() => setModal('remind')}>Send reminder</Button>}
              <Link className="btn btn-secondary" to={`${BASE}/invoices?q=${encodeURIComponent(s.name)}`}><Icon name="invoice" />Invoices</Link>
              {writable && !cancelled && <Link className="btn btn-secondary" to={`${BASE}/services/${s.id}/edit`}><Icon name="edit" />Edit</Link>}
              {writable && !cancelled && <Button variant="secondary" icon="deadline" onClick={() => run(() => business.services.setPending(workspace.id, s.id, s.status !== 'renewal_pending'), s.status === 'renewal_pending' ? 'Cleared "renewal pending"' : 'Marked as renewal pending')}>{s.status === 'renewal_pending' ? 'Clear pending' : 'Mark renewal pending'}</Button>}
              {writable && !cancelled && <Button variant="danger" icon="cancel" onClick={() => setConfirm('cancel')}>Cancel service</Button>}
              {writable && cancelled && <Button icon="confirm" onClick={() => run(() => business.services.reactivate(workspace.id, s.id), 'Service reactivated')}>Reactivate</Button>}
            </>
          )} />
          <Card pad={false}>
            <Tabs label="Service sections" value={tab} onChange={setTab} tabs={[{ value: 'details', label: 'Details' }, { value: 'history', label: 'Renewal History' }, { value: 'payments', label: 'Payments' }]} />
            <div className="card-body">
              {tab === 'details' && <Details s={s} canReveal={writable} revealed={revealed} onReveal={reveal} />}
              {tab === 'history' && (
                <Async state={history}>{(h) => (
                  <DataTable caption="Renewal history" rows={h.terms} showId={false}
                    empty={<EmptyState icon="history" title="No renewal history" />}
                    columns={[
                      { key: 'term', header: 'Renewal', render: (t) => (t.termNo === 1 ? 'First' : t.termNo === 2 ? 'Second' : t.termNo === 3 ? 'Third' : `Term ${t.termNo}`) },
                      { key: 'start', header: 'Start date', render: (t) => formatDate(t.periodStart) },
                      { key: 'end', header: 'Expiry date', render: (t) => formatDate(t.periodEnd) },
                      { key: 'amt', header: 'Amount', className: 'num', render: (t) => formatMoney(t.totalAmount, t.currency) },
                      { key: 'paid', header: 'Collected', className: 'num', render: (t) => <>{formatMoney(t.collected, t.currency)}{t.balance > 0 && t.status !== 'cancelled' ? <div className="muted">Balance {formatMoney(t.balance, t.currency)}</div> : null}</> },
                      { key: 'st', header: 'Status', render: (t) => <TermStatusBadge status={t.status} /> },
                      ...(writable ? [{ key: 'act', header: '', render: (t) => (t.status !== 'cancelled' ? <Button size="sm" variant="secondary" icon="payments" onClick={() => setModal({ pay: t })}>Record payment</Button> : null) }] : []),
                    ]} />
                )}</Async>
              )}
              {tab === 'payments' && (
                <Async state={history}>{(h) => (
                  <PaymentsTable state={{ data: { items: h.payments, meta: { page: 1, pageSize: Math.max(h.payments.length, 10), total: h.payments.length, totalPages: 1 } } }}
                    list={{ values: {}, setPage() {}, setPageSize() {}, setSort() {} }} showClient={false} />
                )}</Async>
              )}
            </div>
          </Card>
          {modal === 'renew' && <RenewModal service={s} onClose={() => setModal(null)} onDone={() => { setModal(null); reload(); }} />}
          {modal === 'remind' && <SendReminderModal service={s} onClose={() => setModal(null)} />}
          {modal?.pay && <RecordPaymentModal term={modal.pay} onClose={() => setModal(null)} onDone={() => { setModal(null); reload(); }} />}
          {confirm === 'cancel' && (
            <ConfirmDialog danger title={`Cancel ${s.name}?`} message="The client no longer has this service, so its reminders stop. History and payments are kept, and you can reactivate it later."
              confirmLabel="Cancel service" onConfirm={() => run(() => business.services.cancel(workspace.id, s.id), 'Service cancelled')} onClose={() => setConfirm(null)} />
          )}
        </>
      );
    }}</Async>
  );
}

function Details({ s, canReveal, revealed, onReveal }) {
  const rows = [
    ['Client', <ClientLink key="c" id={s.clientId} name={s.clientName} />], ['Category', s.categoryName], ['Provider', s.provider], ['Domain / website', s.domainName],
    ['Description', s.description],
    ['Account reference', s.hasReference ? (revealed !== null ? <code>{revealed}</code> : canReveal ? <Button size="sm" variant="secondary" icon="view" onClick={onReveal}>Show (logged)</Button> : 'Saved (hidden)') : null],
    ['Purchase date', s.purchaseDate && formatDate(s.purchaseDate)], ['Service start date', formatDate(s.startDate)], ['Current expiry date', `${formatDate(s.expiryDate)} (${s.daysLeft < 0 ? `${-s.daysLeft} days overdue` : s.daysLeft === 0 ? 'today' : `in ${s.daysLeft} days`})`],
    ['Renewal period', s.renewalPeriod === 'custom' ? `Every ${s.customIntervalMonths} months` : periodLabel(s.renewalPeriod)],
    ['Renewal amount', formatMoney(s.amount, s.currency)], ['Tax', Number(s.taxAmount) ? formatMoney(s.taxAmount, s.currency) : null], ['Total renewal amount', formatMoney(s.totalAmount, s.currency)],
    ['Current term', s.currentTermNo && `Term ${s.currentTermNo}: ${formatMoney(s.collected, s.currency)} collected${s.balance > 0 ? `, balance ${formatMoney(s.balance, s.currency)}` : ''}`],
    ['Internal responsible person', s.responsibleName], ['Client contact person', s.contactName],
    ['Client notification emails', s.clientNotificationEmails.join(', ')], ['Internal notification emails', s.internalNotificationEmails.join(', ')],
    ['Auto renewal', s.autoRenewal ? 'Yes (a note only; renewals are recorded by your team)' : 'No'], ['Internal notes', s.notes], ['Last updated', formatDateTime(s.updatedAt)],
  ];
  return <dl className="kv">{rows.filter(([, v]) => v).map(([k, v]) => <Fragment key={k}><dt>{k}</dt><dd>{v}</dd></Fragment>)}</dl>;
}
