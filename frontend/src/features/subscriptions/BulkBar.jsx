import { useState } from 'react';
import { business, workspaces as wsApi } from '../../api/index.js';
import { apiError } from '../../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { Button, Field, Modal } from '../../components/common/ui.jsx';
import { useToast } from '../../components/common/Toast.jsx';
import { downloadBlob } from '../../utils/format.js';

const TITLES = { renew: 'Renew', price: 'Increase price', reassign: 'Reassign staff', pause_reminders: 'Pause reminders', resume_reminders: 'Resume reminders' };

function ReassignField({ value, onChange }) {
  const { workspace } = useAuth();
  const members = useAsync(() => wsApi.members(workspace.id), [workspace.id]);
  return (
    <Field label="Assign to" as="select" value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">Unassigned</option>{(members.data ?? []).map((m) => <option key={m.userId} value={m.userId}>{m.fullName}</option>)}
    </Field>
  );
}

function ActionModal({ action, ids, onClose, onDone }) {
  const { workspace } = useAuth();
  const [v, setV] = useState({ percent: '', assignedUserId: '', createInvoice: true, sendConfirmation: false });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const set = (patch) => setV((old) => ({ ...old, ...patch }));

  const submit = async () => {
    const body = { ids, action };
    if (action === 'price') {
      if (!(Number(v.percent) > 0 && Number(v.percent) <= 100)) { setError('Enter a percentage between 0 and 100'); return; }
      body.percent = Number(v.percent);
    }
    if (action === 'reassign') body.assignedUserId = v.assignedUserId || null;
    if (action === 'renew') Object.assign(body, { createInvoice: v.createInvoice, sendConfirmation: v.sendConfirmation });
    setBusy(true); setError('');
    try { setResult(await business.subscriptions.bulk(workspace.id, body)); } catch (e) { setError(apiError(e).message); }
    setBusy(false);
  };

  if (result) {
    return (
      <Modal title={`${TITLES[action]}: ${result.done} done, ${result.failed} not done`} onClose={onDone} footer={<Button onClick={onDone}>Close</Button>}>
        <ul className="stack">{result.results.map((r) => <li key={r.id}><strong>{r.label}</strong>: {r.ok ? '' : 'Not done. '}{r.message}</li>)}</ul>
      </Modal>
    );
  }
  return (
    <Modal title={`${TITLES[action]} for ${ids.length} subscription${ids.length === 1 ? '' : 's'}`} onClose={onClose}
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button disabled={busy} onClick={submit}>{busy ? 'Working…' : TITLES[action]}</Button></>}>
      <div className="stack">
        {error && <div className="form-error" role="alert">{error}</div>}
        {action === 'renew' && <>
          <p style={{ margin: 0 }}>Each one starts its next term at its current price and length.</p>
          <label className="checkbox"><input type="checkbox" checked={v.createInvoice} onChange={(e) => set({ createInvoice: e.target.checked })} /> Make the first invoice of each new term</label>
          <label className="checkbox"><input type="checkbox" checked={v.sendConfirmation} onChange={(e) => set({ sendConfirmation: e.target.checked })} /> Email a renewal confirmation to each client</label>
        </>}
        {action === 'price' && <>
          <Field label="Increase by (%)" required type="number" min="0" max="100" step="0.01" value={v.percent} onChange={(e) => set({ percent: e.target.value })} />
          <p className="muted" style={{ margin: 0 }}>The unit price goes up. Periods already invoiced do not change; periods not yet invoiced use the new price.</p>
        </>}
        {action === 'reassign' && <ReassignField value={v.assignedUserId} onChange={(assignedUserId) => set({ assignedUserId })} />}
        {action === 'pause_reminders' && <p style={{ margin: 0 }}>Their clients get no automatic reminders until you resume. Your own team still gets theirs, and you can still send messages yourself.</p>}
        {action === 'resume_reminders' && <p style={{ margin: 0 }}>Automatic reminders to these clients start again.</p>}
      </div>
    </Modal>
  );
}

/** Actions for the ticked subscriptions. */
export function BulkBar({ ids, onClear, onDone }) {
  const { workspace, can } = useAuth();
  const toast = useToast();
  const [action, setAction] = useState(null);
  if (!ids.length) return null;
  const exportSelected = async () => {
    try { downloadBlob(await business.subscriptions.bulkExport(workspace.id, ids), 'subscriptions.xlsx'); } catch (e) { toast.error(apiError(e).message); }
  };
  const actions = Object.keys(TITLES).filter((k) => can('clients.write') && (k !== 'reassign' || can('clients.assign')));
  return (
    <div className="filters" role="region" aria-label="Actions for selected subscriptions">
      <strong>{ids.length} selected</strong>
      <div className="row">
        {actions.map((k) => <Button key={k} size="sm" variant="secondary" onClick={() => setAction(k)}>{TITLES[k]}</Button>)}
        <Button size="sm" variant="secondary" onClick={exportSelected}>Export</Button>
        <Button size="sm" variant="secondary" onClick={onClear}>Clear</Button>
      </div>
      {action && <ActionModal action={action} ids={ids} onClose={() => setAction(null)} onDone={() => { setAction(null); onDone(); }} />}
    </div>
  );
}
