import { useState } from 'react';
import { serviceTasks as api } from '../../api/index.js';
import { apiError } from '../../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { Async, Button, Card, EmptyState } from '../../components/common/ui.jsx';
import { DataTable } from '../../components/common/DataTable.jsx';
import { useToast } from '../../components/common/Toast.jsx';
import { formatDate } from '../../utils/format.js';
import { AddTaskModal, TaskBadge, TaskModal } from './TaskModals.jsx';

/** The visits and compliance tasks of one subscription. */
export function TasksPanel({ subscriptionId, status }) {
  const { workspace, can } = useAuth();
  const toast = useToast();
  const state = useAsync(() => api.list(workspace.id, { subscriptionId }), [workspace.id, subscriptionId, status]);
  const [open, setOpen] = useState(null); // a task, or 'add'
  const manage = can('tasks.manage');
  const done = () => { setOpen(null); state.reload(); };
  const generate = async () => {
    try { const r = await api.generate(workspace.id, subscriptionId); toast.success(r.added ? `${r.added} task${r.added === 1 ? '' : 's'} created` : 'The tasks are already up to date'); state.reload(); }
    catch (e) { toast.error(apiError(e).message); }
  };
  return (
    <Card icon="calendar" title="Service tasks">
      <Async state={state}>
        {(tasks) => (
          <div className="stack">
            {manage && status !== 'cancelled' && (
              <div className="row">
                <Button variant="secondary" icon="add" onClick={() => setOpen('add')}>Add task</Button>
                {!['draft', 'suspended'].includes(status) && <Button variant="secondary" icon="retry" onClick={generate}>Create from service schedule</Button>}
              </div>
            )}
            <DataTable caption="Service tasks" rows={tasks ?? []} showId={false}
              empty={<EmptyState icon="calendar" title="No tasks" text="Tasks appear when the service has a task schedule and the subscription is active." />}
              columns={[
                { key: 'd', header: 'Date', render: (t) => formatDate(t.dueDate) },
                { key: 'n', header: 'Task', render: (t) => <><strong>{t.name}</strong><div className="muted">{t.kind === 'visit' ? 'Visit' : 'Compliance'}{t.checklist.length > 0 ? ` · ${t.checklist.filter((c) => c.received).length} of ${t.checklist.length} received` : ''}</div></> },
                { key: 'a', header: 'Assigned to', render: (t) => t.assignedName ?? '—' },
                { key: 's', header: 'Status', render: (t) => <TaskBadge task={t} /> },
                { key: 'x', header: '', render: (t) => <Button size="sm" variant="secondary" aria-label={`Open ${t.name} ${t.dueDate}`} onClick={() => setOpen(t)}>Open</Button> },
              ]} />
          </div>
        )}
      </Async>
      {open === 'add' && <AddTaskModal subscriptionId={subscriptionId} onClose={() => setOpen(null)} onSaved={done} />}
      {open && open !== 'add' && <TaskModal task={open} onClose={() => setOpen(null)} onSaved={done} />}
    </Card>
  );
}
