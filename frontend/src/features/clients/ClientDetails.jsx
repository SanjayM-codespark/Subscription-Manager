import { useState } from 'react';
import { clientFields as api } from '../../api/index.js';
import { apiError } from '../../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { Async, Button, Card, Field, Modal } from '../../components/common/ui.jsx';
import { useToast } from '../../components/common/Toast.jsx';

const TYPES = [['text', 'Text'], ['number', 'Number'], ['date', 'Date'], ['checkbox', 'Checkbox'], ['dropdown', 'Drop-down']];

export const detailsFrom = (c) => ({
  clientType: c?.clientType ?? '', industry: c?.industry ?? '', whatsapp: c?.whatsapp ?? '', source: c?.source ?? '',
  tags: (c?.tags ?? []).join(', '), custom: c?.custom ?? {},
});

/** What to send: on a new client only what was filled in; on an edit everything, so a cleared box is cleared. */
export function detailsBody(v, editing) {
  const all = {
    clientType: v.clientType || null, industry: v.industry.trim() || null, whatsapp: v.whatsapp.trim() || null, source: v.source.trim() || null,
    tags: v.tags.split(',').map((t) => t.trim()).filter(Boolean), custom: v.custom,
  };
  if (editing) return all;
  return Object.fromEntries(Object.entries(all).filter(([, x]) => x !== null && !(Array.isArray(x) && !x.length) && !(typeof x === 'object' && !Array.isArray(x) && !Object.keys(x).length)));
}

export function ClientDetailsFields({ value, onChange }) {
  const { workspace } = useAuth();
  const own = useAsync(async () => { try { return await api.get(workspace.id); } catch { return []; } }, [workspace.id]);
  const set = (patch) => onChange({ ...value, ...patch });
  const answer = (label, x) => set({ custom: { ...value.custom, [label]: x } });
  return (
    <Card icon="info" title="More details">
      <div className="form-grid">
        <Field label="Client type" as="select" value={value.clientType} onChange={(e) => set({ clientType: e.target.value })}>
          <option value="">Not set</option><option value="company">Company</option><option value="individual">Individual</option>
        </Field>
        <Field label="Industry (optional)" maxLength={100} value={value.industry} onChange={(e) => set({ industry: e.target.value })} />
        <Field label="WhatsApp number (optional)" maxLength={20} value={value.whatsapp} onChange={(e) => set({ whatsapp: e.target.value })} />
        <Field label="Source (optional)" maxLength={100} hint="How they found you, for example Referral" value={value.source} onChange={(e) => set({ source: e.target.value })} />
        <Field className="span-2" label="Tags (optional)" hint="Separate with commas, for example VIP, Evening class" value={value.tags} onChange={(e) => set({ tags: e.target.value })} />
        {(Array.isArray(own.data) ? own.data : []).map((f) => {
          if (f.type === 'checkbox') {
            return <label className="checkbox" key={f.label}><input type="checkbox" checked={value.custom[f.label] === true} onChange={(e) => answer(f.label, e.target.checked)} /> {f.label}</label>;
          }
          if (f.type === 'dropdown') {
            return (
              <Field key={f.label} label={f.label} as="select" value={value.custom[f.label] ?? ''} onChange={(e) => answer(f.label, e.target.value)}>
                <option value="">Not set</option>{f.options.map((o) => <option key={o} value={o}>{o}</option>)}
              </Field>
            );
          }
          return <Field key={f.label} label={f.label} type={f.type === 'date' ? 'date' : 'text'} inputMode={f.type === 'number' ? 'decimal' : undefined} value={value.custom[f.label] ?? ''} onChange={(e) => answer(f.label, e.target.value)} />;
        })}
      </div>
    </Card>
  );
}

/** Rows for the client's overview. Empty ones are left out by the caller. */
export const detailRows = (c) => [
  ['Client type', c.clientType && (c.clientType === 'company' ? 'Company' : 'Individual')], ['Industry', c.industry], ['WhatsApp', c.whatsapp],
  ['Source', c.source], ['Tags', (c.tags ?? []).join(', ')],
  ...Object.entries(c.custom ?? {}).map(([k, v]) => [k, v === true ? 'Yes' : v || null]),
];

function FieldsEditor({ initial, onClose }) {
  const { workspace } = useAuth();
  const toast = useToast();
  const [rows, setRows] = useState(() => initial.map((f, key) => ({ key, label: f.label, type: f.type, options: (f.options ?? []).join(', ') })));
  const [error, setError] = useState('');
  const patch = (key, p) => setRows((all) => all.map((r) => (r.key === key ? { ...r, ...p } : r)));
  const save = async () => {
    try {
      await api.save(workspace.id, rows.filter((r) => r.label.trim()).map((r) => ({
        label: r.label.trim(), type: r.type, options: r.type === 'dropdown' ? r.options.split(',').map((o) => o.trim()).filter(Boolean) : [],
      })));
      toast.success('Client fields saved'); onClose();
    } catch (e) { const x = apiError(e); setError(x.fields?.fields ?? x.message); }
  };
  return (
    <div className="stack">
      <p className="muted" style={{ margin: 0 }}>Extra boxes on the client form for your own business. None of them is compulsory.</p>
      {error && <div className="form-error" role="alert">{error}</div>}
      {rows.map((r, i) => (
        <div className="row" key={r.key}>
          <Field label={`Field ${i + 1} name`} maxLength={100} value={r.label} onChange={(e) => patch(r.key, { label: e.target.value })} />
          <Field label={`Field ${i + 1} type`} as="select" value={r.type} onChange={(e) => patch(r.key, { type: e.target.value })}>{TYPES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</Field>
          {r.type === 'dropdown' && <Field label={`Field ${i + 1} choices`} hint="Separate with commas" value={r.options} onChange={(e) => patch(r.key, { options: e.target.value })} />}
          <Button size="sm" variant="secondary" icon="delete" aria-label={`Remove field ${i + 1}`} onClick={() => setRows((all) => all.filter((x) => x.key !== r.key))} />
        </div>
      ))}
      <div className="row">
        <Button variant="secondary" icon="add" onClick={() => setRows((all) => [...all, { key: Date.now(), label: '', type: 'text', options: '' }])}>Add field</Button>
        <Button icon="save" onClick={save}>Save fields</Button>
      </div>
    </div>
  );
}

export function ClientFieldsModal({ onClose }) {
  const { workspace } = useAuth();
  const state = useAsync(async () => ({ fields: await api.get(workspace.id) }), [workspace.id]);
  return (
    <Modal title="Client fields" onClose={onClose}>
      <Async state={state}>{(d) => <FieldsEditor initial={d.fields} onClose={onClose} />}</Async>
    </Modal>
  );
}
