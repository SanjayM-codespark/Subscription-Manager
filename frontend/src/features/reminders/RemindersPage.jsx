import { useEffect, useState } from 'react';
import { reminders as api } from '../../api/index.js';
import { apiError } from '../../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { Async, Badge, Button, Card, EmptyState, Field, PageHeader } from '../../components/common/ui.jsx';
import { DataTable } from '../../components/common/DataTable.jsx';
import { useListParams } from '../../hooks/useListParams.js';
import { useToast } from '../../components/common/Toast.jsx';
import { STATUS_TONE, formatDateTime, toneIcon } from '../../utils/format.js';

export function RemindersPage() {
  const { workspace, can } = useAuth();
  const wid = workspace.id;
  const toast = useToast();
  const admin = can('reminders.manage');
  const rules = useAsync(() => api.rules(wid), [wid]);
  const prefs = useAsync(() => api.prefs(wid), [wid]);
  const [days, setDays] = useState('');
  const [channels, setChannels] = useState({ email: true, push: true });
  const [saving, setSaving] = useState(false);
  const [ruleError, setRuleError] = useState('');
  const list = useListParams({ filters: ['status'] });
  const deliveries = useAsync(() => (admin ? api.deliveries(wid, list.query) : Promise.resolve(null)), [wid, list.key, admin]);

  useEffect(() => { if (rules.data) { setDays(rules.data.days.join(', ')); setChannels(rules.data.channels); } }, [rules.data]);

  const saveRules = async (e) => {
    e.preventDefault();
    setRuleError('');
    const list = days.split(',').map((s) => s.trim()).filter(Boolean).map(Number);
    if (!list.length || list.some((n) => !Number.isInteger(n) || n < 0 || n > 365)) { setRuleError('Enter whole numbers of days between 0 and 365, separated by commas.'); return; }
    setSaving(true);
    try { await api.saveRules(wid, { days: list, channels }); toast.success('Reminder schedule saved and re-planned'); rules.reload(); }
    catch (err) { setRuleError(apiError(err).message); } finally { setSaving(false); }
  };

  const savePref = async (patch) => {
    try { await api.savePrefs(wid, { emailEnabled: prefs.data.emailEnabled, pushEnabled: prefs.data.pushEnabled, ...patch }); prefs.reload(); toast.success('Preference saved'); }
    catch (err) { toast.error(apiError(err).message); }
  };
  const sendTest = async () => { try { await api.test(wid); toast.success('Test notification queued. It is delivered by the background worker.'); } catch (err) { toast.error(apiError(err).message); } };

  return (
    <>
      <PageHeader icon="reminders" title="Reminders" subtitle="When and how you are told about upcoming expiries." actions={<Button variant="secondary" icon="send" onClick={sendTest}>Send test notification</Button>} />
      <div className="grid grid-2">
        <Card icon="notifications" title="My notification preferences">
          <Async state={prefs}>{(p) => (
            <div className="stack">
              <label className="checkbox"><input type="checkbox" checked={p.emailEnabled} disabled={!p.workspaceAllows.email} onChange={(e) => savePref({ emailEnabled: e.target.checked })} /> Email reminders {!p.workspaceAllows.email && <Badge>Disabled by workspace</Badge>}</label>
              <label className="checkbox"><input type="checkbox" checked={p.pushEnabled} disabled={!p.workspaceAllows.push} onChange={(e) => savePref({ pushEnabled: e.target.checked })} /> Mobile push reminders {!p.workspaceAllows.push && <Badge>Disabled by workspace</Badge>}</label>
              <p className="muted" style={{ margin: 0 }}>In-app notifications are always on. Register a device under “Devices &amp; alerts” to receive push.</p>
            </div>
          )}</Async>
        </Card>
        <Card icon="calendar" title="Reminder schedule">
          <Async state={rules}>{(r) => (
            <form className="stack" onSubmit={saveRules} noValidate>
              <label className="field">
                <span style={{ fontWeight: 600, fontSize: '.88rem' }}>Days before expiry</span>
                <input value={days} onChange={(e) => setDays(e.target.value)} disabled={!admin} aria-describedby="days-hint" />
                <small id="days-hint" className="muted">Comma-separated, e.g. 30, 7, 1, 0 (0 = on the expiry date). {r.customised ? 'Customised for this workspace.' : 'Using system defaults.'}</small>
              </label>
              {admin && (
                <>
                  <label className="checkbox"><input type="checkbox" checked={channels.email} onChange={(e) => setChannels({ ...channels, email: e.target.checked })} /> Allow email in this workspace</label>
                  <label className="checkbox"><input type="checkbox" checked={channels.push} onChange={(e) => setChannels({ ...channels, push: e.target.checked })} /> Allow push in this workspace</label>
                </>
              )}
              {ruleError && <div className="form-error" role="alert">{ruleError}</div>}
              {admin ? <Button type="submit" icon="save" loading={saving}>Save schedule</Button> : <p className="muted" style={{ margin: 0 }}>Only owners and admins can change the schedule.</p>}
            </form>
          )}</Async>
        </Card>
      </div>
      {admin && (
        <Card icon="history" title="Delivery log (email and push)" pad={false}>
          <div className="filters">
            <Field label="Status" as="select" value={list.values.status} onChange={(e) => list.set({ status: e.target.value })}>
              <option value="">All</option>{['pending', 'processing', 'sent', 'failed', 'skipped', 'cancelled'].map((x) => <option key={x}>{x}</option>)}
            </Field>
          </div>
          <DataTable caption="Deliveries" rows={deliveries.data?.items} meta={deliveries.data?.meta} loading={deliveries.loading} error={deliveries.error} onRetry={deliveries.reload}
            filtered={!!list.values.status} onPage={list.setPage} onPageSize={list.setPageSize}
            empty={<EmptyState icon="send" title="Nothing sent yet" />}
            columns={[
              { key: 't', header: 'Message', render: (n) => n.title },
              { key: 'c', header: 'Channel', render: (n) => n.channel },
              { key: 's', header: 'Status', render: (n) => <Badge tone={STATUS_TONE[n.status]} icon={toneIcon(STATUS_TONE[n.status])}>{n.status}</Badge> },
              { key: 'at', header: 'Attempts', render: (n) => n.attempts },
              { key: 'when', header: 'Scheduled', render: (n) => formatDateTime(n.scheduledFor) },
              { key: 'e', header: 'Detail', render: (n) => n.lastError ?? '—' },
            ]} />
        </Card>
      )}
    </>
  );
}
