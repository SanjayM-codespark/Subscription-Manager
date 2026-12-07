import { useState } from 'react';
import { Link } from 'react-router-dom';
import { serviceTasks as api, workspaces } from '../../api/index.js';
import { apiError } from '../../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { Badge, Button, Field, Modal } from '../../components/common/ui.jsx';
import { useToast } from '../../components/common/Toast.jsx';

export const STATUSES = [['scheduled', 'Scheduled'], ['confirmed', 'Confirmed'], ['in_progress', 'In progress'], ['done', 'Done'],
  ['missed', 'Missed'], ['rescheduled', 'Rescheduled'], ['cancelled', 'Cancelled']];
const TONES = { scheduled: 'info', confirmed: 'info', in_progress: 'warn', done: 'success', missed: 'danger', rescheduled: 'warn', cancelled: 'neutral' };
export const taskTone = (t) => (t.overdue ? 'danger' : TONES[t.status]);
export const taskState = (t) => (t.overdue ? 'Overdue' : STATUSES.find(([k]) => k === t.status)?.[1] ?? t.status);
export const TaskBadge = ({ task }) => <Badge tone={taskTone(task)}>{taskState(task)}</Badge>;

function People({ value, onChange, disabled }) {
  const { workspace } = useAuth();
  const people = useAsync(() => workspaces.members(workspace.id), [workspace.id]);
  return (
    <Field label="Assigned to" as="select" value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
      <option value="">No one</option>
      {(people.data ?? []).map((m) => <option key={m.userId} value={m.userId}>{m.fullName}</option>)}
    </Field>
  );
}

/** Opens one task: status, date, person, notes and the received/pending checklist. */
export function TaskModal({ task, onClose, onSaved }) {
  const { workspace, can } = useAuth();
  const toast = useToast();
  const write = can('tasks.update');
  const [v, setV] = useState({ status: task.status, dueDate: task.dueDate, assignedUserId: task.assignedUserId ?? '', notes: task.notes ?? '', checklist: task.checklist });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const set = (patch) => setV((x) => ({ ...x, ...patch }));
  const save = async () => {
    // only what changed is sent, so a moved date can mark the task "rescheduled"
    const before = { status: task.status, dueDate: task.dueDate, assignedUserId: task.assignedUserId ?? '', notes: task.notes ?? '', checklist: task.checklist };
    const body = Object.fromEntries(Object.entries(v).filter(([k, x]) => JSON.stringify(x) !== JSON.stringify(before[k])));
    if ('assignedUserId' in body) body.assignedUserId = body.assignedUserId || null;
    setBusy(true); setError('');
    try { await api.update(workspace.id, task.id, body); toast.success('Task saved'); onSaved(); } catch (e) { setError(apiError(e).message); setBusy(false); }
  };
  return (
    <Modal title={task.name} onClose={onClose} footer={<><Button variant="secondary" onClick={onClose}>Close</Button>{write && <Button icon="save" loading={busy} onClick={save}>Save task</Button>}</>}>
      <div className="stack">
        {error && <div className="form-error" role="alert">{error}</div>}
        <p style={{ margin: 0 }}>
          <strong>{task.clientName}</strong> · {task.serviceName} · <Link to={`/app/business/subscriptions/${task.subscriptionId}`}>SUB-{String(task.subscriptionNumber).padStart(4, '0')}</Link> <TaskBadge task={task} />
        </p>
        <div className="form-grid">
          <Field label="Status" as="select" value={v.status} disabled={!write} onChange={(e) => set({ status: e.target.value })}>{STATUSES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</Field>
          <Field label="Date" type="date" value={v.dueDate} disabled={!write} onChange={(e) => set({ dueDate: e.target.value })} />
          <People value={v.assignedUserId} disabled={!can('tasks.manage')} onChange={(assignedUserId) => set({ assignedUserId })} />
        </div>
        {v.checklist.length > 0 && (
          <fieldset>
            <legend>Checklist (tick what has been received)</legend>
            {v.checklist.map((c, i) => (
              <label className="checkbox" key={c.name}>
                <input type="checkbox" checked={c.received} disabled={!write} onChange={(e) => set({ checklist: v.checklist.map((x, j) => (j === i ? { ...x, received: e.target.checked } : x)) })} /> {c.name}
              </label>
            ))}
          </fieldset>
        )}
        <Field label="Notes" as="textarea" value={v.notes} disabled={!write} maxLength={4000} onChange={(e) => set({ notes: e.target.value })} />
      </div>
    </Modal>
  );
}

export function AddTaskModal({ subscriptionId, onClose, onSaved }) {
  const { workspace } = useAuth();
  const toast = useToast();
  const [v, setV] = useState({ name: '', kind: 'visit', dueDate: '', assignedUserId: '' });
  const [error, setError] = useState('');
  const set = (patch) => setV((x) => ({ ...x, ...patch }));
  const save = async () => {
    if (!v.name.trim() || !v.dueDate) { setError('Give the task a name and a date'); return; }
    try { await api.create(workspace.id, { ...v, subscriptionId, assignedUserId: v.assignedUserId || null }); toast.success('Task added'); onSaved(); } catch (e) { setError(apiError(e).message); }
  };
  return (
    <Modal title="Add a task" onClose={onClose} footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button icon="add" onClick={save}>Add task</Button></>}>
      <div className="stack">
        {error && <div className="form-error" role="alert">{error}</div>}
        <Field label="Task name" required value={v.name} maxLength={150} onChange={(e) => set({ name: e.target.value })} />
        <div className="form-grid">
          <Field label="Type" as="select" value={v.kind} onChange={(e) => set({ kind: e.target.value })}><option value="visit">Visit</option><option value="compliance">Compliance</option></Field>
          <Field label="Date" type="date" required value={v.dueDate} onChange={(e) => set({ dueDate: e.target.value })} />
          <People value={v.assignedUserId} onChange={(assignedUserId) => set({ assignedUserId })} />
        </div>
      </div>
    </Modal>
  );
}
