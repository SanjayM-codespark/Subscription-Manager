import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { RazorpaySettings } from './RazorpaySettings.jsx';
import { AppSettings } from './AppSettings.jsx';
import { OnboardingSettings } from './PlatformOnboarding.jsx';
import { ReminderEmailsSettings } from './ReminderEmailsSettings.jsx';
import { Tabs } from '../clients/shared.jsx';
import { platform as api } from '../../api/index.js';
import { apiError } from '../../api/client.js';
import { useAsync } from '../../hooks/useAsync.js';
import { Async, Badge, Button, Card, ConfirmDialog, EmptyState, Field, PageHeader, StatusTabs } from '../../components/common/ui.jsx';
import { DataTable } from '../../components/common/DataTable.jsx';
import { useDebouncedValue, useListParams } from '../../hooks/useListParams.js';
import { useToast } from '../../components/common/Toast.jsx';
import { Icon } from '../../components/common/Icon.jsx';
import { STATUS_TONE, formatDateTime, toneIcon } from '../../utils/format.js';

export function PlatformDashboard() {
  const state = useAsync(() => api.stats(), []);
  return (
    <>
      <PageHeader icon="operator" title="Platform overview" subtitle="Aggregate statistics only. Tenant renewal data is not visible here." />
      <Async state={state}>{(s) => {
        const sent = (ch, st) => s.notifications7d.find((n) => n.channel === ch && n.status === st)?.count ?? 0;
        return (
          <>
            <div className="stats">
              <div className="stat"><div className="stat-head"><Icon name="team" /><div className="label">Users</div></div><div className="value">{s.users.total}</div><small className="muted">{s.users.new7} new in 7 days</small></div>
              <div className="stat"><div className="stat-head"><Icon name="company" /><div className="label">Companies</div></div><div className="value">{s.workspaces.companies}</div><small className="muted">{s.workspaces.suspended} suspended</small></div>
              <div className="stat"><div className="stat-head"><Icon name="user" /><div className="label">Personal workspaces</div></div><div className="value">{s.workspaces.personal}</div></div>
              <div className="stat"><div className="stat-head"><Icon name="renewals" /><div className="label">Renewals</div></div><div className="value">{s.renewals.total}</div><small className="muted">{s.renewals.active} active</small></div>
            </div>
            <div className="grid grid-2">
              <Card icon="send" title="Notification delivery (7 days)">
                <dl className="kv">
                  <dt>Email sent</dt><dd>{sent('email', 'sent')}</dd><dt>Email failed</dt><dd>{sent('email', 'failed')}</dd>
                  <dt>Push sent</dt><dd>{sent('push', 'sent')}</dd><dt>Push failed</dt><dd>{sent('push', 'failed')}</dd>
                </dl>
              </Card>
              {/* System health card is hidden for now; remove these comment markers to show it again.
              <Card title="System health">
                <dl className="kv">
                  <dt>Database</dt><dd><Badge tone="success">{s.health.database}</Badge></dd>
                  <dt>Overdue queue items</dt><dd>{s.health.overdueQueue > 0 ? <Badge tone="warn">{s.health.overdueQueue} (is the worker running?)</Badge> : '0'}</dd>
                  <dt>Stale locks</dt><dd>{s.health.staleLocks}</dd>
                  <dt>Server time</dt><dd>{formatDateTime(s.health.dbTime)}</dd>
                </dl>
              </Card>
              */}
            </div>
          </>
        );
      }}</Async>
    </>
  );
}

