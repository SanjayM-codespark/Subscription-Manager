import { useEffect, useState } from 'react';
import { reminders as api, renewals as renewalsApi } from '../../api/index.js';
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
  const [testRenewal, setTestRenewal] = useState('');
  const active = useAsync(() => renewalsApi.list(wid, { status: 'active', pageSize: 100, sort: 'expiry', order: 'asc' }), [wid]);
  const [time, setTime] = useState('09:00');
  const [channels, setChannels] = useState({ email: true, push: true });
  const [saving, setSaving] = useState(false);
  const [ruleError, setRuleError] = useState('');
  const list = useListParams({ filters: ['status'] });
  const deliveries = useAsync(() => (admin ? api.deliveries(wid, list.query) : Promise.resolve(null)), [wid, list.key, admin]);

  useEffect(() => { if (rules.data) { setDays(rules.data.days.join(', ')); setChannels(rules.data.channels); setTime(rules.data.time ?? '09:00'); } }, [rules.data]);

  const saveRules = async (e) => {
    e.preventDefault();
    setRuleError('');
    const list = days.split(',').map((s) => s.trim()).filter(Boolean).map(Number);
    if (!list.length || list.some((n) => !Number.isInteger(n) || n < 0 || n > 365)) { setRuleError('Enter whole numbers of days between 0 and 365, separated by commas.'); return; }
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) { setRuleError('Choose the time of day the reminders should be sent.'); return; }
    setSaving(true);
    try { await api.saveRules(wid, { days: list, channels, time }); toast.success('Reminder schedule saved and re-planned'); rules.reload(); }
    catch (err) { setRuleError(apiError(err).message); } finally { setSaving(false); }
  };

  const savePref = async (patch) => {
    try { await api.savePrefs(wid, { emailEnabled: prefs.data.emailEnabled, pushEnabled: prefs.data.pushEnabled, ...patch }); prefs.reload(); toast.success('Preference saved'); }
    catch (err) { toast.error(apiError(err).message); }
  };
  const sendTest = async () => { try { await api.test(wid, testRenewal); toast.success('Test queued. The background worker delivers it within a few seconds, and your browser shows it within 30 seconds.'); } catch (err) { toast.error(apiError(err).message); } };

  return (
    <>
      <PageHeader icon="reminders" title="Reminders" subtitle="When and how you are told about upcoming expiries." />
      <Card icon="send" title="Try it: send yourself a test">
        <div className="row" style={{ alignItems: 'flex-end' }}>
          <Field label="Message" as="select" value={testRenewal} onChange={(e) => setTestRenewal(e.target.value)} style={{ minWidth: 260 }}>
            <option value="">A plain test message</option>
            {(active.data?.items ?? []).map((r) => <option key={r.id} value={r.id}>Reminder wording for: {r.name} (due {r.expiryDate})</option>)}
          </Field>
          <Button icon="send" onClick={sendTest}>Send test</Button>
        </div>
        <p className="muted" style={{ margin: '.75rem 0 0' }}>You get it by email, in the bell and as a browser alert, exactly like a real reminder. It can be sent as often as you like. A real reminder is sent only once for each renewal and reminder day, so it cannot be repeated.</p>
      </Card>
      <div className="grid grid-2">
        <Card icon="notifications" title="My notification preferences">
          <Async state={prefs}>{(p) => (
            <div className="stack">
              <label className="checkbox"><input type="checkbox" checked={p.emailEnabled} disabled={!p.workspaceAllows.email} onChange={(e) => savePref({ emailEnabled: e.target.checked })} /> Email reminders {!p.workspaceAllows.email && <Badge>Disabled by workspace</Badge>}</label>
              <label className="checkbox"><input type="checkbox" checked={p.pushEnabled} disabled={!p.workspaceAllows.push} onChange={(e) => savePref({ pushEnabled: e.target.checked })} /> Browser alerts {!p.workspaceAllows.push && <Badge>Disabled by workspace</Badge>}</label>
              <p className="muted" style={{ margin: 0 }}>In-app notifications are always on. Turn on notifications in this browser under “Devices &amp; alerts” to receive browser alerts.</p>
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
              <Field label="Time of day" type="time" value={time} onChange={(e) => setTime(e.target.value)} disabled={!admin} required
                hint={`Reminders are sent at this time in the workspace timezone (${r.timezone}). If that time has already passed on a reminder day, it is sent right away. Changing the time only affects reminders that have not been sent yet: one already sent today is not sent again.`} />
              {admin && (
                <>
                  <label className="checkbox"><input type="checkbox" checked={channels.email} onChange={(e) => setChannels({ ...channels, email: e.target.checked })} /> Allow email in this workspace</label>
                  <label className="checkbox"><input type="checkbox" checked={channels.push} onChange={(e) => setChannels({ ...channels, push: e.target.checked })} /> Allow browser alerts in this workspace</label>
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
