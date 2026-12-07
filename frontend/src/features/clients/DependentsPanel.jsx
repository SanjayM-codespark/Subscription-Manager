import { useState } from 'react';
import { clientDependents as api } from '../../api/index.js';
import { apiError } from '../../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { Async, Button, ConfirmDialog, EmptyState, Field, Modal } from '../../components/common/ui.jsx';
import { DataTable } from '../../components/common/DataTable.jsx';
import { useToast } from '../../components/common/Toast.jsx';

/** On the subscription form: which student, unit or site this is for. Hidden when the client has none. */
export function DependentPicker({ clientId, value, onChange, error }) {
  const { workspace } = useAuth();
  const state = useAsync(async () => {
    if (!clientId) return [];
    try { return await api.list(workspace.id, clientId); } catch { return []; }
  }, [workspace.id, clientId]);
  const rows = Array.isArray(state.data) ? state.data : [];
  if (!rows.length) return null;
  return (
    <Field label="For (dependent)" as="select" value={value} error={error} onChange={(e) => onChange(e.target.value)}>
      <option value="">The client themselves</option>
      {rows.map((d) => <option key={d.id} value={d.id}>{d.name}{d.kind ? ` (${d.kind})` : ''}</option>)}
    </Field>
  );
}

function DependentModal({ clientId, dependent, onClose, onDone }) {
  const { workspace } = useAuth();
  const toast = useToast();
  const [v, setV] = useState({ name: dependent.name ?? '', kind: dependent.kind ?? '', notes: dependent.notes ?? '' });
  const [error, setError] = useState('');
  const set = (patch) => setV((old) => ({ ...old, ...patch }));
  const save = async () => {
    if (!v.name.trim()) { setError('Enter a name'); return; }
    try {
      if (dependent.id) await api.update(workspace.id, clientId, dependent.id, v);
      else await api.add(workspace.id, clientId, v);
      toast.success('Saved'); onDone();
    } catch (e) { setError(apiError(e).message); }
  };
  return (
    <Modal title={dependent.id ? 'Edit dependent' : 'Add dependent'} onClose={onClose}
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button icon="save" onClick={save}>Save</Button></>}>
      <div className="stack">
        {error && <div className="form-error" role="alert">{error}</div>}
        <Field label="Name" required maxLength={200} value={v.name} onChange={(e) => set({ name: e.target.value })} />
        <Field label="Type (optional)" maxLength={50} hint="For example Student, Unit or Site" value={v.kind} onChange={(e) => set({ kind: e.target.value })} />
        <Field label="Notes (optional)" as="textarea" maxLength={1000} value={v.notes} onChange={(e) => set({ notes: e.target.value })} />
      </div>
    </Modal>
  );
}

export function DependentsPanel({ clientId, writable }) {
  const { workspace } = useAuth();
  const toast = useToast();
  const state = useAsync(() => api.list(workspace.id, clientId), [workspace.id, clientId]);
  const [editing, setEditing] = useState(null);
  const [removing, setRemoving] = useState(null);
  const remove = async () => {
    try { await api.remove(workspace.id, clientId, removing.id); toast.success('Removed'); state.reload(); } catch (e) { toast.error(apiError(e).message); }
    setRemoving(null);
  };
  return (
    <div className="stack">
      <p className="muted" style={{ margin: 0 }}>People or places under this client, such as students of a parent, units of a landlord or sites of a company.</p>
      {writable && <div><Button icon="add" onClick={() => setEditing({})}>Add dependent</Button></div>}
      <Async state={state}>
        {(rows) => (
          <DataTable caption="Dependents" rows={rows ?? []} showId={false} empty={<EmptyState icon="clients" title="No dependents" />}
            columns={[
              { key: 'n', header: 'Name', render: (d) => <><strong>{d.name}</strong>{d.notes && <div className="muted">{d.notes}</div>}</> },
              { key: 'k', header: 'Type', render: (d) => d.kind || '—' },
              { key: 's', header: 'Subscriptions', render: (d) => d.subscriptions },
              { key: 'x', header: '', render: (d) => writable && (
                <div className="row">
                  <Button size="sm" variant="secondary" icon="edit" aria-label={`Edit ${d.name}`} onClick={() => setEditing(d)}>Edit</Button>
                  {d.subscriptions === 0 && <Button size="sm" variant="secondary" icon="delete" aria-label={`Remove ${d.name}`} onClick={() => setRemoving(d)}>Remove</Button>}
                </div>
              ) },
            ]} />
        )}
      </Async>
      {editing && <DependentModal clientId={clientId} dependent={editing} onClose={() => setEditing(null)} onDone={() => { setEditing(null); state.reload(); }} />}
      {removing && <ConfirmDialog danger title={`Remove ${removing.name}?`} message="This cannot be undone." confirmLabel="Remove" onConfirm={remove} onClose={() => setRemoving(null)} />}
    </div>
  );
}
