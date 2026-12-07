import { TasksPanel } from '../serviceTasks/TasksPanel.jsx';
import { SubscriptionReminders } from '../subscriptionReminders/SubscriptionReminders.jsx';
import { DocumentsPanel } from '../clientDocuments/DocumentsPanel.jsx';
import { RenewalActions } from './RenewalActions.jsx';
import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { business, invoices as invoiceApi, workspaces as wsApi } from '../../api/index.js';
import { apiError } from '../../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { DependentPicker } from '../clients/DependentsPanel.jsx';
import { QuotationsPanel } from '../quotations/QuotationsPanel.jsx';
import { BulkBar } from './BulkBar.jsx';
import { useDebouncedValue, useListParams } from '../../hooks/useListParams.js';
import { Async, Badge, Button, Card, EmptyState, Field, Modal, PageHeader } from '../../components/common/ui.jsx';
import { DataTable } from '../../components/common/DataTable.jsx';
import { useToast } from '../../components/common/Toast.jsx';
import { formatDate, formatMoney, todayISO } from '../../utils/format.js';

const BASE = '/app/business/subscriptions';
const STATUS = {
  draft: ['Draft', 'neutral'], active: ['Active', 'success'], due_soon: ['Due soon', 'warning'], grace: ['Grace', 'warning'],
  expired: ['Expired', 'danger'], renewed: ['Renewed', 'info'], suspended: ['Suspended', 'warning'], cancelled: ['Cancelled', 'neutral'],
};
const CYCLES = [['monthly', 'Monthly'], ['quarterly', 'Quarterly'], ['half_yearly', 'Half-yearly'], ['yearly', 'Yearly'], ['one_time', 'One-time'], ['custom', 'Every N months']];
const cycleLabel = (cycle, months) => (cycle === 'custom' ? `Every ${months} months` : CYCLES.find(([k]) => k === cycle)?.[1]);
const fieldText = (f, value) => {
  if (f.type === 'checkbox') return value ? 'Yes' : 'No';
  if (!value) return '—';
  return f.type === 'date' ? formatDate(value) : value;
};

function StatusBadge({ status }) {
  const [label, tone] = STATUS[status] ?? [status, 'neutral'];
  return <Badge tone={tone}>{label}</Badge>;
}

/** Last day of a term; mirrors the server (which has the final say). */
export function termExpiry(start, months) {
  if (!start || !months) return '';
  const [y, m, d] = start.split('-').map(Number);
  const total = y * 12 + (m - 1) + Number(months);
  const year = Math.floor(total / 12);
  const month = total % 12;
  const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  // the day before the anniversary, or the month's last day when it has no such date
  const end = new Date(Date.UTC(year, month, d > last ? last : d - 1));
  return end.toISOString().slice(0, 10);
}

