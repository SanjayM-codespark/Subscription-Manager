import { clientMessages as api } from '../../api/index.js';
import { apiError } from '../../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { Async, Card } from '../../components/common/ui.jsx';
import { useToast } from '../../components/common/Toast.jsx';

const CHOICES = [['welcome', 'Welcome email when a client is added'], ['activation', 'Email when a subscription is activated'],
  ['cancellation', 'Email when a subscription is cancelled']];

/** The event emails to clients. Each is off until ticked. */
export function ClientMessagesCard() {
  const { workspace, can } = useAuth();
  const toast = useToast();
  const state = useAsync(() => api.get(workspace.id), [workspace.id]);
  const save = async (next) => {
    try { await api.save(workspace.id, next); toast.success('Saved'); state.reload(); } catch (e) { toast.error(apiError(e).message); }
  };
  return (
    <Card icon="email" title="Client emails">
      <Async state={state}>
        {(s) => (
          <div className="stack">
            {CHOICES.map(([key, label]) => (
              <label className="checkbox" key={key}>
                <input type="checkbox" checked={s[key]} disabled={!can('reminder_rules.manage')} onChange={(e) => save({ ...s, [key]: e.target.checked })} /> {label}
              </label>
            ))}
            <p className="muted" style={{ margin: 0 }}>These are separate from automatic reminders. Imported clients get no welcome email. You can change the wording under Message templates.</p>
          </div>
        )}
      </Async>
    </Card>
  );
}
