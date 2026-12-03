import { useEffect, useState } from 'react';
import { platform as api } from '../../api/index.js';
import { apiError } from '../../api/client.js';
import { useAsync } from '../../hooks/useAsync.js';
import { Async, Badge, Button, Card, Field } from '../../components/common/ui.jsx';
import { useToast } from '../../components/common/Toast.jsx';
import { formatDateTime } from '../../utils/format.js';

const AUDIENCES = [['personal', 'Personal plans', 'Customers on a plan without company workspaces'], ['company', 'Business plans', 'Customers whose plan includes company workspaces']];
const move = (list, i, d) => { const next = [...list]; const j = i + d; if (j < 0 || j >= next.length) return list; [next[i], next[j]] = [next[j], next[i]]; return next; };

function StepsEditor({ title, hint, steps, onChange }) {
  const set = (i, patch) => onChange(steps.map((s, k) => (k === i ? { ...s, ...patch } : s)));
  return (
    <Card icon="renewals" title={title}>
      <p className="muted" style={{ marginTop: 0 }}>{hint}. Shown on the in-app Getting started page and in the welcome email.</p>
      <ol className="stack" style={{ paddingLeft: '1.25rem', gap: '1rem' }}>
        {steps.map((s, i) => (
          <li key={i}>
            <div className="stack" style={{ gap: '.5rem' }}>
              <Field label={`Step ${i + 1} title`} value={s.title} maxLength={120} onChange={(e) => set(i, { title: e.target.value })} />
              <Field label="Explanation" as="textarea" value={s.text} maxLength={600} onChange={(e) => set(i, { text: e.target.value })} />
              <Field label="Link inside the app (optional)" value={s.path ?? ''} placeholder="/app/renewals" onChange={(e) => set(i, { path: e.target.value })} />
              <div className="row">
                <Button type="button" size="sm" variant="secondary" icon="prev" aria-label={`Move step ${i + 1} up`} disabled={i === 0} onClick={() => onChange(move(steps, i, -1))}>Up</Button>
                <Button type="button" size="sm" variant="secondary" icon="down" aria-label={`Move step ${i + 1} down`} disabled={i === steps.length - 1} onClick={() => onChange(move(steps, i, 1))}>Down</Button>
                <Button type="button" size="sm" variant="secondary" icon="delete" aria-label={`Remove step ${i + 1}`} disabled={steps.length <= 1} onClick={() => onChange(steps.filter((_, k) => k !== i))}>Remove</Button>
              </div>
            </div>
          </li>
        ))}
      </ol>
      <Button type="button" variant="secondary" icon="add" disabled={steps.length >= 12} onClick={() => onChange([...steps, { title: '', text: '', path: '' }])}>Add step</Button>
    </Card>
  );
}

function Editor({ data, onSaved }) {
  const toast = useToast();
  const [draft, setDraft] = useState(data.content);
  const [saving, setSaving] = useState(false);
  useEffect(() => setDraft(data.content), [data]);
  const dirty = JSON.stringify(draft) !== JSON.stringify(data.content);
  const w = (patch) => setDraft({ ...draft, welcome: { ...draft.welcome, ...patch } });

  const save = async (e) => {
    e.preventDefault();
    setSaving(true);
    try { await api.saveOnboarding(draft); toast.success('Welcome message and steps published'); onSaved(); } catch (err) { const a = apiError(err); toast.error(Object.values(a.fields ?? {})[0] || a.message); } finally { setSaving(false); }
  };
  const reset = async () => {
    try { await api.resetOnboarding(); toast.success('Restored the built-in wording'); onSaved(); } catch (err) { toast.error(apiError(err).message); }
  };

  return (
    <form className="stack" onSubmit={save} noValidate>
      <Card icon="email" title="Welcome email" actions={dirty ? <Badge tone="warn" icon="warning">Unsaved changes</Badge> : <Badge tone={data.customised ? 'success' : 'neutral'} icon="success">{data.customised ? 'Customised' : 'Built-in wording'}</Badge>}>
        <p className="muted" style={{ marginTop: 0 }}>
          Sent once to a new customer when their paid sign-up is activated. Use {data.placeholders.map((p) => <code key={p}>{p} </code>)}
          to insert the customer's name and plan.{data.updatedAt ? ` Last saved ${formatDateTime(data.updatedAt)}.` : ''}
        </p>
        <div className="stack">
          <Field label="Subject" value={draft.welcome.subject} maxLength={200} onChange={(e) => w({ subject: e.target.value })} />
          <Field label="Message before the steps" as="textarea" value={draft.welcome.intro} maxLength={2000} onChange={(e) => w({ intro: e.target.value })} />
          <Field label="Message after the steps (optional)" as="textarea" value={draft.welcome.closing} maxLength={1000} onChange={(e) => w({ closing: e.target.value })} />
        </div>
      </Card>
      {AUDIENCES.map(([key, title, hint]) => (
        <StepsEditor key={key} title={`How to begin: ${title}`} hint={hint} steps={draft.steps[key]}
          onChange={(steps) => setDraft({ ...draft, steps: { ...draft.steps, [key]: steps } })} />
      ))}
      <div className="row">
        <Button type="submit" icon="save" loading={saving} disabled={!dirty}>Publish changes</Button>
        <Button type="button" variant="secondary" icon="retry" disabled={!dirty} onClick={() => setDraft(data.content)}>Discard</Button>
        <Button type="button" variant="secondary" icon="history" disabled={!data.customised} onClick={reset}>Restore built-in wording</Button>
      </div>
    </form>
  );
}

/** Section of System configuration: the welcome email and the how-to-begin steps new customers see. */
export function OnboardingSettings() {
  const state = useAsync(() => api.onboarding(), []);
  return (
    <section aria-label="Welcome and getting started" className="stack">
      <p className="muted" style={{ margin: 0 }}>Changes apply to the next welcome email and immediately on the Getting started page.</p>
      <Async state={state}>{(d) => <Editor data={d} onSaved={state.reload} />}</Async>
    </section>
  );
}
