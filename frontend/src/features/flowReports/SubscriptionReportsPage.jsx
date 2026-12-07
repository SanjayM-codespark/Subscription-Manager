import { useEffect, useState } from 'react';
import { business, subscriptionReports as api, workspaces as wsApi } from '../../api/index.js';
import { apiError } from '../../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { Async, Button, Card, EmptyState, Field, PageHeader, Spinner } from '../../components/common/ui.jsx';
import { useToast } from '../../components/common/Toast.jsx';
import { downloadBlob, formatDate, formatMoney, formatMonth } from '../../utils/format.js';

const METHODS = [['bank_transfer', 'Bank transfer'], ['duitnow', 'DuitNow'], ['fpx', 'FPX'], ['upi', 'UPI'], ['cash', 'Cash'], ['cheque', 'Cheque'], ['card', 'Card'], ['other', 'Other']];
const RIGHT = ['money', 'number', 'percent'];

export function showValue(value, type, currency) {
  if (value === null || value === undefined || value === '') return '—';
  if (value === 'Total') return value;
  if (type === 'money') return formatMoney(value, currency);
  if (type === 'date') return formatDate(value);
  if (type === 'month') return formatMonth(value);
  if (type === 'percent') return `${value}%`;
  return String(value);
}

export function SubscriptionReportsPage() {
  const { workspace } = useAuth();
  const wid = workspace.id;
  const state = useAsync(async () => {
    const [reports, clients, services, members] = await Promise.all([api.catalog(wid), business.clients.options(wid), business.catalogue.options(wid), wsApi.members(wid)]);
    return { reports, clients, services, members };
  }, [wid]);
  return (
    <>
      <PageHeader icon="reports" title="Subscription Reports" subtitle="Money, renewals, messages and documents" />
      <Async state={state}>{(d) => <Reports {...d} />}</Async>
    </>
  );
}

function Reports({ reports, clients, services, members }) {
  const { workspace } = useAuth();
  const toast = useToast();
  const [key, setKey] = useState(reports[0].key);
  const [filters, setFilters] = useState({});
  const [result, setResult] = useState({ loading: true });
  const [busy, setBusy] = useState('');
  const report = reports.find((r) => r.key === key);
  const needsClient = key === 'statement' && !filters.clientId;
  const query = JSON.stringify(filters);

  useEffect(() => {
    if (needsClient) { setResult({}); return undefined; }
    let current = true;
    setResult({ loading: true });
    api.run(workspace.id, key, JSON.parse(query))
      .then((data) => current && setResult({ data }))
      .catch((e) => current && setResult({ error: apiError(e).message }));
    return () => { current = false; };
  }, [workspace.id, key, query, needsClient]);

  const bind = (name) => ({ value: filters[name] ?? '', onChange: (e) => setFilters({ ...filters, [name]: e.target.value }) });
  const download = async (format) => {
    setBusy(format);
    try { downloadBlob(await api.file(workspace.id, key, { ...filters, format }), `${key}-${result.data.generatedOn}.${format}`); } catch (e) { toast.error(apiError(e).message); }
    setBusy('');
  };
  const has = (name) => report.filters.includes(name);
  // an older answer is never shown under a newly chosen report
  const data = result.data?.key === key ? result.data : null;

  return (
    <>
      <Card>
        <div className="form-grid">
          <Field label="Report" as="select" value={key} onChange={(e) => { setKey(e.target.value); setFilters({}); }} hint={report.description}>
            {reports.map((r) => <option key={r.key} value={r.key}>{r.title}</option>)}
          </Field>
          {has('clientId') && <Field label="Client" as="select" {...bind('clientId')}><option value="">{key === 'statement' ? 'Choose a client' : 'All clients'}</option>{clients.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</Field>}
          {has('from') && <Field label="From" type="date" {...bind('from')} />}
          {has('to') && <Field label="To" type="date" {...bind('to')} />}
          {has('days') && <Field label="Expiring within" as="select" {...bind('days')}><option value="">30 days</option>{['7', '60', '90'].map((n) => <option key={n} value={n}>{n} days</option>)}</Field>}
          {has('serviceId') && <Field label="Service" as="select" {...bind('serviceId')}><option value="">All services</option>{services.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</Field>}
          {has('staffId') && <Field label="Assigned staff" as="select" {...bind('staffId')}><option value="">Everyone</option>{members.map((m) => <option key={m.userId} value={m.userId}>{m.fullName}</option>)}</Field>}
          {has('method') && <Field label="Method" as="select" {...bind('method')}><option value="">All methods</option>{METHODS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</Field>}
          {has('groupBy') && <Field label="Group by" as="select" {...bind('groupBy')}><option value="">Service</option><option value="staff">Staff</option></Field>}
        </div>
      </Card>

      <Card title={report.title} pad={false} actions={data && (
        <div className="row">
          <Button size="sm" variant="secondary" icon="download" loading={busy === 'xlsx'} disabled={!!busy} onClick={() => download('xlsx')}>Excel</Button>
          <Button size="sm" variant="secondary" icon="pdf" loading={busy === 'pdf'} disabled={!!busy} onClick={() => download('pdf')}>PDF</Button>
        </div>
      )}>
        {needsClient && <EmptyState icon="clients" title="Choose a client" text="A statement is for one client." />}
        {result.loading && <Spinner />}
        {result.error && <div className="form-error" role="alert" style={{ margin: '1rem' }}>{result.error}</div>}
        {data && !needsClient && <ReportTable report={data} />}
      </Card>
    </>
  );
}

function ReportTable({ report }) {
  const cls = (c) => (RIGHT.includes(c.type) ? 'num' : undefined);
  return (
    <>
      {report.rows.length === 0 ? <EmptyState icon="reports" title="No records" text="Nothing matches these filters." /> : (
        <div className="table-wrap">
          <table className="table">
            <caption className="sr-only">{report.title}</caption>
            <thead><tr>{report.columns.map((c) => <th key={c.key} className={cls(c)}>{c.label}</th>)}</tr></thead>
            <tbody>
              {report.rows.map((row, i) => <tr key={i}>{report.columns.map((c, j) => <td key={c.key} className={cls(c)}>{showValue(row[j], c.type, report.currency)}</td>)}</tr>)}
              {report.totals && <tr>{report.columns.map((c, j) => <td key={c.key} className={cls(c)}><strong>{report.totals[j] === null ? '' : showValue(report.totals[j], c.type, report.currency)}</strong></td>)}</tr>}
            </tbody>
          </table>
        </div>
      )}
      <p className="legend-note" style={{ padding: '0 1rem 1rem' }}>{report.note}</p>
    </>
  );
}
