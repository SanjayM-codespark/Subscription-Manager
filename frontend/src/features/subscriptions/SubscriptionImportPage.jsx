import { useState } from 'react';
import { Link } from 'react-router-dom';
import { clientImport as api } from '../../api/index.js';
import { apiError } from '../../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { Badge, Button, Card, Field, PageHeader } from '../../components/common/ui.jsx';
import { useToast } from '../../components/common/Toast.jsx';
import { downloadBlob } from '../../utils/format.js';

const STATUS = { ready: ['Ready', 'success'], imported: ['Imported', 'success'], duplicate: ['Duplicate', 'warn'], error: ['Error', 'danger'] };
const SHOWN = 200;
const BACK = '/app/business/subscriptions';

export function SubscriptionImportPage() {
  const { workspace } = useAuth();
  const toast = useToast();
  const wid = workspace.id;
  const [file, setFile] = useState(null);
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const send = async (chosen, commit) => {
    setBusy(true); setError('');
    try {
      const data = await api.sendSubscriptions(wid, chosen, { commit: commit || undefined });
      setResult(data);
      if (commit) toast.success(`${data.counts.imported} imported`);
    } catch (e) { setError(apiError(e).message); }
    setBusy(false);
  };
  const choose = (chosen) => {
    setFile(chosen); setResult(null); setError('');
    if (chosen) send(chosen, false);
  };
  const template = async () => { try { downloadBlob(await api.subscriptionTemplate(wid), 'subscription-import-template.xlsx'); } catch (e) { toast.error(apiError(e).message); } };
  const done = result?.committed;

  return (
    <>
      <PageHeader icon="upload" title="Import subscriptions" subtitle="Load the subscriptions you already have"
        actions={<Link className="btn btn-secondary" to={BACK}>Back to subscriptions</Link>} />
      <Card icon="upload" title="1. Prepare and choose a file">
        <div className="stack">
          <ul style={{ margin: 0 }}>
            <li>Add the clients and services first. Write the client by name or email, and the service by code or name.</li>
            <li><strong>Billed up to</strong>: the last date you have already billed. Periods starting on or before it are never invoiced here.</li>
            <li>Dates can be written as 2027-03-31 or 31/03/2027. Imported subscriptions are active straight away, and no email is sent for the import.</li>
            <li>Automatic reminders, if on, apply to these subscriptions like any other.</li>
          </ul>
          <div><Button variant="secondary" icon="download" onClick={template}>Download blank template</Button></div>
          <Field label="Excel or CSV file" type="file" accept=".xlsx,.csv" hint="Up to 1000 rows and 5 MB. Only the first sheet is read." onChange={(e) => choose(e.target.files?.[0] ?? null)} />
          {error && <div className="form-error" role="alert">{error}</div>}
        </div>
      </Card>
      {result && (
        <Card icon="services" title={done ? 'Result' : '2. Check and import'} pad={false}>
          <div className="stack" style={{ padding: '1rem' }}>
            <p style={{ margin: 0 }} role="status">
              {done ? `${result.counts.imported} imported` : `${result.counts.ready} ready to import`}, {result.counts.duplicate} duplicate, {result.counts.error} with errors, out of {result.total} rows.
            </p>
            <div className="row">
              {!done && <Button icon="confirm" loading={busy} disabled={busy || result.counts.ready === 0} onClick={() => send(file, true)}>Import {result.counts.ready} subscription{result.counts.ready === 1 ? '' : 's'}</Button>}
              {done && <Link className="btn btn-primary" to={BACK}>Go to subscriptions</Link>}
            </div>
          </div>
          <div className="table-wrap">
            <table className="table">
              <caption className="sr-only">Rows in the file</caption>
              <thead><tr><th>Line</th><th>Client</th><th>Service</th><th>Result</th><th>Why</th></tr></thead>
              <tbody>
                {[...result.rows].sort((a, b) => (a.messages.length ? 0 : 1) - (b.messages.length ? 0 : 1)).slice(0, SHOWN).map((r) => (
                  <tr key={r.line}>
                    <td>{r.line}</td><td>{r.client ?? '—'}</td><td>{r.service ?? '—'}</td>
                    <td><Badge tone={STATUS[r.status][1]}>{STATUS[r.status][0]}</Badge></td><td>{r.messages.join('; ')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {result.rows.length > SHOWN && <p className="legend-note" style={{ padding: '0 1rem 1rem' }}>Showing {SHOWN} of {result.rows.length} rows.</p>}
        </Card>
      )}
    </>
  );
}
