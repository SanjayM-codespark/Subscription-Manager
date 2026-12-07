import { useState } from 'react';
import { workCalendar as api } from '../../api/index.js';
import { apiError } from '../../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { Async, Button, Card, Field } from '../../components/common/ui.jsx';
import { useToast } from '../../components/common/Toast.jsx';
import { formatDate } from '../../utils/format.js';

const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']; // 0 = Monday

/** Working days and public holidays. Rules that avoid days off use these. */
export function WorkCalendarCard() {
  const { workspace, can } = useAuth();
  const toast = useToast();
  const manage = can('reminder_rules.manage');
  const state = useAsync(() => api.get(workspace.id), [workspace.id]);
  const [form, setForm] = useState({ date: '', name: '' });
  const run = async (fn, message) => { try { await fn(); toast.success(message); state.reload(); } catch (e) { toast.error(apiError(e).message); } };
  const add = () => {
    if (!form.date || !form.name.trim()) { toast.error('Give the holiday a date and a name'); return; }
    run(async () => { await api.addHoliday(workspace.id, form); setForm({ date: '', name: '' }); }, 'Holiday added');
  };
  return (
    <Card icon="calendar" title="Working days and public holidays">
      <Async state={state}>
        {(data) => (
          <div className="stack">
            <fieldset>
              <legend>Working days</legend>
              <div className="row">
                {DAYS.map((name, i) => (
                  <label className="checkbox" key={name}>
                    <input type="checkbox" checked={data.workingDays.includes(i)} disabled={!manage}
                      onChange={(e) => run(() => api.saveWeek(workspace.id, e.target.checked ? [...data.workingDays, i] : data.workingDays.filter((d) => d !== i)), 'Working days saved')} /> {name}
                  </label>
                ))}
              </div>
            </fieldset>
            <strong>Public holidays</strong>
            {data.holidays.length === 0 ? <p className="muted" style={{ margin: 0 }}>None entered yet. Add the holidays your company observes.</p> : (
              <ul className="list">
                {data.holidays.map((h) => (
                  <li key={h.id}>
                    <span>{formatDate(h.date)} · {h.name}</span>
                    {manage && <Button size="sm" variant="secondary" icon="delete" aria-label={`Remove ${h.name}`} onClick={() => run(() => api.removeHoliday(workspace.id, h.id), 'Holiday removed')} />}
                  </li>
                ))}
              </ul>
            )}
            {manage && (
              <div className="row">
                <Field label="Holiday date" type="date" value={form.date} onChange={(e) => setForm({ ...form, date: e.target.value })} />
                <Field label="Holiday name" value={form.name} maxLength={100} onChange={(e) => setForm({ ...form, name: e.target.value })} />
                <Button variant="secondary" icon="add" onClick={add}>Add holiday</Button>
              </div>
            )}
          </div>
        )}
      </Async>
    </Card>
  );
}
