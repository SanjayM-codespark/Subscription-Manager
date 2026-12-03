import { useState } from 'react';
import { Link } from 'react-router-dom';
import { categories as catApi, renewals as api, workspaces as wsApi } from '../../api/index.js';
import { apiError } from '../../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { Badge, Button, Card, ConfirmDialog, EmptyState, Field, PageHeader } from '../../components/common/ui.jsx';
import { DataTable } from '../../components/common/DataTable.jsx';
import { useDebouncedValue, useListParams } from '../../hooks/useListParams.js';
import { useToast } from '../../components/common/Toast.jsx';
import { Icon } from '../../components/common/Icon.jsx';
import { CONDITION, STATUS_TONE, formatDate, formatMoney, frequencyLabel, toneIcon } from '../../utils/format.js';

export function ConditionBadge({ renewal }) {
  if (renewal.status !== 'active') return <Badge tone={STATUS_TONE[renewal.status]} icon={renewal.status === 'archived' ? 'archive' : renewal.status === 'cancelled' ? 'cancel' : toneIcon(STATUS_TONE[renewal.status])}>{renewal.status[0].toUpperCase() + renewal.status.slice(1)}</Badge>;
  const c = CONDITION[renewal.condition];
  return c ? <Badge tone={c.tone} icon={c.icon}>{c.label}</Badge> : null;
}

const FILTER_KEYS = ['categoryId', 'status', 'condition', 'assignedUserId', 'expiryFrom', 'expiryTo'];

export function RenewalListPage() {
  const { workspace, can } = useAuth();
  const toast = useToast();
  const list = useListParams({ filters: FILTER_KEYS, defaults: { sort: 'expiry', order: 'asc' } });
  const f = list.values;
  const [search, setSearch] = useDebouncedValue(f.q, (q) => { setSelected([]); list.set({ q }); });
  const [selected, setSelected] = useState([]);
  const [confirm, setConfirm] = useState(null);
  const [busy, setBusy] = useState(false);
  const wid = workspace.id;
  const filtered = !!(f.q || FILTER_KEYS.some((k) => f[k]));

  const cats = useAsync(() => catApi.list(wid), [wid]);
  const members = useAsync(() => (workspace.type === 'company' ? wsApi.members(wid) : Promise.resolve([])), [wid]);
  const state = useAsync(() => api.list(wid, list.query), [wid, list.key]);

  const set = (patch) => { setSelected([]); list.set(patch); };

  const writable = can('renewal.write');
  const runBulk = async () => {
    setBusy(true);
    try {
      const r = await api.bulk(wid, { ids: selected, action: confirm });
      toast.success(`${r.processed} renewal(s) updated${r.skipped ? `, ${r.skipped} skipped` : ''}`);
      setConfirm(null); setSelected([]); state.reload();
    } catch (e) { toast.error(apiError(e).message); } finally { setBusy(false); }
  };

  const toggle = (id) => setSelected((s) => (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]));

  return (
    <>
      <PageHeader icon="renewals" title="Renewals" actions={writable && <Link to="/app/renewals/new" className="btn btn-primary"><Icon name="add" />Add renewal</Link>} />
      <Card pad={false}>
        <div className="filters">
          <Field label={<><Icon name="search" /> Search</>} type="search" placeholder="Name, vendor or reference" value={search} onChange={(e) => setSearch(e.target.value)} />
          <Field label="Category" as="select" value={f.categoryId} onChange={(e) => set({ categoryId: e.target.value })}>
            <option value="">All categories</option>{(cats.data ?? []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </Field>
          <Field label="Status" as="select" value={f.status} onChange={(e) => set({ status: e.target.value })}>
            <option value="">Active &amp; cancelled</option><option value="active">Active</option><option value="cancelled">Cancelled</option><option value="archived">Archived</option>
          </Field>
          <Field label="Expiry" as="select" value={f.condition} onChange={(e) => set({ condition: e.target.value })}>
            <option value="">Any</option><option value="upcoming">Upcoming</option><option value="due_today">Due today</option><option value="expired">Expired</option><option value="renewed">Renewed</option>
          </Field>
          {workspace.type === 'company' && (
            <Field label="Assigned to" as="select" value={f.assignedUserId} onChange={(e) => set({ assignedUserId: e.target.value })}>
              <option value="">Anyone</option>{(members.data ?? []).map((m) => <option key={m.userId} value={m.userId}>{m.fullName}</option>)}
            </Field>
          )}
          <Field label="Expires from" type="date" value={f.expiryFrom} onChange={(e) => set({ expiryFrom: e.target.value })} />
          <Field label="Expires to" type="date" value={f.expiryTo} onChange={(e) => set({ expiryTo: e.target.value })} />
        </div>

        {writable && selected.length > 0 && (
          <div className="row" style={{ padding: '.75rem 1rem' }}>
            <strong>{selected.length} selected</strong>
            <Button size="sm" variant="secondary" icon="cancel" onClick={() => setConfirm('cancel')}>Cancel selected</Button>
            <Button size="sm" variant="secondary" icon="archive" onClick={() => setConfirm('archive')}>Archive selected</Button>
          </div>
        )}

        <DataTable caption="Renewals" rows={state.data?.items} meta={state.data?.meta} loading={state.loading} error={state.error} onRetry={state.reload}
          filtered={filtered} onPage={list.setPage} onPageSize={list.setPageSize} sort={f.sort} order={f.order} onSort={list.setSort}
          empty={<EmptyState icon="renewals" title="No renewals found" text={filtered ? 'Adjust the filters, or clear the search.' : 'Add your first renewal.'} action={writable && <Link to="/app/renewals/new" className="btn btn-primary"><Icon name="add" />Add renewal</Link>} />}
          columns={[
            ...(writable ? [{ key: 'sel', header: '', render: (r) => <input type="checkbox" aria-label={`Select ${r.name}`} checked={selected.includes(r.id)} onChange={() => toggle(r.id)} /> }] : []),
            { key: 'name', header: 'Renewal', sortKey: 'name', render: (r) => <><Link to={`/app/renewals/${r.id}`}><strong>{r.name}</strong></Link><div className="muted">{r.vendor || r.categoryName || ''}</div></> },
            { key: 'cat', header: 'Category', render: (r) => r.categoryName ?? '—' },
            { key: 'exp', header: 'Expires', sortKey: 'expiry', render: (r) => formatDate(r.expiryDate) },
            { key: 'st', header: 'Status', render: (r) => <ConditionBadge renewal={r} /> },
            { key: 'freq', header: 'Frequency', render: (r) => frequencyLabel(r.frequency) },
            ...(workspace.type === 'company' ? [{ key: 'as', header: 'Assigned', render: (r) => r.assignedUserName ?? '—' }] : []),
            { key: 'cost', header: 'Cost', sortKey: 'cost', className: 'num', render: (r) => formatMoney(r.expectedCost, r.currency) },
          ]} />
      </Card>
      {confirm && (
        <ConfirmDialog danger title={`${confirm === 'cancel' ? 'Cancel' : 'Archive'} ${selected.length} renewal(s)?`} loading={busy}
          message={confirm === 'cancel' ? 'Cancelled renewals stop sending reminders and cannot be completed. History is kept.' : 'Archived renewals are hidden from the default list. History and payments are kept.'}
          confirmLabel={confirm === 'cancel' ? 'Cancel renewals' : 'Archive'} onConfirm={runBulk} onClose={() => setConfirm(null)} />
      )}
    </>
  );
}
