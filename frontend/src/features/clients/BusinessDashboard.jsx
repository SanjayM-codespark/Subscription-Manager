import { Link, useParams } from 'react-router-dom';
import { business } from '../../api/index.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { useListParams } from '../../hooks/useListParams.js';
import { Async, Badge, Card, EmptyState, Field, PageHeader } from '../../components/common/ui.jsx';
import { Icon } from '../../components/common/Icon.jsx';
import { NOTE_TONE, formatDate, formatDateTime, formatMoney, moneyList } from '../../utils/format.js';
import { BASE, ClientLink, PaymentStatusBadge, ServiceLink, ServiceStatusBadge, useLookups } from './shared.jsx';

function Stat({ label, value, small, to, icon }) {
  const body = <><div className="stat-head">{icon && <Icon name={icon} />}<div className="label">{label}</div></div><div className={small ? 'value-sm' : 'value'}>{value}</div></>;
  return to ? <Link to={to} className="stat" style={{ color: 'inherit', textDecoration: 'none' }}>{body}</Link> : <div className="stat">{body}</div>;
}

const FILTERS = ['clientId', 'categoryId', 'status', 'assignedUserId', 'from', 'to'];
const ONE_CLIENT_FILTERS = FILTERS.filter((k) => k !== 'clientId');
const STATUSES = [['active', 'Active'], ['expiring_soon', 'Expiring soon'], ['expired', 'Expired'], ['renewal_pending', 'Renewal pending'], ['renewed', 'Renewed']];

/** The dashboard route of one client: the same screen, narrowed to that client's own services and payments. */
export function ClientDashboardPage() {
  const { clientId } = useParams();
  return <BusinessDashboard clientId={clientId} />;
}