export function PlatformUsers() {
  const toast = useToast();
  const list = useListParams({ filters: ['status'], defaults: { sort: 'created', order: 'desc' } });
  const [search, setSearch] = useDebouncedValue(list.values.q, (q) => list.set({ q }));
  const [target, setTarget] = useState(null);
  const state = useAsync(() => api.users(list.query), [list.key]);
  const toggle = async () => {
    try { await api.setUserStatus(target.id, target.status === 'suspended' ? 'active' : 'suspended'); toast.success('User updated'); setTarget(null); state.reload(); }
    catch (e) { toast.error(apiError(e).message); }
  };
  return (
    <>
      <PageHeader icon="team" title="Users" />
      <Card pad={false}>
        <StatusTabs label="User status" value={list.values.status} onChange={(status) => list.set({ status })} tabs={[
          { value: '', label: 'All', count: state.data?.meta.counts?.all },
          { value: 'active', label: 'Active', count: state.data?.meta.counts?.active },
          { value: 'suspended', label: 'Suspended', count: state.data?.meta.counts?.suspended },
        ]} />
        <div className="filters"><Field label={<><Icon name="search" /> Search</>} type="search" placeholder="Name, email or phone" value={search} onChange={(e) => setSearch(e.target.value)} /></div>
        <DataTable caption="Users" rows={state.data?.items} meta={state.data?.meta} loading={state.loading} error={state.error} onRetry={state.reload}
          filtered={!!(list.values.q || list.values.status)} onPage={list.setPage} onPageSize={list.setPageSize} sort={list.values.sort} order={list.values.order} onSort={list.setSort}
          empty={<EmptyState icon="team" title="No users found" text={list.values.q || list.values.status ? 'No users match this search and status.' : undefined} />}
          columns={[
            { key: 'n', header: 'Name', sortKey: 'name', render: (u) => u.fullName },
            { key: 'e', header: 'Email', sortKey: 'email', render: (u) => u.email },
            { key: 'ph', header: 'Phone', render: (u) => u.phone ?? '—' },
            { key: 's', header: 'Status', sortKey: 'status', render: (u) => <Badge tone={STATUS_TONE[u.status]} icon={toneIcon(STATUS_TONE[u.status])}>{u.status}</Badge> },
            { key: 'v', header: 'Verified', render: (u) => (u.emailVerified ? 'Yes' : 'No') },
            { key: 'l', header: 'Last login', sortKey: 'lastLogin', render: (u) => formatDateTime(u.lastLoginAt) },
            { key: 'a', header: '', render: (u) => (u.status !== 'deactivated' ? <Button size="sm" variant="secondary" icon={u.status === 'suspended' ? 'retry' : 'cancel'} onClick={() => setTarget(u)}>{u.status === 'suspended' ? 'Reactivate' : 'Suspend'}</Button> : null) },
          ]} />
      </Card>
      {target && <ConfirmDialog danger={target.status !== 'suspended'} title={`${target.status === 'suspended' ? 'Reactivate' : 'Suspend'} ${target.email}?`} message={target.status === 'suspended' ? 'They will be able to sign in again.' : 'They are signed out everywhere and cannot sign in.'} onConfirm={toggle} onClose={() => setTarget(null)} />}
    </>
  );
}

export function PlatformCompanies() {
  const toast = useToast();
  const list = useListParams({ filters: ['status'], defaults: { sort: 'created', order: 'desc' } });
  const [search, setSearch] = useDebouncedValue(list.values.q, (q) => list.set({ q }));
  const [target, setTarget] = useState(null);
  const [reason, setReason] = useState('');
  const state = useAsync(() => api.workspaces({ ...list.query, type: 'company' }), [list.key]);
  const toggle = async () => {
    try { await api.setWorkspaceStatus(target.id, target.status === 'suspended' ? 'active' : 'suspended', reason || undefined); toast.success('Workspace updated'); setTarget(null); setReason(''); state.reload(); }
    catch (e) { toast.error(apiError(e).message); }
  };
  return (
    <>
      <PageHeader icon="company" title="Companies" />
      <Card pad={false}>
        <StatusTabs label="Company status" value={list.values.status} onChange={(status) => list.set({ status })} tabs={[
          { value: '', label: 'All', count: state.data?.meta.counts?.all },
          { value: 'active', label: 'Active', count: state.data?.meta.counts?.active },
          { value: 'suspended', label: 'Suspended', count: state.data?.meta.counts?.suspended },
        ]} />
        <div className="filters"><Field label={<><Icon name="search" /> Search</>} type="search" placeholder="Company name" value={search} onChange={(e) => setSearch(e.target.value)} /></div>
        <DataTable caption="Companies" rows={state.data?.items} meta={state.data?.meta} loading={state.loading} error={state.error} onRetry={state.reload}
          filtered={!!(list.values.q || list.values.status)} onPage={list.setPage} onPageSize={list.setPageSize} sort={list.values.sort} order={list.values.order} onSort={list.setSort}
          empty={<EmptyState icon="company" title="No companies found" text={list.values.q || list.values.status ? 'No companies match this search and status.' : undefined} />}
          columns={[
            { key: 'n', header: 'Company', sortKey: 'name', render: (w) => w.name },
            { key: 'o', header: 'Created by', render: (w) => w.ownerEmail },
            { key: 'm', header: 'Members', sortKey: 'members', className: 'num', render: (w) => w.members },
            { key: 'r', header: 'Renewals', sortKey: 'renewals', className: 'num', render: (w) => w.renewals },
            { key: 's', header: 'Status', sortKey: 'status', render: (w) => <Badge tone={STATUS_TONE[w.status]} icon={toneIcon(STATUS_TONE[w.status])}>{w.status}</Badge> },
            { key: 'c', header: 'Created', sortKey: 'created', render: (w) => formatDateTime(w.createdAt) },
            { key: 'a', header: '', render: (w) => (w.status !== 'archived' ? <Button size="sm" variant="secondary" icon={w.status === 'suspended' ? 'retry' : 'cancel'} onClick={() => setTarget(w)}>{w.status === 'suspended' ? 'Reactivate' : 'Suspend'}</Button> : null) },
          ]} />
      </Card>
      {target && (
        <ConfirmDialog danger={target.status !== 'suspended'} title={`${target.status === 'suspended' ? 'Reactivate' : 'Suspend'} ${target.name}?`} onConfirm={toggle} onClose={() => setTarget(null)}
          message={(
            <span className="stack">
              <span>{target.status === 'suspended' ? 'Members regain access.' : 'Members are blocked immediately and pending reminders are cancelled.'}</span>
              {target.status !== 'suspended' && <Field label="Reason (recorded in the audit log)" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} />}
            </span>
          )} />
      )}
    </>
  );
}

