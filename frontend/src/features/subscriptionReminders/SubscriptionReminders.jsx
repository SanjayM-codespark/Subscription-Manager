import { useState } from 'react';
import { subscriptionReminders as api } from '../../api/index.js';
import { apiError } from '../../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { Async, Badge, Button, Card, EmptyState, Field } from '../../components/common/ui.jsx';
import { DataTable } from '../../components/common/DataTable.jsx';
import { useToast } from '../../components/common/Toast.jsx';
import { formatDate } from '../../utils/format.js';

/** On the subscription page: which rules apply, what is coming up, skip one, or send one now. */
export function SubscriptionReminders({ subscriptionId }) {
  const { workspace, can } = useAuth();
  const toast = useToast();
  const state = useAsync(() => api.forSubscription(workspace.id, subscriptionId), [workspace.id, subscriptionId]);
  const [code, setCode] = useState('upcoming_renewal');
  const write = can('reminders.send');
  const run = async (fn, message) => {
    try { const r = await fn(); if (message) toast.success(message(r)); state.reload(); } catch (e) { toast.error(apiError(e).message); }
  };
  return (
    <Card icon="reminders" title="Reminders">
      <Async state={state}>
        {(data) => {
          const assign = (key, value) => run(() => api.assign(workspace.id, subscriptionId, {
            renewalRuleId: data.renewalRuleId, paymentRuleId: data.paymentRuleId, [key]: value || null,
          }), () => 'Rule saved');
          const ruleSelect = (type, key, label) => (
            <Field label={label} as="select" disabled={!can('reminder_rules.manage')} value={data[key] ?? ''} onChange={(e) => assign(key, e.target.value)}>
              <option value="">Same as the service</option>
              {data.rules.filter((r) => r.type === type).map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
            </Field>
          );
          return (
            <div className="stack">
              {!data.enabled && <p className="muted" style={{ margin: 0 }}>Automatic sending is switched off. Switch it on under Reminder Rules.</p>}
              <div className="form-grid">
                {ruleSelect('renewal', 'renewalRuleId', 'Renewal rule')}
                {ruleSelect('payment', 'paymentRuleId', 'Payment rule')}
              </div>
              <DataTable caption="Upcoming reminders" rows={data.upcoming.map((u) => ({ ...u, id: `${u.type}-${u.taskId ?? ''}${u.anchorDate}-${u.offsetDays}` }))} showId={false}
                empty={<EmptyState icon="reminders" title="No upcoming reminders" />}
                columns={[
                  { key: 'd', header: 'Send date', render: (u) => formatDate(u.sendDate) },
                  { key: 'm', header: 'Message', render: (u) => <>{u.templateName}<div className="muted">{u.type === 'task' ? `Task on ${formatDate(u.anchorDate)}` : u.type === 'renewal' ? `Expiry ${formatDate(u.anchorDate)}` : `Due ${formatDate(u.anchorDate)}${u.invoiceNumber ? ` · ${u.invoiceNumber}` : ''}`}</div></> },
                  { key: 's', header: 'Status', render: (u) => (u.skipped ? <Badge tone="neutral">Skipped</Badge> : u.needsInvoice ? <Badge tone="warn">Needs an invoice</Badge> : <Badge tone="info">Planned</Badge>) },
                  { key: 'a', header: 'Actions', render: (u) => write && u.type !== 'task' && (
                    <Button size="sm" variant="secondary" onClick={() => run(() => api.skip(workspace.id, subscriptionId, { type: u.type, offsetDays: u.offsetDays, anchorDate: u.anchorDate, skipped: !u.skipped }))}>
                      {u.skipped ? 'Restore' : 'Skip'}
                    </Button>
                  ) },
                ]} />
              {write && (
                <div className="row">
                  <Field label="Send a renewal message now" as="select" value={code} onChange={(e) => setCode(e.target.value)}>
                    <option value="upcoming_renewal">Upcoming renewal</option>
                    <option value="final_reminder">Final reminder</option>
                    <option value="expired">Expired</option>
                  </Field>
                  <Button variant="secondary" icon="send" onClick={() => run(() => api.sendNow(workspace.id, { template: code, subscriptionId }), (r) => `Reminder queued for ${r.recipients.join(', ')}`)}>Send now</Button>
                </div>
              )}
            </div>
          );
        }}
      </Async>
    </Card>
  );
}
