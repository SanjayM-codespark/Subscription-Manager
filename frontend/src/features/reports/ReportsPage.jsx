import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { categories as catApi, reports, workspaces as wsApi } from '../../api/index.js';
import { apiError } from '../../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { useListParams } from '../../hooks/useListParams.js';
import { Button, Card, EmptyState, ErrorState, Field, PageHeader, Spinner } from '../../components/common/ui.jsx';
import { DataTable } from '../../components/common/DataTable.jsx';
import { useToast } from '../../components/common/Toast.jsx';
import { Icon } from '../../components/common/Icon.jsx';
import { downloadBlob, formatDate, formatDateTime } from '../../utils/format.js';

const looksLikeDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
const looksLikeTs = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v);
const cell = (v) => (v === null || v === undefined ? '—' : typeof v === 'boolean' ? (v ? 'Yes' : 'No') : looksLikeTs(v) ? formatDateTime(v) : looksLikeDate(v) ? formatDate(v) : String(v));
const STATUS_LABEL = { active: 'Active', cancelled: 'Cancelled', archived: 'Archived', current: 'Current', completed: 'Completed', lapsed: 'Lapsed' };
const FILTERS = ['from', 'to', 'categoryId', 'status', 'assignedUserId', 'currency'];

export function ReportsPage() {
  const { workspace } = useAuth();
  const toast = useToast();
  const wid = workspace.id;
  const catalog = useAsync(() => reports.catalog(wid), [wid]);
  const cats = useAsync(() => catApi.list(wid), [wid]);
  const members = useAsync(() => (workspace.type === 'company' ? wsApi.members(wid) : Promise.resolve([])), [wid, workspace.type]);
  // report type and filters live in the URL, so a filtered report survives a reload and can be shared
  const list = useListParams({ filters: ['type', ...FILTERS], defaults: { type: 'upcoming' } });
  const { type, ...f } = list.values;
  const def = catalog.data?.find((r) => r.type === type) ?? null;
  const [exporting, setExporting] = useState(false);

  // only the filters this report supports, and only values that are valid for it
  const active = useMemo(() => {
    if (!def) return {};
    const out = {};
    if (def.filters.dateRange) { if (f.from) out.from = f.from; if (f.to) out.to = f.to; }
    if (f.categoryId) out.categoryId = f.categoryId;
    if (def.filters.assignee && f.assignedUserId) out.assignedUserId = f.assignedUserId;
    if (f.currency) out.currency = f.currency;
    if (def.filters.status && def.filters.status.includes(f.status)) out.status = f.status;
    return out;
  }, [def, f.from, f.to, f.categoryId, f.assignedUserId, f.currency, f.status]);
  const dateError = active.from && active.to && active.from > active.to ? '"From" must not be after "To"' : '';
  const key = JSON.stringify([wid, type, active]);
  const state = useAsync(() => (def && !def.locked && !dateError ? reports.run(wid, type, active) : Promise.resolve(null)), [key, !!def, def?.locked, dateError]);
  // the list of currencies belongs to the workspace, so keep the last one we saw while a report reloads or is empty
  const seenCurrencies = useRef([]);
  useEffect(() => { if (state.data?.currencies) seenCurrencies.current = state.data.currencies; }, [state.data]);
  const currencies = state.data?.currencies ?? seenCurrencies.current;
  const filterCount = Object.keys(active).length;

  // changing a filter applies it immediately; switching report drops filters the new report cannot use
  const change = (patch) => list.set({ type, ...f, ...patch });
  // list.set merges into the URL, so every filter is named: kept ones with their value, dropped ones as ''
  const pickReport = (next) => {
    const nextDef = catalog.data.find((r) => r.type === next);
    list.set({
      type: next, categoryId: f.categoryId, currency: f.currency,
      from: nextDef.filters.dateRange ? f.from : '', to: nextDef.filters.dateRange ? f.to : '',
      assignedUserId: nextDef.filters.assignee ? f.assignedUserId : '',
      status: nextDef.filters.status?.includes(f.status) ? f.status : '',
    });
  };
  const clear = () => list.set({ type, from: '', to: '', categoryId: '', status: '', assignedUserId: '', currency: '' });

  const exportCsv = async () => {
    setExporting(true);
    try { downloadBlob(await reports.csv(wid, type, active), `${type}-${new Date().toISOString().slice(0, 10)}.csv`); }
    catch (e) { toast.error(apiError(e).message); } finally { setExporting(false); }
  };

  if (catalog.loading) return <Spinner />;
  if (catalog.error) return <ErrorState message={catalog.error} onRetry={catalog.reload} />;
  if (!def) return <EmptyState icon="reports" title="Unknown report" text="Choose a report from the list." action={<Button onClick={() => list.set({ type: 'upcoming' })}>Open Upcoming renewals</Button>} />;
  if (def.locked) {
    return (
      <>
        <PageHeader icon="reports" title="Reports" />
        <Card>
          <Field label="Report" as="select" value={type} onChange={(e) => pickReport(e.target.value)}>{catalog.data.map((r) => <option key={r.type} value={r.type} disabled={r.locked && r.type !== type}>{r.title}{r.locked ? ' (upgrade needed)' : ''}</option>)}</Field>
          <EmptyState icon="lock" title={`${def.title} is not in your plan`} text="Cost, payment, completion and assignment reports are part of the Professional and Business plans." action={<Link className="btn btn-primary" to="/app/subscription"><Icon name="plans" />See plans</Link>} />
        </Card>
      </>
    );
  }
  const fl = def.filters;

  return (
    <>
      <PageHeader icon="reports" title="Reports" actions={<Button variant="secondary" icon="csv" loading={exporting} disabled={!!dateError} onClick={exportCsv}>Export CSV</Button>} />
      <Card pad={false}>
        <div className="filters" role="group" aria-label="Report filters">
          <Field label="Report" as="select" value={type} onChange={(e) => pickReport(e.target.value)}>{catalog.data.map((r) => <option key={r.type} value={r.type} disabled={r.locked && r.type !== type}>{r.title}{r.locked ? ' (upgrade needed)' : ''}</option>)}</Field>
          {fl.dateRange && <Field label="From" type="date" value={f.from} max={f.to || undefined} onChange={(e) => change({ from: e.target.value })} />}
          {fl.dateRange && <Field label="To" type="date" value={f.to} min={f.from || undefined} error={dateError} onChange={(e) => change({ to: e.target.value })} />}
          {fl.category && (
            <Field label="Category" as="select" value={f.categoryId} onChange={(e) => change({ categoryId: e.target.value })}>
              <option value="">All categories</option>{(cats.data ?? []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </Field>
          )}
          {fl.status && (
            <Field label="Status" as="select" value={active.status ?? ''} onChange={(e) => change({ status: e.target.value })}>
              <option value="">Any status</option>{fl.status.map((s) => <option key={s} value={s}>{STATUS_LABEL[s] ?? s}</option>)}
            </Field>
          )}
          {fl.assignee && (
            <Field label="Assigned to" as="select" value={f.assignedUserId} onChange={(e) => change({ assignedUserId: e.target.value })}>
              <option value="">Anyone</option>{(members.data ?? []).map((m) => <option key={m.userId} value={m.userId}>{m.fullName}</option>)}
            </Field>
          )}
          {fl.currency && (
            <Field label="Currency" as="select" value={f.currency} onChange={(e) => change({ currency: e.target.value })}>
              <option value="">All currencies</option>
              {[...new Set([...currencies, ...(f.currency ? [f.currency] : [])])].map((c) => <option key={c} value={c}>{c}</option>)}
            </Field>
          )}
          <div className="filter-actions">
            <Button variant="secondary" icon="close" disabled={!filterCount} onClick={clear}>Clear filters{filterCount ? ` (${filterCount})` : ''}</Button>
          </div>
        </div>
        {state.loading && !state.data && <Spinner />}
        {state.error && <ErrorState message={state.error} onRetry={state.reload} />}
        {state.data && (
          <div className={state.loading ? 'is-stale' : ''} aria-busy={state.loading}>
            <DataTable caption={state.data.title} rowKey="n" rows={state.data.rows.map((row, n) => ({ n, number: n + 1, row }))} filtered={filterCount > 0}
              empty={<EmptyState icon="search" title="No data for these filters" text={filterCount ? 'Widen the date range or clear a filter.' : 'There is nothing to report yet.'} action={filterCount ? <Button variant="secondary" icon="close" onClick={clear}>Clear filters</Button> : null} />}
              columns={state.data.columns.map((c, j) => ({ key: c, header: c, render: (x) => cell(x.row[j]) }))} />
          </div>
        )}
      </Card>
    </>
  );
}