export function PlatformNotifications() {
  const list = useListParams({ filters: ['status', 'channel'], defaults: { sort: 'id', order: 'desc' } });
  const { status, channel } = list.values;
  const state = useAsync(() => api.notifications(list.query), [list.key]);
  return (
    <>
      <PageHeader icon="send" title="Notification delivery" subtitle="Delivery diagnostics only; message content is not shown." />
      <Card pad={false}>
        <div className="filters">
          <Field label="Status" as="select" value={status} onChange={(e) => list.set({ status: e.target.value })}>
            <option value="">All</option>{['pending', 'processing', 'sent', 'failed', 'skipped', 'cancelled'].map((s) => <option key={s}>{s}</option>)}
          </Field>
          <Field label="Channel" as="select" value={channel} onChange={(e) => list.set({ channel: e.target.value })}><option value="">All</option><option>email</option><option>push</option></Field>
        </div>
        <DataTable caption="Notifications" rows={state.data?.items} meta={state.data?.meta} loading={state.loading} error={state.error} onRetry={state.reload}
          filtered={!!(status || channel)} onPage={list.setPage} onPageSize={list.setPageSize} sort={list.values.sort} order={list.values.order} onSort={list.setSort}
          empty={<EmptyState icon="notifications" title="No notifications" />}
          columns={[
            { key: 'c', header: 'Channel', sortKey: 'channel', render: (n) => n.channel },
            { key: 'k', header: 'Kind', render: (n) => n.kind },
            { key: 's', header: 'Status', sortKey: 'status', render: (n) => <Badge tone={STATUS_TONE[n.status]} icon={toneIcon(STATUS_TONE[n.status])}>{n.status}</Badge> },
            { key: 'a', header: 'Attempts', sortKey: 'attempts', className: 'num', render: (n) => n.attempts },
            { key: 'w', header: 'Scheduled', sortKey: 'scheduled', render: (n) => formatDateTime(n.scheduledFor) },
            { key: 'e', header: 'Error', render: (n) => n.lastError ?? '—' },
          ]} />
      </Card>
    </>
  );
}

