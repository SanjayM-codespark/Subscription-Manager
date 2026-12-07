import { ClientMoney } from '../clientMoney/ClientMoney.jsx';
import { DependentsPanel } from './DependentsPanel.jsx';
import { PortalAccess } from '../portal/PortalAccess.jsx';
import { SHOW_OLD_SCREENS } from '../../utils/oldScreens.js';
import { ClientDetailsFields, ClientFieldsModal, detailRows, detailsBody, detailsFrom } from './ClientDetails.jsx';
import { DocumentsPanel } from '../clientDocuments/DocumentsPanel.jsx';
import { Fragment, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { business, workspaces } from '../../api/index.js';
import { apiError } from '../../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { useDebouncedValue, useListParams } from '../../hooks/useListParams.js';
import { Async, Badge, Button, Card, ConfirmDialog, EmptyState, Field, Modal, PageHeader } from '../../components/common/ui.jsx';
import { DataTable } from '../../components/common/DataTable.jsx';
import { Icon } from '../../components/common/Icon.jsx';
import { useToast } from '../../components/common/Toast.jsx';
import { formatDate, formatDateTime, formatMoney, moneyList, periodLabel, roleLabel } from '../../utils/format.js';
import { BASE, ClientLink, PaymentStatusBadge, ServiceLink, ServiceStatusBadge, Tabs, TermStatusBadge } from './shared.jsx';

const STATUS_TONE = { active: 'success', inactive: 'neutral' };

// ------------------------------------------------------------------ list
export function ClientsPage() {
  const { workspace, can } = useAuth();
  const list = useListParams({ filters: ['status'], defaults: { sort: 'name', order: 'asc' } });
  const f = list.values;
  const [search, setSearch] = useDebouncedValue(f.q, (q) => list.set({ q }));
  const state = useAsync(() => business.clients.list(workspace.id, list.query), [workspace.id, list.key]);
  const writable = can('clients.write');
  const [fieldsOpen, setFieldsOpen] = useState(false);
  const filtered = !!(f.q || f.status);
  const add = writable && <Link to={`${BASE}/clients/new`} className="btn btn-primary"><Icon name="add" />Add client</Link>;
  return (
    <>
      <PageHeader icon="clients" title="Clients" subtitle="The companies you sell services to"
        actions={writable && <div className="row">{can('clients.manage') && <Button variant="secondary" icon="settings" onClick={() => setFieldsOpen(true)}>Client fields</Button>}{can('clients.import') && <Link to={`${BASE}/clients/import`} className="btn btn-secondary"><Icon name="upload" />Import / Export</Link>}{add}</div>} />
      {fieldsOpen && <ClientFieldsModal onClose={() => setFieldsOpen(false)} />}
      <Card pad={false}>
        <div className="filters">
          <Field label={<><Icon name="search" /> Search</>} type="search" placeholder="Company, contact, email, phone, industry or tag" value={search} onChange={(e) => setSearch(e.target.value)} />
          <Field label="Status" as="select" value={f.status} onChange={(e) => list.set({ status: e.target.value })}>
            <option value="">All</option><option value="active">Active</option><option value="inactive">Inactive</option>
          </Field>
        </div>
        <DataTable caption="Clients" rows={state.data?.items} meta={state.data?.meta} loading={state.loading} error={state.error} onRetry={state.reload}
          filtered={filtered} onPage={list.setPage} onPageSize={list.setPageSize} sort={f.sort} order={f.order} onSort={list.setSort}
          empty={<EmptyState icon="clients" title="No clients found" text={filtered ? 'Adjust the filters, or clear the search.' : 'Add your first client, then subscribe them to a service.'} action={add} />}
          columns={[
            { key: 'name', header: 'Client', sortKey: 'name', render: (c) => <><ClientLink id={c.id} name={<strong>{c.companyName}</strong>} /><div className="muted">{c.code}</div></> },
            { key: 'contact', header: 'Contact', render: (c) => <>{c.contactPerson}<div className="muted">{c.primaryEmail}</div></> },
            { key: 'phone', header: 'Phone', render: (c) => c.phone },
            SHOW_OLD_SCREENS && { key: 'svc', header: 'Services', sortKey: 'services', className: 'num', render: (c) => `${c.activeServices} active / ${c.services}` },
            SHOW_OLD_SCREENS && { key: 'next', header: 'Next expiry', sortKey: 'expiry', render: (c) => formatDate(c.nextExpiry) },
            SHOW_OLD_SCREENS && { key: 'over', header: 'Overdue', render: (c) => (c.overdue ? <Badge tone="danger" icon="error">{c.overdue}</Badge> : <span className="muted">0</span>) },
            { key: 'st', header: 'Status', render: (c) => <Badge tone={STATUS_TONE[c.status]}>{c.status === 'active' ? 'Active' : 'Inactive'}</Badge> },
            SHOW_OLD_SCREENS && can('legacy.read') && { key: 'dash', header: 'Dashboard', render: (c) => <Link to={`${BASE}/clients/${c.id}/dashboard`} className="btn btn-secondary btn-sm" aria-label={`View ${c.companyName} dashboard`}><Icon name="dashboard" />View</Link> },
          ].filter(Boolean)} />
      </Card>
    </>
  );
}

// ------------------------------------------------------------------ form
const opt = (max) => z.string().trim().max(max).optional();
const schema = z.object({
  companyName: z.string().trim().min(1, 'Enter the company name').max(200),
  logoUrl: z.string().trim().url('Enter a full link starting with https://').max(2048, 'The link is too long (2048 characters at most)').refine((u) => /^https?:\/\//i.test(u), 'Use a link starting with http:// or https://').or(z.literal('')).optional(),
  contactPerson: z.string().trim().min(1, 'Enter the contact person').max(200),
  primaryEmail: z.string().trim().email('Enter a valid email'),
  secondaryEmail: z.string().trim().email('Enter a valid email').or(z.literal('')).optional(),
  phone: z.string().trim().regex(/^\+?[0-9][0-9 ()-]{5,18}[0-9]$/, 'Enter a valid phone number, for example +91 98765 43210'),
  altPhone: z.string().trim().regex(/^\+?[0-9][0-9 ()-]{5,18}[0-9]$/, 'Enter a valid phone number').or(z.literal('')).optional(),
  address: opt(500), city: opt(100), state: opt(100), country: opt(100), gstNumber: opt(30),
  websiteUrl: z.string().trim().url('Enter a full link starting with https://').max(2048, 'The link is too long (2048 characters at most)').or(z.literal('')).optional(),
  status: z.enum(['active', 'inactive']),
  notes: opt(4000),
});
const blank = { companyName: '', logoUrl: '', contactPerson: '', primaryEmail: '', secondaryEmail: '', phone: '', altPhone: '', address: '', city: '', state: '', country: '', gstNumber: '', websiteUrl: '', status: 'active', notes: '' };
const toBody = (v) => Object.fromEntries(Object.entries(v).map(([k, x]) => [k, x === '' ? null : x]));

export function ClientFormPage() {
  const { clientId } = useParams();
  const { workspace } = useAuth();
  const existing = useAsync(() => (clientId ? business.clients.get(workspace.id, clientId) : Promise.resolve(null)), [workspace.id, clientId]);
  return (
    <>
      <PageHeader icon={clientId ? 'edit' : 'add'} title={clientId ? 'Edit client' : 'Add client'} />
      <Async state={existing}>{(c) => <ClientForm initial={c} />}</Async>
    </>
  );
}

function ClientForm({ initial }) {
  const { workspace, can } = useAuth();
  const assigns = can('clients.assign');
  const people = useAsync(() => (assigns ? workspaces.members(workspace.id) : Promise.resolve([])), [workspace.id, assigns]);
  const [assignee, setAssignee] = useState(initial?.assignedUserId ?? '');
  const [welcome, setWelcome] = useState(''); // '' follows the company setting
  const [details, setDetails] = useState(() => detailsFrom(initial));
  const navigate = useNavigate();
  const toast = useToast();
  const [serverError, setServerError] = useState('');
  const { register, handleSubmit, setError, formState: { errors, isSubmitting } } = useForm({
    resolver: zodResolver(schema),
    defaultValues: initial ? Object.fromEntries(Object.keys(blank).map((k) => [k, initial[k] ?? ''])) : blank,
  });
  const submit = async (v) => {
    setServerError('');
    try {
      const body = { ...toBody(v), ...(assigns && (initial || assignee) ? { assignedUserId: assignee || null } : {}), ...(!initial && welcome ? { sendWelcome: welcome === 'yes' } : {}), ...detailsBody(details, !!initial) };
      const saved = initial ? await business.clients.update(workspace.id, initial.id, body) : await business.clients.create(workspace.id, body);
      toast.success(initial ? 'Client updated' : 'Client added');
      navigate(`${BASE}/clients/${saved.id}`);
    } catch (e) {
      const err = apiError(e);
      for (const [field, message] of Object.entries(err.fields)) if (field !== '_') setError(field, { message });
      setServerError(err.message);
    }
  };
  return (
    <form onSubmit={handleSubmit(submit)} noValidate>
      {serverError && <div className="form-error" role="alert" style={{ marginBottom: '1rem' }}>{serverError}</div>}
      <Card icon="company" title="Company">
        <div className="form-grid">
          <Field className="span-2" label="Company name" required error={errors.companyName?.message} {...register('companyName')} />
          <Field label="Website" placeholder="https://" error={errors.websiteUrl?.message} {...register('websiteUrl')} />
          <Field label="Logo link (optional)" placeholder="https://" error={errors.logoUrl?.message} {...register('logoUrl')} />
          <Field label="GST number (optional)" error={errors.gstNumber?.message} {...register('gstNumber')} />
          <Field label="Status" as="select" {...register('status')}><option value="active">Active</option><option value="inactive">Inactive</option></Field>
          {!initial && (
            <Field label="Welcome email" as="select" value={welcome} onChange={(e) => setWelcome(e.target.value)}>
              <option value="">Company setting</option>
              <option value="yes">Send it</option>
              <option value="no">Do not send</option>
            </Field>
          )}
          {assigns && (
            <Field label="Assigned staff" as="select" value={assignee} onChange={(e) => setAssignee(e.target.value)} hint="Staff see only the clients and subscriptions assigned to them.">
              <option value="">No one</option>
              {(people.data ?? []).map((m) => <option key={m.userId} value={m.userId}>{m.fullName} ({roleLabel(m.role)})</option>)}
            </Field>
          )}
        </div>
      </Card>
      <Card icon="email" title="Contact">
        <div className="form-grid">
          <Field label="Contact person" required error={errors.contactPerson?.message} {...register('contactPerson')} />
          <Field label="Primary email" type="email" required error={errors.primaryEmail?.message} hint="Renewal reminders for this client are sent here." {...register('primaryEmail')} />
          <Field label="Secondary email (optional)" type="email" error={errors.secondaryEmail?.message} {...register('secondaryEmail')} />
          <Field label="Phone number" required error={errors.phone?.message} {...register('phone')} />
          <Field label="Alternative phone (optional)" error={errors.altPhone?.message} {...register('altPhone')} />
        </div>
      </Card>
      <ClientDetailsFields value={details} onChange={setDetails} />
      <Card icon="home" title="Address">
        <div className="form-grid">
          <Field className="span-2" label="Company address" as="textarea" error={errors.address?.message} {...register('address')} />
          <Field label="City" error={errors.city?.message} {...register('city')} />
          <Field label="State" error={errors.state?.message} {...register('state')} />
          <Field label="Country" error={errors.country?.message} {...register('country')} />
        </div>
      </Card>
      <Card icon="audit" title="Internal notes">
        <Field label="Notes (only your team sees these)" as="textarea" error={errors.notes?.message} {...register('notes')} />
      </Card>
      <div className="row">
        <Button type="submit" icon={initial ? 'save' : 'add'} loading={isSubmitting}>{initial ? 'Save changes' : 'Add client'}</Button>
        <Button type="button" variant="secondary" icon="close" onClick={() => navigate(-1)}>Cancel</Button>
      </div>
    </form>
  );
}

// --------------------------------------------------------------- profile
const TABS = [
  { value: 'overview', label: 'Overview' }, { value: 'services', label: 'Services and Renewals' }, { value: 'history', label: 'Renewal History' },
  { value: 'payments', label: 'Payment History' }, { value: 'dependents', label: 'Dependents' }, { value: 'documents', label: 'Documents' }, { value: 'money', label: 'Statement and Deposits' }, { value: 'portal', label: 'Client portal' }, { value: 'notes', label: 'Notes' },
];

export function ClientProfilePage() {
  const { clientId } = useParams();
  const { workspace, can } = useAuth();
  const toast = useToast();
  const [tab, setTab] = useState('overview');
  const [confirm, setConfirm] = useState(false);
  const state = useAsync(() => business.clients.get(workspace.id, clientId), [workspace.id, clientId]);
  const writable = can('clients.write');

  const toggle = async (c) => {
    try {
      await business.clients.update(workspace.id, c.id, { status: c.status === 'active' ? 'inactive' : 'active' });
      toast.success(c.status === 'active' ? 'Client deactivated. Its reminders are paused.' : 'Client activated');
      setConfirm(false); state.reload();
    } catch (e) { toast.error(apiError(e).message); }
  };

  return (
    <Async state={state}>{(c) => (
      <>
        <PageHeader icon="company" title={c.companyName} subtitle={`${c.code} · ${c.city ? `${c.city}, ` : ''}${c.country ?? ''}`.replace(/[ ,·]+$/, '')}
          actions={(
            <>
              <Badge tone={STATUS_TONE[c.status]}>{c.status === 'active' ? 'Active' : 'Inactive'}</Badge>
              {writable && <Link className="btn btn-secondary" to={`${BASE}/clients/${c.id}/edit`}><Icon name="edit" />Edit</Link>}
              {writable && <Button variant="secondary" icon={c.status === 'active' ? 'cancel' : 'confirm'} onClick={() => setConfirm(true)}>{c.status === 'active' ? 'Deactivate' : 'Activate'}</Button>}
              {SHOW_OLD_SCREENS && can('legacy.write') && c.status === 'active' && <Link className="btn btn-primary" to={`${BASE}/services/new?clientId=${c.id}`}><Icon name="add" />Add service</Link>}
            </>
          )} />
        <Card pad={false}>
          <Tabs label="Client sections" tabs={TABS.filter((t) => ((SHOW_OLD_SCREENS && can('legacy.read')) || !['services', 'history', 'payments'].includes(t.value)) && (t.value !== 'money' || can('invoices.read')) && (t.value !== 'portal' || writable))} value={tab} onChange={setTab} />
          <div className="card-body">
            {tab === 'overview' && <Overview c={c} reload={state.reload} writable={writable} />}
            {tab === 'services' && <ClientServices c={c} />}
            {tab === 'history' && <ClientHistory c={c} />}
            {tab === 'payments' && <ClientPayments c={c} />}
            {tab === 'dependents' && <DependentsPanel clientId={c.id} writable={writable} />}
            {tab === 'documents' && <DocumentsPanel clientId={c.id} />}
            {tab === 'money' && <ClientMoney clientId={c.id} />}
            {tab === 'portal' && <PortalAccess clientId={c.id} />}
            {tab === 'notes' && <ClientNotes c={c} reload={state.reload} writable={writable} />}
          </div>
        </Card>
        {confirm && (
          <ConfirmDialog danger={c.status === 'active'} title={`${c.status === 'active' ? 'Deactivate' : 'Activate'} ${c.companyName}?`}
            message={c.status === 'active' ? 'Reminders for this client stop and no new services can be added. Nothing is deleted.' : 'Reminders for this client resume.'}
            confirmLabel={c.status === 'active' ? 'Deactivate' : 'Activate'} onConfirm={() => toggle(c)} onClose={() => setConfirm(false)} />
        )}
      </>
    )}</Async>
  );
}

function Overview({ c, reload, writable }) {
  const { can } = useAuth();
  const s = c.summary;
  const dl = (rows) => <dl className="kv">{rows.filter(([, v]) => v).map(([k, v]) => <Fragment key={k}><dt>{k}</dt><dd>{v}</dd></Fragment>)}</dl>;
  return (
    <div className="stack">
      {SHOW_OLD_SCREENS && can('legacy.read') && <div className="stats">
        <div className="stat"><div className="stat-head"><Icon name="services" /><div className="label">Purchased services</div></div><div className="value">{s.totalServices}</div></div>
        <div className="stat"><div className="stat-head"><Icon name="success" /><div className="label">Active services</div></div><div className="value">{s.activeServices}</div></div>
        <div className="stat"><div className="stat-head"><Icon name="deadline" /><div className="label">Upcoming renewals</div></div><div className="value">{s.upcomingRenewals}</div></div>
        <div className="stat"><div className="stat-head"><Icon name="warning" /><div className="label">Overdue renewals</div></div><div className="value">{s.overdueRenewals}</div></div>
        <div className="stat"><div className="stat-head"><Icon name="renew" /><div className="label">Completed renewals</div></div><div className="value">{s.completedRenewals}</div></div>
        <div className="stat"><div className="stat-head"><Icon name="price" /><div className="label">Total renewal amount</div></div><div className="value-sm">{moneyList(s.renewalAmount)}</div></div>
      </div>}
      <div className="grid grid-2">
        <Card icon="info" title="Client information">
          {dl([
            ['Assigned to', c.assignedName], ['Contact person', c.contactPerson], ['Primary email', c.primaryEmail], ['Secondary email', c.secondaryEmail], ['Phone', c.phone], ['Alternative phone', c.altPhone],
            ['Address', [c.address, c.city, c.state, c.country].filter(Boolean).join(', ')], ['GST number', c.gstNumber], ...detailRows(c),
            ['Website', c.websiteUrl && <a href={c.websiteUrl} target="_blank" rel="noreferrer">{c.websiteUrl}</a>], ['Created', formatDateTime(c.createdAt)], ['Last updated', formatDateTime(c.updatedAt)],
          ])}
        </Card>
        <div>
          <Contacts c={c} writable={writable} />
          <Consent c={c} reload={reload} writable={writable} />
        </div>
      </div>
    </div>
  );
}

function Contacts({ c, writable }) {
  const { workspace } = useAuth();
  const toast = useToast();
  const state = useAsync(() => business.clients.contacts(workspace.id, c.id), [workspace.id, c.id]);
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState({ name: '', email: '', phone: '', jobTitle: '' });
  const [error, setError] = useState('');
  const save = async (e) => {
    e.preventDefault(); setError('');
    try {
      await business.clients.addContact(workspace.id, c.id, { name: form.name, email: form.email, phone: form.phone || null, jobTitle: form.jobTitle || null });
      toast.success('Contact added'); setAdding(false); setForm({ name: '', email: '', phone: '', jobTitle: '' }); state.reload();
    } catch (x) { setError(apiError(x).message); }
  };
  const toggleEmails = async (k) => { try { await business.clients.updateContact(workspace.id, c.id, k.id, { receivesRenewalEmails: !k.receivesRenewalEmails }); state.reload(); } catch (x) { toast.error(apiError(x).message); } };
  const remove = async (k) => { try { await business.clients.removeContact(workspace.id, c.id, k.id); toast.success('Contact removed'); state.reload(); } catch (x) { toast.error(apiError(x).message); } };
  return (
    <Card icon="team" title="Other contacts" actions={writable && <Button size="sm" variant="secondary" icon="add" onClick={() => setAdding(true)}>Add contact</Button>}>
      <p className="muted" style={{ marginTop: 0 }}>Contacts who tick "Gets renewal emails" receive this client's reminders as well as the primary email.</p>
      <Async state={state} empty={<p className="muted">No other contacts.</p>}>{(rows) => (
        <ul className="list">{rows.filter((k) => k.isActive).map((k) => (
          <li key={k.id}>
            <span><strong>{k.name}</strong>{k.jobTitle ? ` · ${k.jobTitle}` : ''}<div className="muted">{k.email}{k.phone ? ` · ${k.phone}` : ''}</div></span>
            <span className="row">
              <label className="checkbox"><input type="checkbox" checked={k.receivesRenewalEmails} disabled={!writable} onChange={() => toggleEmails(k)} />Gets renewal emails</label>
              {writable && <Button size="sm" variant="secondary" aria-label={`Remove ${k.name}`} icon="delete" onClick={() => remove(k)} />}
            </span>
          </li>
        ))}</ul>
      )}</Async>
      {adding && (
        <Modal title="Add contact" onClose={() => setAdding(false)} footer={(<><Button variant="secondary" onClick={() => setAdding(false)}>Cancel</Button><Button type="submit" form="contact-form" icon="add">Add contact</Button></>)}>
          <form id="contact-form" className="stack" onSubmit={save}>
            {error && <div className="form-error" role="alert">{error}</div>}
            <Field label="Name" required value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            <Field label="Email" type="email" required value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
            <Field label="Phone (optional)" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} />
            <Field label="Job title (optional)" value={form.jobTitle} onChange={(e) => setForm({ ...form, jobTitle: e.target.value })} />
          </form>
        </Modal>
      )}
    </Card>
  );
}

function Consent({ c, reload, writable }) {
  const { workspace } = useAuth();
  const toast = useToast();
  const p = c.notificationPreferences;
  const [busy, setBusy] = useState(false);
  const change = async (emailEnabled) => {
    setBusy(true);
    try {
      await business.clients.savePrefs(workspace.id, c.id, { emailEnabled, consentNote: p.consentNote });
      toast.success(emailEnabled ? 'Reminder emails switched on for this client' : 'Reminder emails switched off for this client');
      reload();
    } catch (x) { toast.error(apiError(x).message); } finally { setBusy(false); }
  };
  return (
    <Card icon="notifications" title="Reminder emails to this client">
      <div className="row row-between">
        <span>{p.emailEnabled ? <Badge tone="success" icon="success">On</Badge> : <Badge tone="warn" icon="warning">Off: the client is not emailed</Badge>}</span>
        {writable && <Button size="sm" variant="secondary" loading={busy} onClick={() => change(!p.emailEnabled)}>{p.emailEnabled ? 'Switch off' : 'Switch on'}</Button>}
      </div>
      <p className="muted" style={{ marginBottom: 0 }}>Our team is still notified when this is off. Push notifications to clients need a client portal, which is not part of this release.</p>
    </Card>
  );
}

function ClientServices({ c }) {
  const { workspace, can } = useAuth();
  const list = useListParams({ prefix: 's', defaults: { sort: 'expiry', order: 'asc' } });
  const state = useAsync(() => business.services.list(workspace.id, { ...list.query, clientId: c.id }), [workspace.id, c.id, list.key]);
  return (
    <DataTable caption="Services" rows={state.data?.items} meta={state.data?.meta} loading={state.loading} error={state.error} onRetry={state.reload}
      onPage={list.setPage} onPageSize={list.setPageSize} sort={list.values.sort} order={list.values.order} onSort={list.setSort}
      empty={<EmptyState icon="services" title="No services yet" text="Add the products and services this client bought from you." action={can('clients.write') && c.status === 'active' && <Link to={`${BASE}/services/new?clientId=${c.id}`} className="btn btn-primary"><Icon name="add" />Add service</Link>} />}
      columns={[
        { key: 'name', header: 'Service', sortKey: 'name', render: (s) => <><ServiceLink id={s.id} name={s.name} /><div className="muted">{s.categoryName ?? ''}{s.domainName ? ` · ${s.domainName}` : ''}</div></> },
        { key: 'exp', header: 'Renewal date', sortKey: 'expiry', render: (s) => formatDate(s.expiryDate) },
        { key: 'per', header: 'Period', render: (s) => periodLabel(s.renewalPeriod) },
        { key: 'amt', header: 'Amount', sortKey: 'amount', className: 'num', render: (s) => formatMoney(s.totalAmount, s.currency) },
        { key: 'st', header: 'Status', render: (s) => <ServiceStatusBadge status={s.displayStatus} /> },
      ]} />
  );
}

function ClientHistory({ c }) {
  const { workspace } = useAuth();
  const list = useListParams({ prefix: 'h', defaults: { sort: 'end', order: 'desc' } });
  const state = useAsync(() => business.terms.list(workspace.id, { ...list.query, clientId: c.id }), [workspace.id, c.id, list.key]);
  return (
    <DataTable caption="Renewal history" rows={state.data?.items} meta={state.data?.meta} loading={state.loading} error={state.error} onRetry={state.reload}
      onPage={list.setPage} onPageSize={list.setPageSize} sort={list.values.sort} order={list.values.order} onSort={list.setSort}
      empty={<EmptyState icon="history" title="No renewal history" text="Every term of every service appears here." />}
      columns={[
        { key: 'svc', header: 'Service', render: (t) => <ServiceLink id={t.serviceId} name={t.serviceName} /> },
        { key: 'term', header: 'Term', className: 'num', render: (t) => t.termNo },
        { key: 'start', header: 'Start date', sortKey: 'start', render: (t) => formatDate(t.periodStart) },
        { key: 'end', header: 'Expiry date', sortKey: 'end', render: (t) => formatDate(t.periodEnd) },
        { key: 'amt', header: 'Amount', sortKey: 'amount', className: 'num', render: (t) => formatMoney(t.totalAmount, t.currency) },
        { key: 'paid', header: 'Collected', className: 'num', render: (t) => formatMoney(t.collected, t.currency) },
        { key: 'st', header: 'Status', render: (t) => <TermStatusBadge status={t.status} /> },
      ]} />
  );
}

export function PaymentsTable({ state, list, showClient = true }) {
  return (
    <DataTable caption="Payments" rows={state.data?.items} meta={state.data?.meta} loading={state.loading} error={state.error} onRetry={state.reload}
      onPage={list.setPage} onPageSize={list.setPageSize} sort={list.values.sort} order={list.values.order} onSort={list.setSort}
      filtered={!!(list.values.q || list.values.status || list.values.method)}
      empty={<EmptyState icon="payments" title="No payments recorded" text="Payments appear here once your team records them against a renewal." />}
      columns={[
        { key: 'date', header: 'Date', sortKey: 'date', render: (p) => formatDate(p.paymentDate) },
        ...(showClient ? [{ key: 'cl', header: 'Client', sortKey: 'client', render: (p) => <ClientLink id={p.clientId} name={p.clientName} /> }] : []),
        { key: 'svc', header: 'Service', render: (p) => <><ServiceLink id={p.serviceId} name={p.serviceName} /><div className="muted">Term {p.termNo}</div></> },
        { key: 'amt', header: 'Amount', sortKey: 'amount', className: 'num', render: (p) => formatMoney(p.amount, p.currency) },
        { key: 'method', header: 'Method', render: (p) => p.method.replace('_', ' ') },
        { key: 'ref', header: 'Reference', render: (p) => <>{p.transactionRef ?? '—'}{p.invoiceNumber ? <div className="muted">Invoice {p.invoiceNumber}</div> : null}</> },
        { key: 'st', header: 'Status', render: (p) => <PaymentStatusBadge status={p.status} /> },
        { key: 'by', header: 'Recorded by', render: (p) => p.recordedByName ?? '—' },
      ]} />
  );
}

function ClientPayments({ c }) {
  const { workspace } = useAuth();
  const list = useListParams({ prefix: 'p', defaults: { sort: 'date', order: 'desc' } });
  const state = useAsync(() => business.payments.list(workspace.id, { ...list.query, clientId: c.id }), [workspace.id, c.id, list.key]);
  return (
    <>
      {state.data?.totals?.length > 0 && <p className="muted">Collected from this client: <strong>{moneyList(state.data.totals)}</strong></p>}
      <PaymentsTable state={state} list={list} showClient={false} />
    </>
  );
}

function ClientNotes({ c, reload, writable }) {
  const { workspace } = useAuth();
  const toast = useToast();
  const [notes, setNotes] = useState(c.notes ?? '');
  const [busy, setBusy] = useState(false);
  const list = useListParams({ prefix: 'a' });
  const activity = useAsync(() => business.clients.activity(workspace.id, c.id, list.query), [workspace.id, c.id, list.key]);
  const save = async () => {
    setBusy(true);
    try { await business.clients.update(workspace.id, c.id, { notes: notes || null }); toast.success('Notes saved'); reload(); } catch (e) { toast.error(apiError(e).message); } finally { setBusy(false); }
  };
  return (
    <div className="stack">
      <Field label="Internal notes (never shown to the client)" as="textarea" rows={5} value={notes} disabled={!writable} onChange={(e) => setNotes(e.target.value)} />
      {writable && <div><Button icon="save" loading={busy} onClick={save} disabled={notes === (c.notes ?? '')}>Save notes</Button></div>}
      <h3 className="sub-head">Activity</h3>
      <DataTable caption="Activity" showId={false} rows={activity.data?.items} meta={activity.data?.meta} loading={activity.loading} error={activity.error} onRetry={activity.reload}
        onPage={list.setPage} onPageSize={list.setPageSize}
        empty={<EmptyState icon="audit" title="No activity yet" />}
        columns={[
          { key: 'at', header: 'When', render: (a) => formatDateTime(a.createdAt) },
          { key: 'who', header: 'Staff member', render: (a) => a.actor ?? 'System' },
          { key: 'what', header: 'Action', render: (a) => a.action.replaceAll('.', ' · ').replaceAll('_', ' ') },
          { key: 'svc', header: 'Service', render: (a) => a.serviceName ?? '—' },
          { key: 'det', header: 'Details', render: (a) => <span className="muted">{Object.entries(a.details ?? {}).filter(([, v]) => v !== null && v !== undefined && typeof v !== 'object').map(([k, v]) => `${k}: ${v}`).join(' · ')}</span> },
        ]} />
    </div>
  );
}