export function SubscriptionsPage() {
  const { workspace, can } = useAuth();
  const list = useListParams({ filters: ['status'] });
  const [search, setSearch] = useDebouncedValue(list.values.q, (q) => list.set({ q }));
  const state = useAsync(() => business.subscriptions.list(workspace.id, list.query), [workspace.id, list.key]);
  const [selected, setSelected] = useState([]);
  const shown = (state.data?.items ?? []).map((s) => s.id);
  const allShown = shown.length > 0 && shown.every((id) => selected.includes(id));
  const toggle = (ids, on) => setSelected((old) => (on ? [...new Set([...old, ...ids])].slice(0, 100) : old.filter((id) => !ids.includes(id))));

  return (
    <>
      <PageHeader icon="renew" title="Client Subscriptions" subtitle="Which client takes which service, and until when"
        actions={can('clients.write') && <div className="row">{can('clients.import') && <Link className="btn btn-secondary" to={`${BASE}/import`}>Import</Link>}<Link className="btn btn-primary" to={`${BASE}/new`}>Add subscription</Link></div>} />
      <Card pad={false}>
        <div className="filters">
          <Field label="Search" type="search" placeholder="Client, service or code" value={search} onChange={(e) => setSearch(e.target.value)} />
          <Field label="Status" as="select" value={list.values.status} onChange={(e) => list.set({ status: e.target.value })}>
            <option value="">All</option>{Object.entries(STATUS).map(([k, [label]]) => <option key={k} value={k}>{label}</option>)}
          </Field>
        </div>
        <BulkBar ids={selected} onClear={() => setSelected([])} onDone={() => { setSelected([]); state.reload(); }} />
        <DataTable caption="Client subscriptions" rows={state.data?.items} meta={state.data?.meta} loading={state.loading} error={state.error} onRetry={state.reload}
          filtered={!!(list.values.q || list.values.status)} onPage={list.setPage} onPageSize={list.setPageSize}
          empty={<EmptyState icon="renew" title="No subscriptions found" text="Add a service to the catalogue, then subscribe a client to it." />}
          columns={[
            { key: 'pick', header: <input type="checkbox" aria-label="Select all on this page" checked={allShown} onChange={(e) => toggle(shown, e.target.checked)} />,
              render: (s) => <input type="checkbox" aria-label={`Select ${s.clientName}, ${s.serviceName}`} checked={selected.includes(s.id)} onChange={(e) => toggle([s.id], e.target.checked)} /> },
            { key: 'client', header: 'Client', render: (s) => <Link to={`${BASE}/${s.id}`}><strong>{s.clientName}</strong></Link> },
            { key: 'service', header: 'Service', render: (s) => (s.dependentName ? <>{s.serviceName}<div className="muted">For {s.dependentName}</div></> : s.serviceName) },
            { key: 'amount', header: 'Amount per bill', className: 'num', render: (s) => formatMoney(s.totalAmount, s.currency) },
            { key: 'cycle', header: 'Billing', render: (s) => cycleLabel(s.billingCycle, s.cycleMonths) },
            { key: 'start', header: 'Start', render: (s) => formatDate(s.startDate) },
            { key: 'end', header: 'Expiry', render: (s) => (s.expiryDate ? formatDate(s.expiryDate) : 'Open-ended') },
            { key: 'status', header: 'Status', render: (s) => <StatusBadge status={s.status} /> },
          ]} />
      </Card>
    </>
  );
}

