import { DigestCard } from '../dailyDigest/DigestCard.jsx';
import { ClientMessagesCard } from './ClientMessagesCard.jsx';
import { WorkCalendarCard } from './WorkCalendarCard.jsx';
import { useState } from 'react';
import { subscriptionReminders as api } from '../../api/index.js';
import { apiError } from '../../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { Async, Badge, Button, Card, EmptyState, Field, Modal, PageHeader } from '../../components/common/ui.jsx';
import { DataTable } from '../../components/common/DataTable.jsx';
import { useToast } from '../../components/common/Toast.jsx';
import { formatDateTime } from '../../utils/format.js';

const MESSAGES = {
  renewal: [['upcoming_renewal', 'Upcoming renewal'], ['final_reminder', 'Final reminder'], ['expired', 'Expired']],
  payment: [['payment_due', 'Payment due'], ['overdue', 'Overdue']],
  document: [['document_expiring', 'Document expiring']],
  task: [['task_due', 'Visit or task due']],
};
const ANCHOR = { renewal: 'expiry', payment: 'due date', document: 'document expiry', task: 'task date' };
const RULE_KIND = { renewal: 'Renewal', payment: 'Payment', document: 'Document', task: 'Task' };
const messageName = (code) => Object.values(MESSAGES).flat().find(([k]) => k === code)?.[1] ?? code;

export function stepText(step, type) {
  const anchor = ANCHOR[type];
  const n = Math.abs(step.offsetDays);
  const when = n === 0 ? `on the ${anchor}` : `${n} day${n === 1 ? '' : 's'} ${step.offsetDays < 0 ? 'before' : 'after'} ${anchor}`;
  return `${messageName(step.template)}: ${when}`;
}

