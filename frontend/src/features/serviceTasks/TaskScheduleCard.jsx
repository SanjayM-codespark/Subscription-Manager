import { useEffect, useRef, useState } from 'react';
import { serviceTasks as api } from '../../api/index.js';
import { apiError } from '../../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { Button, Card, Field, Spinner } from '../../components/common/ui.jsx';
import { useToast } from '../../components/common/Toast.jsx';

/** The work a service needs. Saved on its own, apart from the rest of the service. */
export function TaskScheduleCard({ serviceId }) {
  const { workspace } = useAuth();
  const toast = useToast();
  const next = useRef(0);
  const row = (i) => ({ key: next.current++, name: i.name, kind: i.kind, everyMonths: i.everyMonths ?? '', offsetDays: i.offsetDays ?? 0, checklist: (i.checklist ?? []).join(', ') });
  const [rows, setRows] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api.schedule(workspace.id, serviceId).then((items) => setRows(items.map(row))).catch((e) => setError(apiError(e).message));
  }, [workspace.id, serviceId]); // eslint-disable-line react-hooks/exhaustive-deps
  const change = (key, patch) => setRows((x) => x.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  const save = async () => {
    setBusy(true); setError('');
    const items = rows.filter((r) => r.name.trim()).map((r) => ({
      name: r.name.trim(), kind: r.kind, everyMonths: r.everyMonths === '' ? null : Number(r.everyMonths), offsetDays: Number(r.offsetDays || 0),
      checklist: r.checklist.split(',').map((c) => c.trim()).filter(Boolean),
    }));
    try { setRows((await api.saveSchedule(workspace.id, serviceId, items)).map(row)); toast.success('Task schedule saved'); }
    catch (e) { setError(apiError(e).message); }
    setBusy(false);
  };
  return (
    <Card icon="calendar" title="Service task schedule">
      <p className="muted">Visits or compliance work this service needs. Tasks are created when a subscription is activated or renewed.</p>
      {error && <div className="form-error" role="alert">{error}</div>}
      {!rows ? (!error && <Spinner />) : (
        <div className="stack">
          {rows.map((r, i) => (
            <div className="row" key={r.key}>
              <Field label={`Task ${i + 1} name`} value={r.name} maxLength={150} onChange={(e) => change(r.key, { name: e.target.value })} />
              <Field label={`Task ${i + 1} type`} as="select" value={r.kind} onChange={(e) => change(r.key, { kind: e.target.value })}><option value="visit">Visit</option><option value="compliance">Compliance</option></Field>
              <Field label={`Task ${i + 1} every (months)`} type="number" min="1" max="120" hint="Empty = once" value={r.everyMonths} onChange={(e) => change(r.key, { everyMonths: e.target.value })} />
              <Field label={`Task ${i + 1} days after start`} type="number" min="0" max="730" value={r.offsetDays} onChange={(e) => change(r.key, { offsetDays: e.target.value })} />
              <Field label={`Task ${i + 1} checklist`} hint="Separate with commas" value={r.checklist} onChange={(e) => change(r.key, { checklist: e.target.value })} />
              <Button type="button" size="sm" variant="secondary" icon="delete" aria-label={`Remove task ${i + 1}`} onClick={() => setRows(rows.filter((x) => x.key !== r.key))} />
            </div>
          ))}
          <div className="row">
            <Button type="button" variant="secondary" icon="add" onClick={() => setRows([...rows, row({ name: '', kind: 'visit' })])}>Add task to schedule</Button>
            <Button type="button" icon="save" loading={busy} onClick={save}>Save task schedule</Button>
          </div>
        </div>
      )}
    </Card>
  );
}