export function PlatformAudit() {
  const list = useListParams({ defaults: { sort: 'id', order: 'desc' } });
  const state = useAsync(() => api.audit(list.query), [list.key]);
  return (
    <>
      <PageHeader icon="audit" title="Audit events" subtitle="Account, workspace and platform events." />
      <Card pad={false}>
        <DataTable caption="Audit events" rows={state.data?.items} meta={state.data?.meta} loading={state.loading} error={state.error} onRetry={state.reload}
          onPage={list.setPage} onPageSize={list.setPageSize} sort={list.values.sort} order={list.values.order} onSort={list.setSort}
          empty={<EmptyState icon="audit" title="No events" />}
          columns={[
            { key: 'w', header: 'When', sortKey: 'created', render: (a) => formatDateTime(a.createdAt) },
            { key: 'a', header: 'Event', sortKey: 'action', render: (a) => <code>{a.action}</code> },
            { key: 'u', header: 'Actor', render: (a) => a.actor ?? 'System' },
            { key: 'e', header: 'Target', render: (a) => (a.entityType ? <span title={a.entityId ? `Record ID ${a.entityId}` : undefined}>{a.entityType.replaceAll('_', ' ')}</span> : '—') },
          ]} />
      </Card>
    </>
  );
}

const CONFIG_TABS = [
  { value: 'payments', label: 'Payments' },
  { value: 'server', label: 'Server & email' },
  { value: 'defaults', label: 'Defaults' },
  { value: 'welcome', label: 'Welcome & getting started' },
  { value: 'emails', label: 'Reminder emails' },
];

export function PlatformConfig() {
  const toast = useToast();
  const state = useAsync(() => api.config(), []);
  const [name, setName] = useState('');
  const [days, setDays] = useState('');
  const [loaded, setLoaded] = useState(false);
  if (state.data && !loaded) { setDays(state.data.reminderDays.join(', ')); setLoaded(true); }

  const add = async (e) => {
    e.preventDefault();
    if (!name.trim()) return;
    try { await api.addCategory(name.trim()); setName(''); toast.success('Default category added'); state.reload(); } catch (err) { toast.error(apiError(err).message); }
  };
  const toggle = async (c) => { try { await api.setCategoryActive(c.id, !c.isActive); state.reload(); } catch (err) { toast.error(apiError(err).message); } };
  const saveDays = async (e) => {
    e.preventDefault();
    const list = days.split(',').map((s) => s.trim()).filter(Boolean).map(Number);
    if (!list.length || list.some((n) => !Number.isInteger(n) || n < 0 || n > 365)) { toast.error('Enter whole numbers of days between 0 and 365'); return; }
    try { await api.saveReminderDays(list); toast.success('Default reminder schedule saved. Workspaces with their own schedule are unaffected.'); } catch (err) { toast.error(apiError(err).message); }
  };

  const [params, setParams] = useSearchParams();
  const tab = CONFIG_TABS.some((t) => t.value === params.get('tab')) ? params.get('tab') : 'payments';
  const pick = (value) => setParams(value === 'payments' ? {} : { tab: value }, { replace: true });

  return (
    <>
      <PageHeader icon="config" title="System configuration" subtitle="Settings that apply to the whole platform" />
      <Tabs label="System configuration sections" tabs={CONFIG_TABS} value={tab} onChange={pick} />
      {tab === 'payments' && <RazorpaySettings />}
      {tab === 'server' && <AppSettings />}
      {tab === 'defaults' && <Async state={state}>{(c) => (
        <div className="grid grid-2">
          <Card icon="categories" title="Default categories">
            <form className="row" onSubmit={add}><Field label="New category" value={name} onChange={(e) => setName(e.target.value)} maxLength={100} /><Button type="submit" icon="add" style={{ alignSelf: 'flex-end' }}>Add</Button></form>
            <DataTable caption="Default categories" rows={c.categories} columns={[
              { key: 'n', header: 'Category', render: (cat) => <>{cat.name} {!cat.isActive && <Badge>Hidden</Badge>}</> },
              { key: 'a', header: '', render: (cat) => <Button size="sm" variant="secondary" icon="view" onClick={() => toggle(cat)}>{cat.isActive ? 'Hide' : 'Show'}</Button> },
            ]} />
          </Card>
          <Card icon="reminders" title="Default reminder schedule">
            <form className="stack" onSubmit={saveDays}>
              <Field label="Days before expiry" value={days} onChange={(e) => setDays(e.target.value)} hint="Comma-separated, e.g. 30, 7, 1, 0. Applies to workspaces that have not set their own." />
              <Button type="submit" icon="save">Save defaults</Button>
            </form>
          </Card>
        </div>
      )}</Async>}
      {tab === 'welcome' && <OnboardingSettings />}
      {tab === 'emails' && <ReminderEmailsSettings />}
    </>
  );
}
