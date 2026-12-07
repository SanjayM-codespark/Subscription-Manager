import { useState } from 'react';
import { Link } from 'react-router-dom';
import { clientImport as api } from '../../api/index.js';
import { apiError } from '../../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { Badge, Button, Card, Field, PageHeader } from '../../components/common/ui.jsx';
import { useToast } from '../../components/common/Toast.jsx';
import { downloadBlob } from '../../utils/format.js';

const STATUS = { ready: ['Ready', 'success'], imported: ['Imported', 'success'], duplicate: ['Duplicate', 'warn'], error: ['Error', 'danger'] };
const SHOWN = 100;

/** A cell for the error report; text that a spreadsheet would read as a formula is quoted. */
const csvCell = (v) => {
  let s = String(v ?? '');
  if (/^[=+\-@\t\r]/.test(s) && !/^[+-]?[\d\s()-]+$/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
export const errorReport = (result) => [['Line', 'Result', 'Why', ...result.headers],
  ...result.rows.filter((r) => r.status === 'error' || r.status === 'duplicate').map((r) => [r.line, STATUS[r.status][0], r.messages.join('; '), ...r.values])]
  .map((row) => row.map(csvCell).join(',')).join('\r\n');

export function ClientImportPage() {
  const { workspace } = useAuth();
  const toast = useToast();
  const wid = workspace.id;
  const [file, setFile] = useState(null);
  const [result, setResult] = useState(null);
  const [include, setInclude] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [stale, setStale] = useState(false); // the matching changed since the last check

  const send = async (chosen, { mapping, commit = false, duplicates = include } = {}) => {
    setBusy(commit ? 'commit' : 'check'); setError('');
    try {
      const data = await api.send(wid, chosen, { mapping: mapping && JSON.stringify(mapping), commit: commit || undefined, includeDuplicates: duplicates || undefined });
      setResult(data); setStale(false);
      if (commit) toast.success(`${data.counts.imported} client${data.counts.imported === 1 ? '' : 's'} imported`);
    } catch (e) { setError(apiError(e).message); if (!mapping) setResult(null); }
    setBusy('');
  };
  const choose = (chosen) => {
    setFile(chosen); setResult(null); setError('');
    if (!chosen) return;
    if (!/\.(xlsx|csv)$/i.test(chosen.name)) { setError('Choose an .xlsx or .csv file'); return; }
    if (chosen.size > 5 * 1024 * 1024) { setError('The file must be 5 MB or smaller'); return; }
    send(chosen);
  };
  const download = async (get, name) => { try { downloadBlob(await get(), name); } catch (e) { toast.error(apiError(e).message); } };
  const match = (key, value) => {
    const mapping = { ...result.mapping };
    if (value === '') delete mapping[key]; else mapping[key] = Number(value);
    const missing = result.fields.filter((f) => f.required && !(f.key in mapping)).map((f) => f.label);
    setResult({ ...result, mapping, missing }); setStale(true);
  };

  const done = result?.committed;
  const problems = result ? result.counts.error + result.counts.duplicate : 0;

  return (
    <>
      <PageHeader icon="upload" title="Import and export clients" subtitle="Add many clients from Excel or CSV"
        actions={<Link className="btn btn-secondary" to="/app/business/clients">Back to clients</Link>} />

      <Card icon="upload" title="1. Choose a file">
        <div className="stack">
          <div className="row">
            <Button variant="secondary" icon="download" onClick={() => download(() => api.template(wid), 'client-import-template.xlsx')}>Download blank template</Button>
            <Button variant="secondary" icon="download" onClick={() => download(() => api.export(wid), 'clients.xlsx')}>Export current clients</Button>
          </div>
          <Field label="Excel or CSV file" type="file" accept=".xlsx,.csv" hint="Up to 2000 rows and 5 MB. The first line must be the column names. Only the first sheet is read." onChange={(e) => choose(e.target.files?.[0] ?? null)} />
          {error && <div className="form-error" role="alert">{error}</div>}
        </div>
      </Card>

      {result && (
        <>
          {!done && (
            <Card icon="edit" title="2. Match the columns">
              <div className="form-grid">
                {result.fields.map((f) => (
                  <Field key={f.key} label={f.label} required={f.required} as="select" value={result.mapping[f.key] ?? ''} onChange={(e) => match(f.key, e.target.value)}>
                    <option value="">Not in the file</option>
                    {result.headers.map((h, i) => <option key={i} value={i}>{h || `Column ${i + 1}`}</option>)}
                  </Field>
                ))}
              </div>
              <label className="checkbox"><input type="checkbox" checked={include} onChange={(e) => { setInclude(e.target.checked); setStale(true); }} /> Also import rows whose email, phone or registration number is already used</label>
              {stale && <Button icon="confirm" loading={busy === 'check'} onClick={() => send(file, { mapping: result.mapping })}>Check again</Button>}
            </Card>
          )}

          <Card icon="clients" title={done ? 'Result' : '3. Check and import'} pad={false}>
            <div className="stack" style={{ padding: '1rem' }}>
              <p style={{ margin: 0 }} role="status">
                {done ? `${result.counts.imported} imported` : `${result.counts.ready} ready to import`}, {result.counts.duplicate} duplicate, {result.counts.error} with errors, out of {result.total} rows.
              </p>
              {result.missing.length > 0 && <div className="form-error" role="alert">Match a column for: {result.missing.join(', ')}</div>}
              <div className="row">
                {!done && (
                  <Button icon="confirm" loading={busy === 'commit'} disabled={!!busy || stale || result.missing.length > 0 || result.counts.ready === 0} onClick={() => send(file, { mapping: result.mapping, commit: true })}>
                    Import {result.counts.ready} client{result.counts.ready === 1 ? '' : 's'}
                  </Button>
                )}
                {problems > 0 && <Button variant="secondary" icon="csv" onClick={() => downloadBlob(new Blob([`﻿${errorReport(result)}`], { type: 'text/csv;charset=utf-8' }), 'import-problems.csv')}>Download problem rows</Button>}
                {done && <Link className="btn btn-primary" to="/app/business/clients">Go to clients</Link>}
              </div>
            </div>
            <div className="table-wrap">
              <table className="table">
                <caption className="sr-only">Rows in the file</caption>
                <thead><tr><th>Line</th><th>Client</th><th>Email</th><th>Result</th><th>Why</th></tr></thead>
                <tbody>
                  {/* problems first, so they are seen even in a long file */}
                  {[...result.rows].sort((a, b) => (a.messages.length ? 0 : 1) - (b.messages.length ? 0 : 1)).slice(0, SHOWN).map((r) => (
                    <tr key={r.line}>
                      <td>{r.line}</td><td>{r.name ?? '—'}</td><td>{r.email ?? '—'}</td>
                      <td><Badge tone={STATUS[r.status][1]}>{STATUS[r.status][0]}</Badge></td><td>{r.messages.join('; ')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {result.rows.length > SHOWN && <p className="legend-note" style={{ padding: '0 1rem 1rem' }}>Showing {SHOWN} of {result.rows.length} rows.</p>}
          </Card>
        </>
      )}
    </>
  );
}