export function ReminderRulesPage() {
  const { workspace, can } = useAuth();
  const toast = useToast();
  const manage = can('reminder_rules.manage');
  const state = useAsync(() => Promise.all([api.overview(workspace.id), api.templates(workspace.id)]).then(([overview, templates]) => ({ ...overview, templates })), [workspace.id]);
  const [logPage, setLogPage] = useState(1);
  const log = useAsync(() => api.log(workspace.id, { page: logPage, pageSize: 10 }), [workspace.id, logPage]);
  const [rule, setRule] = useState(null);
  const [wording, setWording] = useState(null);
  const run = async (fn, message) => {
    try { await fn(); if (message) toast.success(message); state.reload(); } catch (e) { toast.error(apiError(e).message); }
  };
  return (
    <>
      <PageHeader icon="reminders" title="Reminder Rules" subtitle="When your clients are reminded about expiry and payment, and what the emails say" />
      <Async state={state}>
        {(data) => (
          <div className="stack">
            <Card icon="email" title="Automatic sending">
              <label className="checkbox">
                <input type="checkbox" checked={data.settings.enabled} disabled={!manage}
                  onChange={(e) => run(() => api.saveSettings(workspace.id, { enabled: e.target.checked, minGapHours: data.settings.minGapHours }), e.target.checked ? 'Automatic reminders are on' : 'Automatic reminders are off')} />
                Send reminders to clients automatically
              </label>
              <p className="muted">{data.settings.enabled ? `On. At least ${data.settings.minGapHours} hours between two reminders to the same client.` : 'Off. Nothing is sent automatically; you can still send a reminder by hand.'}</p>
            </Card>

            <ClientMessagesCard />

            <DigestCard />

            <WorkCalendarCard />

            <Card icon="calendar" title="Rules" pad={false}>
              {manage && (
                <div className="card-body">
                  <Button variant="secondary" icon="add" onClick={() => setRule({ type: 'renewal', name: '', sendTime: '09:00', skipWeekends: true, steps: [] })}>Add rule</Button>
                </div>
              )}
              <DataTable caption="Reminder rules" rows={data.rules} showId={false} columns={[
                { key: 'n', header: 'Rule', render: (r) => <><strong>{r.name}</strong><div className="muted">{RULE_KIND[r.type]}{r.isDefault ? ' · default' : ''} · sent at {r.sendTime}{r.skipWeekends ? ' · not on days off' : ''}</div></> },
                { key: 's', header: 'Reminders', render: (r) => (r.steps.length ? r.steps.map((s) => <div key={s.offsetDays}>{stepText(s, r.type)}</div>) : <span className="muted">None</span>) },
                { key: 'a', header: 'Actions', render: (r) => manage && (
                  <div className="row">
                    <Button size="sm" variant="secondary" icon="edit" aria-label={`Edit ${r.name}`} onClick={() => setRule(r)}>Edit</Button>
                    {!r.isDefault && <Button size="sm" variant="danger" onClick={() => run(() => api.deleteRule(workspace.id, r.id), 'Rule deleted')}>Delete</Button>}
                  </div>
                ) },
              ]} />
            </Card>

            <Card icon="services" title="Rule for each service" pad={false}>
              <DataTable caption="Rule for each service" rows={data.services} showId={false} empty={<EmptyState icon="services" title="No services yet" />} columns={[
                { key: 'n', header: 'Service', render: (s) => s.name },
                ...['renewal', 'payment'].map((type) => ({
                  key: type, header: type === 'renewal' ? 'Renewal rule' : 'Payment rule', render: (s) => (
                    <select aria-label={`${type} rule for ${s.name}`} disabled={!manage} value={s[`${type}RuleId`] ?? ''}
                      onChange={(e) => run(() => api.assignService(workspace.id, s.id, { renewalRuleId: s.renewalRuleId, paymentRuleId: s.paymentRuleId, [`${type}RuleId`]: e.target.value || null }), 'Rule saved')}>
                      <option value="">Default rule</option>
                      {data.rules.filter((r) => r.type === type).map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
                    </select>
                  ),
                })),
              ]} />
            </Card>

            <Card icon="email" title="Message templates" pad={false}>
              <DataTable caption="Message templates" rows={data.templates.map((t) => ({ ...t, id: t.code }))} showId={false} columns={[
                { key: 'n', header: 'Message', render: (t) => <><strong>{t.name}</strong> {t.custom && <Badge tone="info">Changed</Badge>}</> },
                { key: 's', header: 'Subject', render: (t) => t.subject },
                { key: 'a', header: 'Actions', render: (t) => manage && <Button size="sm" variant="secondary" icon="edit" aria-label={`Edit ${t.name} message`} onClick={() => setWording(t)}>Edit</Button> },
              ]} />
            </Card>
          </div>
        )}
      </Async>

      <Card icon="history" title="Reminder log" pad={false}>
        <DataTable caption="Reminder log" rows={log.data?.items} meta={log.data?.meta} onPage={setLogPage} loading={log.loading} error={log.error} onRetry={log.reload} showId={false}
          empty={<EmptyState icon="history" title="No reminders yet" />}
          columns={[
            { key: 'w', header: 'When', render: (n) => formatDateTime(n.sentAt ?? n.createdAt) },
            { key: 'c', header: 'To', render: (n) => <>{n.clientName}<div className="muted">{n.recipient}</div></> },
            { key: 's', header: 'Message', render: (n) => <>{n.templateName}{n.automatic ? '' : ' (by hand)'}<div className="muted">{n.subject}</div></> },
            { key: 'st', header: 'Status', render: (n) => <><Badge tone={n.status === 'sent' ? 'success' : n.status === 'failed' ? 'danger' : 'neutral'}>{n.status}</Badge>{n.error && <div className="muted">{n.error}</div>}</> },
          ]} />
      </Card>

      {rule && <RuleModal rule={rule} onClose={() => setRule(null)} onDone={() => { setRule(null); state.reload(); }} />}
      {wording && <TemplateModal template={wording} onClose={() => setWording(null)} onDone={() => { setWording(null); state.reload(); }} />}
    </>
  );
}

export function RuleModal({ rule, onClose, onDone }) {
  const { workspace } = useAuth();
  const toast = useToast();
  const [v, setV] = useState(() => ({ ...rule, steps: rule.steps.map((s) => ({ days: String(Math.abs(s.offsetDays)), when: s.offsetDays < 0 ? 'before' : 'after', template: s.template, recipients: s.recipients })) }));
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const set = (p) => setV((s) => ({ ...s, ...p }));
  const setStep = (i, p) => set({ steps: v.steps.map((s, n) => (n === i ? { ...s, ...p } : s)) });
  const anchor = ANCHOR[v.type];

  const submit = async (e) => {
    e.preventDefault();
    if (!v.name.trim()) return setError('Give the rule a name');
    if (v.steps.some((s) => !/^\d{1,3}$/.test(s.days) || Number(s.days) > 365)) return setError('Enter the days as a number from 0 to 365');
    const body = {
      name: v.name.trim(), type: v.type, sendTime: v.sendTime, skipWeekends: v.skipWeekends,
      steps: v.steps.map((s) => ({ offsetDays: (s.when === 'before' ? -1 : 1) * Number(s.days) || 0, template: s.template, recipients: s.recipients })),
    };
    setBusy(true); setError('');
    try {
      if (rule.id) await api.updateRule(workspace.id, rule.id, body); else await api.createRule(workspace.id, body);
      toast.success('Rule saved');
      onDone();
    } catch (x) { setError(apiError(x).message); setBusy(false); }
    return undefined;
  };

  return (
    <Modal wide title={rule.id ? `Edit rule: ${rule.name}` : 'Add rule'} onClose={onClose} footer={(
      <><Button variant="secondary" onClick={onClose}>Cancel</Button><Button type="submit" form="rule" icon="save" loading={busy}>Save rule</Button></>
    )}>
      <form id="rule" className="stack" onSubmit={submit} noValidate>
        {error && <div className="form-error" role="alert">{error}</div>}
        <div className="form-grid">
          <Field label="Rule name" required value={v.name} onChange={(e) => set({ name: e.target.value })} />
          <Field label="Type" as="select" disabled={!!rule.id} value={v.type} onChange={(e) => set({ type: e.target.value, steps: [] })}>
            <option value="renewal">Renewal (before the expiry date)</option>
            <option value="payment">Payment (around the invoice due date)</option>
            {v.type === 'document' && <option value="document">Document (before it expires)</option>}
            {v.type === 'task' && <option value="task">Task (before the visit or task date)</option>}
          </Field>
          <Field label="Send time" type="time" value={v.sendTime} onChange={(e) => set({ sendTime: e.target.value })} />
          <label className="checkbox"><input type="checkbox" checked={v.skipWeekends} onChange={(e) => set({ skipWeekends: e.target.checked })} />Move sends off weekends and holidays</label>
        </div>
        {v.steps.map((s, i) => (
          <fieldset key={i} className="form-grid">
            <legend>Reminder {i + 1}</legend>
            <Field label="Days" inputMode="numeric" value={s.days} onChange={(e) => setStep(i, { days: e.target.value })} />
            <Field label="Before or after" as="select" value={s.when} onChange={(e) => setStep(i, { when: e.target.value })}>
              <option value="before">before the {anchor}</option>
              <option value="after">after the {anchor}</option>
            </Field>
            <Field label="Message" as="select" value={s.template} onChange={(e) => setStep(i, { template: e.target.value })}>
              {MESSAGES[v.type].map(([k, l]) => <option key={k} value={k}>{l}</option>)}
            </Field>
            <Field label="Send to" as="select" value={s.recipients} onChange={(e) => setStep(i, { recipients: e.target.value })}>
              <option value="primary">Primary email</option>
              <option value="all">Primary email and contacts</option>
              {['document', 'task'].includes(v.type) && <option value="staff">Our assigned staff</option>}
              {v.type === 'task' && <option value="both">Client and assigned staff</option>}
            </Field>
            <Button type="button" variant="secondary" onClick={() => set({ steps: v.steps.filter((_, n) => n !== i) })}>Remove reminder {i + 1}</Button>
          </fieldset>
        ))}
        {v.steps.length < 12 && <Button type="button" variant="secondary" icon="add" onClick={() => set({ steps: [...v.steps, { days: '7', when: 'before', template: MESSAGES[v.type][0][0], recipients: v.type === 'document' ? 'staff' : v.type === 'task' ? 'both' : 'primary' }] })}>Add reminder</Button>}
      </form>
    </Modal>
  );
}

function TemplateModal({ template, onClose, onDone }) {
  const { workspace } = useAuth();
  const toast = useToast();
  const [v, setV] = useState({ subject: template.subject, body: template.body });
  const [preview, setPreview] = useState(null);
  const [error, setError] = useState('');
  const run = async (fn) => { setError(''); try { await fn(); } catch (x) { setError(apiError(x).message); } };
  return (
    <Modal wide title={`Message: ${template.name}`} onClose={onClose} footer={(
      <>
        {template.custom && <Button variant="secondary" onClick={() => run(async () => { await api.resetTemplate(workspace.id, template.code); toast.success('Original wording restored'); onDone(); })}>Restore original</Button>}
        <Button variant="secondary" onClick={() => run(async () => setPreview(await api.preview(workspace.id, template.code, v)))}>Preview</Button>
        <Button variant="secondary" onClick={() => run(async () => { const r = await api.sendTest(workspace.id, template.code, v); toast.success(`Test sent to ${r.sentTo}`); })}>Send test to me</Button>
        <Button icon="save" onClick={() => run(async () => { await api.saveTemplate(workspace.id, template.code, v); toast.success('Message saved'); onDone(); })}>Save</Button>
      </>
    )}>
      <div className="stack">
        {error && <div className="form-error" role="alert">{error}</div>}
        <Field label="Subject" value={v.subject} onChange={(e) => { setV({ ...v, subject: e.target.value }); setPreview(null); }} />
        <Field label="Message text" as="textarea" rows={10} value={v.body} onChange={(e) => { setV({ ...v, body: e.target.value }); setPreview(null); }} />
        <p className="muted" style={{ margin: 0 }}>You can use: {template.placeholders.map((p) => `{${p}}`).join(' ')}</p>
        {preview && (
          <Card title={preview.sample ? 'Preview with sample data' : 'Preview with your latest record'}>
            <strong>{preview.subject}</strong>
            <p style={{ whiteSpace: 'pre-line' }}>{preview.body}</p>
          </Card>
        )}
      </div>
    </Modal>
  );
}