export function SubscriptionDetailPage() {
  const { subscriptionId } = useParams();
  const { workspace, can } = useAuth();
  const toast = useToast();
  const state = useAsync(async () => {
    const [subscription, schedule] = await Promise.all([
      business.subscriptions.get(workspace.id, subscriptionId), business.subscriptions.schedule(workspace.id, subscriptionId),
    ]);
    return { ...subscription, schedule };
  }, [workspace.id, subscriptionId]);
  const [cancelling, setCancelling] = useState(null);

  const run = async (fn, message) => {
    try { await fn(); toast.success(message); state.reload(); return true; } catch (e) { toast.error(apiError(e).message); return false; }
  };

  return (
    <Async state={state}>{(s) => {
      const editable = can('clients.write') && s.status !== 'cancelled' && !s.cancelDate;
      const rows = [
        ['Status', <StatusBadge status={s.status} />],
        ['Client', s.clientName],
        ...(s.dependentName ? [['For', s.dependentName]] : []),
        ['Service', `${s.serviceName} (${s.serviceCode})`],
        ['Start date', formatDate(s.startDate)],
        ['Expiry date', s.expiryDate ? formatDate(s.expiryDate) : 'Open-ended'],
        ...(s.expiryReason ? [['Why the expiry was changed', s.expiryReason]] : []),
        ['Billing', `${cycleLabel(s.billingCycle, s.cycleMonths)}, ${s.billingMode === 'advance' ? 'in advance' : 'in arrears'}`],
        ['First invoice date', formatDate(s.firstInvoiceDate)],
        ['Quantity and unit price', `${Number(s.quantity)} x ${formatMoney(s.unitPrice, s.currency)}`],
        ['Discount', formatMoney(s.discountAmount, s.currency)],
        ['Tax', `${formatMoney(s.taxAmount, s.currency)} (${Number(s.taxRate)}%)`],
        ['Total per bill', <strong>{formatMoney(s.totalAmount, s.currency)}</strong>],
        ['Auto-renew', s.autoRenew ? 'Yes' : 'No'],
        ...(s.renewedFromId ? [['Renewal of', <Link to={`${BASE}/${s.renewedFromId}`}>SUB-{String(s.renewedFromNumber).padStart(4, '0')}</Link>]] : []),
        ...(s.renewedToId ? [['Renewed as', <Link to={`${BASE}/${s.renewedToId}`}>SUB-{String(s.renewedToNumber).padStart(4, '0')}</Link>]] : []),
        ...(s.suspendedFrom ? [['Suspended since', `${formatDate(s.suspendedFrom)}: ${s.suspendReason}`]] : []),
        ['Assigned staff', s.assignedName ?? 'Unassigned'],
        ...(s.remindersPaused ? [['Automatic reminders', 'Paused for the client']] : []),
        ['Notes', s.notes ?? '—'],
        ...(s.cancelDate ? [['Cancellation', `${formatDate(s.cancelDate)}: ${s.cancelReason}`]] : []),
      ];
      return (
        <>
          <PageHeader icon="renew" title={`${s.clientName}: ${s.serviceName}`}
            actions={editable && (
              <div className="row">
                <RenewalActions subscription={s} reload={state.reload} />
                {s.status === 'draft' && <Button icon="confirm" onClick={() => run(() => business.subscriptions.activate(workspace.id, s.id), 'Subscription activated')}>Activate</Button>}
                <Link className="btn btn-secondary" to={`${BASE}/${s.id}/edit`}>Edit</Link>
                <Button variant="secondary" icon="cancel" onClick={() => setCancelling({ reason: '', effectiveDate: todayISO(workspace.timezone) })}>Cancel subscription</Button>
              </div>
            )} />
          <Card icon="services" title="Subscription">
            <dl className="kv">{rows.map(([k, v]) => <div key={k} style={{ display: 'contents' }}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
          </Card>
          {s.fields.length > 0 && (
            <Card icon="edit" title="Service details">
              <dl className="kv">{s.fields.map((f) => <div key={f.label} style={{ display: 'contents' }}><dt>{f.label}</dt><dd>{fieldText(f, s.details[f.label])}</dd></div>)}</dl>
            </Card>
          )}
          {can('invoices.read') && <QuotationsPanel subscription={s} onRenewed={state.reload} />}
          <SubscriptionReminders subscriptionId={subscriptionId} />
          <DocumentsPanel clientId={s.clientId} subscriptionId={subscriptionId} />
          {can('tasks.read') && <TasksPanel subscriptionId={subscriptionId} status={s.status} />}
          <BillingSchedule subscription={s} />
          {cancelling && (
            <Modal title="Cancel subscription" onClose={() => setCancelling(null)} footer={(
              <>
                <Button variant="secondary" onClick={() => setCancelling(null)}>Keep it</Button>
                <Button variant="danger" icon="cancel" disabled={!cancelling.reason.trim()}
                  onClick={async () => { if (await run(() => business.subscriptions.cancel(workspace.id, s.id, cancelling), 'Cancellation saved')) setCancelling(null); }}>Confirm cancellation</Button>
              </>
            )}>
              <Field label="Reason" required value={cancelling.reason} maxLength={500} onChange={(e) => setCancelling({ ...cancelling, reason: e.target.value })} />
              {s.status !== 'draft' && <Field label="Effective date" type="date" value={cancelling.effectiveDate} onChange={(e) => setCancelling({ ...cancelling, effectiveDate: e.target.value })} />}
            </Modal>
          )}
        </>
      );
    }}</Async>
  );
}

const ROW_STATUS = { scheduled: ['Scheduled', 'info'], invoiced: ['Invoiced', 'warning'], paid: ['Paid', 'success'], void: ['Void', 'neutral'] };

function BillingSchedule({ subscription }) {
  const { workspace, can } = useAuth();
  const navigate = useNavigate();
  const toast = useToast();
  const [busy, setBusy] = useState('');
  const rows = subscription.schedule;
  const createInvoice = async (row) => {
    setBusy(row.id);
    try {
      const invoice = await invoiceApi.fromBillingRow(workspace.id, row.id);
      toast.success('Draft invoice created');
      navigate(`/app/business/invoices/${invoice.id}`);
    } catch (e) {
      toast.error(apiError(e).message);
      setBusy('');
    }
  };
  // added in cents so that many small amounts do not drift
  const total = rows.filter((r) => r.status !== 'void').reduce((sum, r) => sum + Math.round(Number(r.amount) * 100), 0) / 100;
  return (
    <Card icon="calendar" title="Billing schedule" pad={false}>
      <DataTable caption="Billing schedule" rows={rows} showId={false}
        empty={<EmptyState icon="calendar" title="No billing rows" text={subscription.status === 'draft' ? 'The schedule is created when the subscription is activated.' : 'No schedule has been created for this subscription.'} />}
        columns={[
          { key: 'no', header: 'No.', render: (r) => r.periodNo },
          { key: 'period', header: 'Period', render: (r) => `${formatDate(r.periodStart)} - ${r.periodEnd ? formatDate(r.periodEnd) : 'open'}` },
          { key: 'invoice', header: 'Invoice date', render: (r) => formatDate(r.invoiceDate) },
          { key: 'due', header: 'Due date', render: (r) => formatDate(r.dueDate) },
          { key: 'amount', header: 'Amount', className: 'num', render: (r) => formatMoney(r.amount, r.currency) },
          { key: 'status', header: 'Status', render: (r) => { const [label, tone] = ROW_STATUS[r.status]; return <Badge tone={tone}>{label}</Badge>; } },
          { key: 'inv', header: 'Invoice', render: (r) => {
            if (r.invoiceId) return <Link to={`/app/business/invoices/${r.invoiceId}`}>{r.invoiceNumber ?? 'Draft'}</Link>;
            if (r.status !== 'scheduled' || !can('invoices.write')) return null;
            return <Button size="sm" variant="secondary" icon="invoice" loading={busy === r.id} disabled={!!busy} onClick={() => createInvoice(r)}>Create invoice</Button>;
          } },
        ]} />
      {rows.length > 0 && (
        <p style={{ padding: '0 1rem 1rem' }}>
          <strong>{subscription.expiryDate ? 'Total for the term' : 'Total of the rows shown'}: {formatMoney(total.toFixed(2), subscription.currency)}</strong>
        </p>
      )}
    </Card>
  );
}

export function SubscriptionFormPage() {
  const { subscriptionId } = useParams();
  const { workspace } = useAuth();
  const wid = workspace.id;
  const state = useAsync(async () => {
    const [subscription, clients, services, members] = await Promise.all([
      subscriptionId ? business.subscriptions.get(wid, subscriptionId) : null,
      business.clients.options(wid), business.catalogue.options(wid), wsApi.members(wid),
    ]);
    return { subscription, clients, services, members };
  }, [wid, subscriptionId]);
  return (
    <>
      <PageHeader icon={subscriptionId ? 'edit' : 'add'} title={subscriptionId ? 'Edit subscription' : 'Add subscription'} />
      <Async state={state}>{(data) => <SubscriptionForm {...data} />}</Async>
    </>
  );
}

const fromSubscription = (s) => ({
  clientId: s.clientId, serviceId: s.serviceId, details: s.details, quantity: String(Number(s.quantity)), unitPrice: s.unitPrice,
  discountType: s.discountType, discountValue: s.discountValue, taxRate: s.taxRate, startDate: s.startDate,
  expiryDate: s.expiryReason ? s.expiryDate : '', expiryReason: s.expiryReason ?? '', billingCycle: s.billingCycle,
  cycleMonths: s.cycleMonths ? String(s.cycleMonths) : '', firstInvoiceDate: s.firstInvoiceDate, autoRenew: s.autoRenew,
  assignedUserId: s.assignedUserId ?? '', notes: s.notes ?? '', dependentId: s.dependentId ?? '',
});

function SubscriptionForm({ subscription, clients, services, members }) {
  const { workspace } = useAuth();
  const navigate = useNavigate();
  const toast = useToast();
  const [v, setV] = useState(() => (subscription ? fromSubscription(subscription) : {
    clientId: '', serviceId: '', details: {}, quantity: '1', unitPrice: '', discountType: 'amount', discountValue: '0', taxRate: '0',
    startDate: todayISO(workspace.timezone), expiryDate: '', expiryReason: '', billingCycle: 'monthly', cycleMonths: '',
    firstInvoiceDate: '', autoRenew: false, assignedUserId: '', notes: '', dependentId: '',
  }));
  const [service, setService] = useState(null);
  const [errors, setErrors] = useState({});
  const [serverError, setServerError] = useState('');
  const [saving, setSaving] = useState(false);

  const set = (patch) => setV((old) => ({ ...old, ...patch }));
  const bind = (name) => ({ value: v[name], error: errors[name], onChange: (e) => set({ [name]: e.target.value }) });

  // a new subscription takes its defaults and detail fields from the chosen service
  useEffect(() => {
    let current = true;
    setService(null);
    if (!subscription && v.serviceId) {
      business.catalogue.get(workspace.id, v.serviceId).then((s) => {
        if (!current) return;
        setService(s);
        set({ unitPrice: s.defaultPrice, billingCycle: s.billingCycle, cycleMonths: s.cycleMonths ? String(s.cycleMonths) : '', details: {}, taxRate: '0' });
      }).catch((e) => current && setServerError(apiError(e).message));
    }
    return () => { current = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [v.serviceId]);

  const fields = subscription?.fields ?? service?.fields ?? [];
  const termMonths = subscription ? subscription.termMonths : service?.termMonths;
  const taxable = subscription ? subscription.taxable : !!service?.taxApplicable;
  const currency = subscription?.currency ?? service?.currency ?? workspace.defaultCurrency;
  const calculated = termExpiry(v.startDate, termMonths);
  const gross = Number(v.quantity || 0) * Number(v.unitPrice || 0);
  const discount = v.discountType === 'percent' ? (gross * Number(v.discountValue || 0)) / 100 : Number(v.discountValue || 0);
  const total = Math.max(0, gross - discount) * (1 + (taxable ? Number(v.taxRate || 0) : 0) / 100);

  const submit = async (activate) => {
    setServerError('');
    const missing = {};
    if (!v.clientId) missing.clientId = 'Choose a client';
    if (!v.serviceId) missing.serviceId = 'Choose a service';
    if (!v.startDate) missing.startDate = 'Enter the start date';
    setErrors(missing);
    if (Object.keys(missing).length) return;
    const body = {
      details: v.details, quantity: v.quantity || '1', unitPrice: v.unitPrice === '' ? null : v.unitPrice, discountType: v.discountType,
      discountValue: v.discountValue || '0', taxRate: v.taxRate || '0', startDate: v.startDate, expiryDate: v.expiryDate || null,
      expiryReason: v.expiryReason || null, billingCycle: v.billingCycle, cycleMonths: v.billingCycle === 'custom' ? Number(v.cycleMonths) || null : null,
      firstInvoiceDate: v.firstInvoiceDate || null, autoRenew: v.autoRenew, assignedUserId: v.assignedUserId || null, notes: v.notes || null,
      ...(v.dependentId ? { dependentId: v.dependentId } : {}),
    };
    setSaving(true);
    try {
      const saved = subscription
        ? await business.subscriptions.update(workspace.id, subscription.id, body)
        : await business.subscriptions.create(workspace.id, { ...body, clientId: v.clientId, serviceId: v.serviceId, activate });
      toast.success(subscription ? 'Subscription updated' : activate ? 'Subscription activated' : 'Draft saved');
      navigate(`${BASE}/${saved.id}`);
    } catch (e) {
      const err = apiError(e);
      setErrors(err.fields ?? {});
      setServerError(err.message);
      setSaving(false);
    }
  };

  const setDetail = (label, value) => set({ details: { ...v.details, [label]: value } });

  return (
    <form onSubmit={(e) => { e.preventDefault(); submit(false); }} noValidate>
      {serverError && <div className="form-error" role="alert" style={{ marginBottom: '1rem' }}>{serverError}</div>}
      <Card icon="clients" title="Client and service">
        <div className="form-grid">
          <Field label="Client" as="select" required disabled={!!subscription} value={v.clientId} error={errors.clientId} onChange={(e) => set({ clientId: e.target.value, dependentId: '' })}>
            <option value="">Choose a client</option>
            {clients.filter((c) => c.status === 'active' || c.id === v.clientId).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </Field>
          <Field label="Service" as="select" required disabled={!!subscription} {...bind('serviceId')}>
            <option value="">Choose a service</option>
            {subscription && !services.some((s) => s.id === subscription.serviceId) && <option value={subscription.serviceId}>{subscription.serviceName}</option>}
            {services.map((s) => <option key={s.id} value={s.id}>{s.name} ({s.code})</option>)}
          </Field>
          <DependentPicker clientId={v.clientId} error={errors.dependentId} value={v.dependentId} onChange={(dependentId) => set({ dependentId })} />
          <Field label="Assigned staff" as="select" {...bind('assignedUserId')}>
            <option value="">Unassigned</option>{members.map((m) => <option key={m.userId} value={m.userId}>{m.fullName}</option>)}
          </Field>
        </div>
      </Card>
      {fields.length > 0 && (
        <Card icon="edit" title="Service details">
          <div className="form-grid">
            {fields.map((f) => {
              const error = errors[`details.${f.label}`];
              if (f.type === 'checkbox') {
                return <label className="checkbox" key={f.label}><input type="checkbox" checked={v.details[f.label] === true} onChange={(e) => setDetail(f.label, e.target.checked)} /> {f.label}</label>;
              }
              const common = { label: f.label, required: f.required, error, value: v.details[f.label] ?? '', onChange: (e) => setDetail(f.label, e.target.value) };
              if (f.type === 'dropdown') return <Field key={f.label} as="select" {...common}><option value="">Choose</option>{f.options.map((o) => <option key={o} value={o}>{o}</option>)}</Field>;
              return <Field key={f.label} type={f.type === 'date' ? 'date' : 'text'} inputMode={f.type === 'number' ? 'decimal' : undefined} {...common} />;
            })}
          </div>
        </Card>
      )}
      <Card icon="payments" title="Price">
        <div className="form-grid">
          <Field label="Quantity" inputMode="decimal" {...bind('quantity')} />
          <Field label={`Unit price (${currency})`} inputMode="decimal" {...bind('unitPrice')} />
          <Field label="Discount type" as="select" {...bind('discountType')}><option value="amount">Amount</option><option value="percent">Percent</option></Field>
          <Field label="Discount" inputMode="decimal" {...bind('discountValue')} />
          {taxable && <Field label="Tax rate (%)" inputMode="decimal" {...bind('taxRate')} />}
        </div>
        <p><strong>Total per bill: {formatMoney(total.toFixed(2), currency)}</strong></p>
      </Card>
      <Card icon="calendar" title="Term and billing">
        <div className="form-grid">
          <Field label="Start date" type="date" required {...bind('startDate')} onChange={(e) => set({ startDate: e.target.value, firstInvoiceDate: '' })} />
          <Field label="Expiry date" type="date" {...bind('expiryDate')}
            hint={calculated ? `Leave empty to use ${formatDate(calculated)} (${termMonths} months)` : 'Leave empty for open-ended'} />
          {v.expiryDate && v.expiryDate !== calculated && <Field className="span-2" label="Why is the expiry date different?" required maxLength={500} {...bind('expiryReason')} />}
          <Field label="Billing cycle" as="select" {...bind('billingCycle')}>{CYCLES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</Field>
          {v.billingCycle === 'custom' && <Field label="Months between bills" type="number" min="1" {...bind('cycleMonths')} />}
          <Field label="First invoice date" type="date" hint="Leave empty to calculate it from the service" {...bind('firstInvoiceDate')} />
          <label className="checkbox span-2"><input type="checkbox" checked={v.autoRenew} onChange={(e) => set({ autoRenew: e.target.checked })} /> Auto-renew: start the next term automatically on the expiry date</label>
          <Field className="span-2" label="Internal notes" as="textarea" {...bind('notes')} />
        </div>
      </Card>
      <div className="row">
        {subscription ? <Button type="submit" icon="save" loading={saving}>Save changes</Button> : (
          <>
            <Button type="button" icon="confirm" loading={saving} onClick={() => submit(true)}>Activate subscription</Button>
            <Button type="submit" variant="secondary" icon="save" disabled={saving}>Save as draft</Button>
          </>
        )}
        <Link className="btn btn-secondary" to={subscription ? `${BASE}/${subscription.id}` : BASE}>Back</Link>
      </div>
    </form>
  );
}