/** Home screen of a company workspace: every client renewal at a glance (or, with `clientId`, one client's). */
export function BusinessDashboard({ clientId }) {
  const { workspace, can } = useAuth();
  const filterKeys = clientId ? ONE_CLIENT_FILTERS : FILTERS;
  const list = useListParams({ filters: filterKeys });
  const f = list.values;
  const lookups = useLookups();
  const query = Object.fromEntries(filterKeys.filter((k) => f[k]).map((k) => [k, f[k]]));
  if (clientId) query.clientId = clientId;
  const state = useAsync(() => business.dashboard(workspace.id, query), [workspace.id, clientId, list.key]);
  const client = clientId ? lookups.clients.find((c) => c.id === clientId) : null;
  const filtered = filterKeys.some((k) => f[k]);
  return (
    <>
      <PageHeader icon="dashboard" title={clientId ? `Dashboard: ${client?.name ?? 'client'}` : 'Dashboard'}
        subtitle={clientId ? 'Everything this client has with you: services, renewals and payments' : `${workspace.name}: client services and renewals`}
        actions={clientId
          ? <><Link to={`${BASE}/clients`} className="btn btn-secondary"><Icon name="back" />All clients</Link><Link to={`${BASE}/clients/${clientId}`} className="btn btn-secondary"><Icon name="clients" />Client profile</Link></>
          : can('clients.write') && <><Link to={`${BASE}/clients/new`} className="btn btn-secondary"><Icon name="clients" />Add client</Link><Link to={`${BASE}/services/new`} className="btn btn-primary"><Icon name="add" />Add service</Link></>} />
      <Card pad={false}>
        <div className="filters">
          {!clientId && (
            <Field label="Client" as="select" value={f.clientId} onChange={(e) => list.set({ clientId: e.target.value })}>
              <option value="">All clients</option>{lookups.clients.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </Field>
          )}
          <Field label="Service category" as="select" value={f.categoryId} onChange={(e) => list.set({ categoryId: e.target.value })}>
            <option value="">All categories</option>{lookups.categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </Field>
          <Field label="Renewal status" as="select" value={f.status} onChange={(e) => list.set({ status: e.target.value })}>
            <option value="">Any</option>{STATUSES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </Field>
          <Field label="Assigned employee" as="select" value={f.assignedUserId} onChange={(e) => list.set({ assignedUserId: e.target.value })}>
            <option value="">Anyone</option>{lookups.members.map((m) => <option key={m.userId} value={m.userId}>{m.fullName}</option>)}
          </Field>
          <Field label="Expires from" type="date" value={f.from} onChange={(e) => list.set({ from: e.target.value })} />
          <Field label="Expires to" type="date" value={f.to} onChange={(e) => list.set({ to: e.target.value })} />
          {filtered && <div className="filter-actions"><button type="button" className="btn btn-secondary btn-sm" onClick={() => list.set(Object.fromEntries(filterKeys.map((k) => [k, ''])))}><Icon name="close" />Clear filters</button></div>}
        </div>
      </Card>
      <Async state={state}>{(d) => <Body d={d} clientId={clientId} />}</Async>
    </>
  );
}

function Body({ d, clientId }) {
  const m = d.metrics;
  const only = clientId ? `&clientId=${clientId}` : '';
  return (
    <>
      <div className="stats">
        {!clientId && <Stat icon="clients" label="Total clients" value={m.totalClients} to={`${BASE}/clients`} />}
        {!clientId && <Stat icon="success" label="Active clients" value={m.activeClients} to={`${BASE}/clients?status=active`} />}
        <Stat icon="services" label="Active services" value={m.activeServices} to={clientId ? `${BASE}/services?clientId=${clientId}` : `${BASE}/services`} />
        <Stat icon="warning" label="Renewals due today" value={m.dueToday} to={`${BASE}/renewals?window=today${only}`} />
        <Stat icon="deadline" label="Due in 7 days" value={m.dueIn7Days} to={`${BASE}/renewals?window=7${only}`} />
        <Stat icon="calendar" label="Due in 30 days" value={m.dueIn30Days} to={`${BASE}/renewals?window=30${only}`} />
        <Stat icon="error" label="Overdue renewals" value={m.overdue} to={`${BASE}/renewals?window=overdue${only}`} />
        <Stat icon="renew" label="Renewed this month" value={m.renewedThisMonth} />
        <Stat icon="price" label="Upcoming renewal amount (30 days)" value={moneyList(m.upcomingAmount)} small />
        <Stat icon="payments" label="Outstanding renewal amount" value={moneyList(m.outstandingAmount)} small />
      </div>
      <div className="grid grid-2">
        <Card icon="deadline" title="Upcoming client renewals" actions={<Link to={`${BASE}/renewals?window=30`}>View all <Icon name="forward" /></Link>}>
          {d.upcoming.length ? <ul className="list">{d.upcoming.map((s) => (
            <li key={s.id}><span><ServiceLink id={s.id} name={s.name} /><div className="muted"><ClientLink id={s.clientId} name={s.clientName} /> · {formatDate(s.expiryDate)}</div></span><span className="stack" style={{ justifyItems: 'end', gap: '.2rem' }}><strong>{formatMoney(s.totalAmount, s.currency)}</strong><ServiceStatusBadge status={s.displayStatus} /></span></li>
          ))}</ul> : <EmptyState icon="calendar" title="Nothing upcoming" text="No active services match." />}
        </Card>
        <Card icon="warning" title="Overdue client renewals" actions={<Link to={`${BASE}/renewals?window=overdue`}>View all <Icon name="forward" /></Link>}>
          {d.overdue.length ? <ul className="list">{d.overdue.map((s) => (
            <li key={s.id}><span><ServiceLink id={s.id} name={s.name} /><div className="muted"><ClientLink id={s.clientId} name={s.clientName} /> · {formatDate(s.expiryDate)}</div></span><span className="stack" style={{ justifyItems: 'end', gap: '.2rem' }}><strong>{formatMoney(s.totalAmount, s.currency)}</strong><Badge tone="danger" icon="error">{-s.daysLeft} day{s.daysLeft === -1 ? '' : 's'} overdue</Badge></span></li>
          ))}</ul> : <EmptyState icon="success" title="Nothing overdue" />}
        </Card>
        <Card icon="renew" title="Recently renewed services">
          {d.recentlyRenewed.length ? <ul className="list">{d.recentlyRenewed.map((t) => (
            <li key={t.id}><span><ServiceLink id={t.serviceId} name={t.serviceName} /><div className="muted"><ClientLink id={t.clientId} name={t.clientName} /> · now until {formatDate(t.periodEnd)}</div></span><span className="muted">{formatDate(t.createdAt)}</span></li>
          ))}</ul> : <p className="muted">No renewals recorded yet.</p>}
        </Card>
        <Card icon="receipt" title="Recent payments" actions={<Link to={`${BASE}/payments`}>All payments <Icon name="forward" /></Link>}>
          {d.recentPayments.length ? <ul className="list">{d.recentPayments.map((p) => (
            <li key={p.id}><span><ServiceLink id={p.serviceId} name={p.serviceName} /><div className="muted"><ClientLink id={p.clientId} name={p.clientName} /> · {formatDate(p.paymentDate)}</div></span><span className="stack" style={{ justifyItems: 'end', gap: '.2rem' }}><strong>{formatMoney(p.amount, p.currency)}</strong><PaymentStatusBadge status={p.status} /></span></li>
          ))}</ul> : <p className="muted">No payments recorded.</p>}
        </Card>
        <Card icon="notifications" title="Recent notifications" actions={<Link to={`${BASE}/notifications`}>View all <Icon name="forward" /></Link>}>
          {d.recentNotifications.length ? <ul className="list">{d.recentNotifications.map((n) => (
            <li key={n.id}><span>{n.subject}<div className="muted">{n.audience === 'client' ? 'To client' : 'To our team'}: {n.recipient} · {formatDateTime(n.createdAt)}</div></span><Badge tone={NOTE_TONE[n.status]}>{n.status}</Badge></li>
          ))}</ul> : <p className="muted">No notifications yet.</p>}
        </Card>
        <Card icon="company" title="Client-wise renewal summary" actions={<Link to={`${BASE}/clients`}>All clients <Icon name="forward" /></Link>}>
          {d.clientSummary.length ? <ul className="list">{d.clientSummary.map((c) => (
            <li key={c.clientId}><span><ClientLink id={c.clientId} name={<strong>{c.companyName}</strong>} /><div className="muted">{c.services} active service{c.services === 1 ? '' : 's'} · next {formatDate(c.nextExpiry)} · {moneyList(c.renewalAmount)}</div></span>{c.overdue ? <Badge tone="danger" icon="error">{c.overdue} overdue</Badge> : <Badge tone="success" icon="success">On track</Badge>}</li>
          ))}</ul> : <p className="muted">No clients with active services.</p>}
        </Card>
      </div>
    </>
  );
}
