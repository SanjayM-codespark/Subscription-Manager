import { useEffect, useState } from 'react';
import { platform as api } from '../../api/index.js';
import { apiError } from '../../api/client.js';
import { useAsync } from '../../hooks/useAsync.js';
import { Async, Badge, Button, Card, Field } from '../../components/common/ui.jsx';
import { useToast } from '../../components/common/Toast.jsx';
import { formatDateTime } from '../../utils/format.js';

const MAILS = [
  ['reminder', 'Your own renewals', 'email', 'Sent to the people in a workspace when one of their own renewals is coming up (the email channel of the reminder schedule).'],
  ['client', 'Client reminder', 'clients', 'Sent to a client\'s contacts when a service we sold them is due. Clients never see a link into the app.'],
  ['internal', 'Internal reminder', 'team', 'Sent to our own team about the same client service.'],
  ['invoice', 'Invoice email', 'invoice', 'Sent to a client with the invoice PDF attached: renewal reminders that carry the invoice, and invoices emailed from Invoice Management.'],
];

function MailEditor({ kind, title, icon, intro, value, onChange, placeholders }) {
  const toast = useToast();
  const [preview, setPreview] = useState(null);
  const show = async () => {
    try { setPreview(await api.previewReminderEmail({ kind, subject: value.subject, body: value.body, button: value.button })); } catch (e) { toast.error(apiError(e).message); }
  };
  return (
    <Card icon={icon} title={title}>
      <p className="muted" style={{ marginTop: 0 }}>{intro}</p>
      <div className="stack">
        <Field label="Subject" value={value.subject} maxLength={200} onChange={(e) => onChange({ ...value, subject: e.target.value })} />
        <Field label="Message" as="textarea" rows={kind === 'reminder' ? 3 : 10} value={value.body} maxLength={4000} onChange={(e) => onChange({ ...value, body: e.target.value })}
          hint={kind === 'reminder' ? undefined : 'Separate paragraphs with a blank line. Lines starting with "- " become a list.'} />
        {kind === 'reminder' && <Field label="Button text" value={value.button} maxLength={60} onChange={(e) => onChange({ ...value, button: e.target.value })} />}
        <details>
          <summary>Placeholders you can use</summary>
          <dl className="placeholders">
            {Object.entries(placeholders).map(([k, d]) => <div key={k}><dt><code>{k}</code></dt><dd className="muted">{d}</dd></div>)}
          </dl>
        </details>
        <div className="row"><Button type="button" variant="secondary" icon="view" onClick={show}>Preview with sample data</Button></div>
        {preview && (
          <div className="mail-preview" role="region" aria-label={`${title} preview`}>
            <strong>{preview.subject}</strong>
            <pre style={{ whiteSpace: 'pre-wrap', fontFamily: 'inherit', margin: '.5rem 0 0' }}>{preview.body}</pre>
            {preview.button && <span className="btn btn-primary btn-sm" style={{ marginTop: '.5rem', display: 'inline-block' }}>{preview.button}</span>}
          </div>
        )}
      </div>
    </Card>
  );
}

function Editor({ data, onSaved }) {
  const toast = useToast();
  const [draft, setDraft] = useState(data.content);
  const [saving, setSaving] = useState(false);
  useEffect(() => setDraft(data.content), [data]);
  const dirty = JSON.stringify(draft) !== JSON.stringify(data.content);
  const save = async (e) => {
    e.preventDefault();
    setSaving(true);
    try { await api.saveReminderEmails(draft); toast.success('Reminder emails published'); onSaved(); } catch (err) { const a = apiError(err); toast.error(Object.values(a.fields ?? {})[0] || a.message); } finally { setSaving(false); }
  };
  const reset = async () => {
    try { await api.resetReminderEmails(); toast.success('Restored the built-in wording'); onSaved(); } catch (err) { toast.error(apiError(err).message); }
  };
  return (
    <form className="stack" onSubmit={save} noValidate>
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <p className="muted" style={{ margin: 0 }}>
          Wording of the renewal-due emails. A change applies to the next email sent; reminders already queued for clients are rewritten automatically.
          {data.updatedAt ? ` Last saved ${formatDateTime(data.updatedAt)}.` : ''}
        </p>
        {dirty ? <Badge tone="warn" icon="warning">Unsaved changes</Badge> : <Badge tone={data.customised ? 'success' : 'neutral'} icon="success">{data.customised ? 'Customised' : 'Built-in wording'}</Badge>}
      </div>
      {MAILS.map(([kind, title, icon, intro]) => (
        <MailEditor key={kind} kind={kind} title={title} icon={icon} intro={intro} value={draft[kind]} placeholders={data.placeholders[kind]}
          onChange={(v) => setDraft({ ...draft, [kind]: v })} />
      ))}
      <div className="row">
        <Button type="submit" icon="save" loading={saving} disabled={!dirty}>Publish changes</Button>
        <Button type="button" variant="secondary" icon="retry" disabled={!dirty} onClick={() => setDraft(data.content)}>Discard</Button>
        <Button type="button" variant="secondary" icon="history" disabled={!data.customised} onClick={reset}>Restore built-in wording</Button>
      </div>
    </form>
  );
}

/** Tab of System configuration: the renewal-due emails. */
export function ReminderEmailsSettings() {
  const state = useAsync(() => api.reminderEmails(), []);
  return <Async state={state}>{(d) => <Editor data={d} onSaved={state.reload} />}</Async>;
}
