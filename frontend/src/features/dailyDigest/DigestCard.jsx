import { useState } from 'react';
import { dailyDigest as api } from '../../api/index.js';
import { apiError } from '../../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { Async, Button, Card, Field } from '../../components/common/ui.jsx';
import { useToast } from '../../components/common/Toast.jsx';

/** The morning summary to the team. Saved on its own, apart from the client reminders. */
export function DigestCard() {
  const { workspace, can } = useAuth();
  const toast = useToast();
  const manage = can('reminder_rules.manage');
  const state = useAsync(() => api.get(workspace.id), [workspace.id]);
  const [busy, setBusy] = useState(false);
  const save = async (next) => {
    try { await api.save(workspace.id, next); toast.success(next.enabled ? `Daily summary is on, at ${next.sendTime}` : 'Daily summary is off'); state.reload(); }
    catch (e) { toast.error(apiError(e).message); }
  };
  const sendNow = async () => {
    setBusy(true);
    try { const r = await api.sendToMe(workspace.id); toast.success(r.sent ? `Today's summary was sent to ${r.sentTo}` : 'There is nothing to report today, so no email was sent'); }
    catch (e) { toast.error(apiError(e).message); }
    setBusy(false);
  };
  return (
    <Card icon="email" title="Daily summary for your team">
      <Async state={state}>
        {(s) => (
          <div className="stack">
            <p className="muted" style={{ margin: 0 }}>One email each morning with subscriptions expiring soon, overdue invoices, tasks and failed emails. Owners, Admins and Managers see everything; Staff see only their own records.</p>
            <label className="checkbox">
              <input type="checkbox" checked={s.enabled} disabled={!manage} onChange={(e) => save({ ...s, enabled: e.target.checked })} /> Send the daily summary
            </label>
            <Field label="Time of day" type="time" disabled={!manage} defaultValue={s.sendTime} key={s.sendTime}
              onBlur={(e) => { if (e.target.value && e.target.value !== s.sendTime) save({ ...s, sendTime: e.target.value }); }} />
            {manage && <div><Button variant="secondary" icon="send" loading={busy} onClick={sendNow}>Send today&apos;s summary to me</Button></div>}
          </div>
        )}
      </Async>
    </Card>
  );
}
