import { useState } from 'react';
import { business, serviceTasks as api, workspaces } from '../../api/index.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { Async, Button, Card, EmptyState, Field, PageHeader } from '../../components/common/ui.jsx';
import { formatDate, todayISO } from '../../utils/format.js';
import { TaskBadge, TaskModal, taskTone } from './TaskModals.jsx';

const iso = (d) => d.toISOString().slice(0, 10);
const day = (text) => new Date(`${text}T00:00:00Z`);
const plus = (text, n) => { const d = day(text); d.setUTCDate(d.getUTCDate() + n); return iso(d); };

/** First and last day shown for a view, and the date one step before or after. */
export function range(view, at) {
  if (view === 'day') return { from: at, to: at, prev: plus(at, -1), next: plus(at, 1) };
  if (view === 'week') {
    const from = plus(at, -((day(at).getUTCDay() + 6) % 7)); // weeks start on Monday
    return { from, to: plus(from, 6), prev: plus(at, -7), next: plus(at, 7) };
  }
  const d = day(at);
  const first = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
  const month = (n) => iso(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, 1)));
  return { from: iso(first), to: plus(month(1), -1), prev: month(-1), next: month(1) };
}

export function ServiceTasksPage() {
  const { workspace, can } = useAuth();
  const wid = workspace.id;
  const today = todayISO(workspace.timezone);
  const [view, setView] = useState('month');
  const [at, setAt] = useState(today);
  const [who, setWho] = useState('');
  const [service, setService] = useState('');
  const [open, setOpen] = useState(null);
  const { from, to, prev, next } = range(view, at);
  const state = useAsync(() => api.list(wid, { from, to, assignedUserId: who, serviceId: service }), [wid, from, to, who, service]);
  const people = useAsync(() => workspaces.members(wid), [wid]);
  const seesCatalogue = can('catalogue.read');
  const services = useAsync(() => (seesCatalogue ? business.catalogue.options(wid) : Promise.resolve([])), [wid, seesCatalogue]);
  const label = view === 'month' ? day(from).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' })
    : view === 'week' ? `${formatDate(from)} to ${formatDate(to)}` : formatDate(from);

  const item = (t) => (
    <button type="button" key={t.id} className={`cal-item cal-${taskTone(t) === 'neutral' ? 'info' : taskTone(t)}`} style={{ border: 0, textAlign: 'left', cursor: 'pointer' }}
      title={`${t.clientName}: ${t.name}`} onClick={() => setOpen(t)}>
      <strong>{t.clientName}</strong> {t.name}
    </button>
  );
  const blanks = (day(from).getUTCDay() + 6) % 7;

  return (
    <>
      <PageHeader icon="calendar" title="Service Tasks" subtitle="Visits and compliance work" actions={(
        <>
          <Button variant="secondary" icon="prev" aria-label="Earlier" onClick={() => setAt(prev)} />
          <Button variant="secondary" onClick={() => setAt(today)}>Today</Button>
          <Button variant="secondary" icon="forward" aria-label="Later" onClick={() => setAt(next)} />
        </>
      )} />
      <Card>
        <div className="filters">
          <Field label="View" as="select" value={view} onChange={(e) => setView(e.target.value)}><option value="month">Month</option><option value="week">Week</option><option value="day">Day</option></Field>
          <Field label="Assigned to" as="select" value={who} onChange={(e) => setWho(e.target.value)}>
            <option value="">Everyone</option>
            {(people.data ?? []).map((m) => <option key={m.userId} value={m.userId}>{m.fullName}</option>)}
          </Field>
          {seesCatalogue && (
            <Field label="Service" as="select" value={service} onChange={(e) => setService(e.target.value)}>
              <option value="">All services</option>
              {(services.data ?? []).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </Field>
          )}
        </div>
      </Card>
      <Card title={label} icon="calendar">
        <Async state={state}>
          {(tasks) => (
            <div className="stack">
              {view === 'month' && (
                <div className="cal" role="grid" aria-label={label}>
                  {['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((d) => <div key={d} className="cal-head" role="columnheader">{d}</div>)}
                  {Array.from({ length: blanks }, (_, i) => <div key={`b${i}`} role="gridcell" className="cal-cell is-blank" />)}
                  {Array.from({ length: day(to).getUTCDate() }, (_, i) => {
                    const date = plus(from, i);
                    const items = tasks.filter((t) => t.dueDate === date);
                    return (
                      <div key={date} role="gridcell" className={`cal-cell ${date === today ? 'is-today' : ''} ${items.length ? 'has-items' : ''}`}>
                        <div className="cal-day">{i + 1}</div>
                        {items.map(item)}
                      </div>
                    );
                  })}
                </div>
              )}
              {tasks.length === 0 ? <EmptyState icon="calendar" title="No tasks in this period" /> : (
                <ul className="list">
                  {tasks.map((t) => (
                    <li key={t.id}>
                      <span><strong>{formatDate(t.dueDate)}</strong> · {t.clientName} · {t.name} <span className="muted">({t.assignedName ?? 'no one'}{t.subscriptionSuspended ? ', subscription suspended' : ''})</span> <TaskBadge task={t} /></span>
                      <Button size="sm" variant="secondary" aria-label={`Open ${t.name} for ${t.clientName} on ${t.dueDate}`} onClick={() => setOpen(t)}>Open</Button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </Async>
      </Card>
      {open && <TaskModal task={open} onClose={() => setOpen(null)} onSaved={() => { setOpen(null); state.reload(); }} />}
    </>
  );
}
