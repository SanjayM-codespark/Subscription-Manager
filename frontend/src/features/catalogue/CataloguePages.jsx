import { TaskScheduleCard } from '../serviceTasks/TaskScheduleCard.jsx';
import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { business } from '../../api/index.js';
import { apiError } from '../../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { useDebouncedValue, useListParams } from '../../hooks/useListParams.js';
import { Async, Badge, Button, Card, EmptyState, Field, PageHeader } from '../../components/common/ui.jsx';
import { DataTable } from '../../components/common/DataTable.jsx';
import { useToast } from '../../components/common/Toast.jsx';
import { formatMoney } from '../../utils/format.js';
import { PRESETS } from './presets.js';
import { setUpFromPreset } from './presetSetup.js';

const BASE = '/app/business/catalogue';
const CYCLES = [['monthly', 'Monthly'], ['quarterly', 'Quarterly'], ['half_yearly', 'Half-yearly'], ['yearly', 'Yearly'], ['one_time', 'One-time'], ['custom', 'Every N months']];
const FIELD_TYPES = [['text', 'Text'], ['number', 'Number'], ['date', 'Date'], ['checkbox', 'Checkbox'], ['dropdown', 'Drop-down']];
const cycleLabel = (s) => (s.billingCycle === 'custom' ? `Every ${s.cycleMonths} months` : CYCLES.find(([k]) => k === s.billingCycle)?.[1]);

export function CataloguePage() {
  const { workspace, can } = useAuth();
  const toast = useToast();
  const list = useListParams({ filters: ['status'] });
  const [search, setSearch] = useDebouncedValue(list.values.q, (q) => list.set({ q }));
  const state = useAsync(() => business.catalogue.list(workspace.id, list.query), [workspace.id, list.key]);
  const write = can('catalogue.write');

  const toggle = async (s) => {
    try {
      await business.catalogue.setActive(workspace.id, s.id, !s.isActive);
      toast.success(s.isActive ? 'Service switched off' : 'Service switched on');
      state.reload();
    } catch (e) { toast.error(apiError(e).message); }
  };

  return (
    <>
      <PageHeader icon="services" title="Service Catalogue" subtitle="Set up each service once, then reuse it for every client"
        actions={write && <Link className="btn btn-primary" to={`${BASE}/new`}>Add service</Link>} />
      <Card pad={false}>
        <div className="filters">
          <Field label="Search" type="search" placeholder="Name or code" value={search} onChange={(e) => setSearch(e.target.value)} />
          <Field label="Status" as="select" value={list.values.status} onChange={(e) => list.set({ status: e.target.value })}>
            <option value="">All</option><option value="active">Active</option><option value="inactive">Inactive</option>
          </Field>
        </div>
        <DataTable caption="Service catalogue" rows={state.data?.items} meta={state.data?.meta} loading={state.loading} error={state.error} onRetry={state.reload}
          filtered={!!(list.values.q || list.values.status)} onPage={list.setPage} onPageSize={list.setPageSize}
          empty={<EmptyState icon="services" title="No services found" text="Add a service to start your catalogue." />}
          columns={[
            { key: 'name', header: 'Service', render: (s) => (write ? <Link to={`${BASE}/${s.id}`}><strong>{s.name}</strong></Link> : <strong>{s.name}</strong>) },
            { key: 'code', header: 'Code', render: (s) => s.code },
            { key: 'cat', header: 'Category', render: (s) => s.categoryName ?? 'Uncategorised' },
            { key: 'price', header: 'Default price', className: 'num', render: (s) => formatMoney(s.defaultPrice, s.currency) },
            { key: 'cycle', header: 'Billing', render: cycleLabel },
            { key: 'term', header: 'Term', render: (s) => (s.termMonths ? `${s.termMonths} months` : 'Open-ended') },
            { key: 'st', header: 'Status', render: (s) => (s.isActive ? <Badge tone="success">Active</Badge> : <Badge tone="neutral">Inactive</Badge>) },
            ...(write ? [{ key: 'act', header: '', render: (s) => <Button size="sm" variant="secondary" icon={s.isActive ? 'cancel' : 'confirm'} onClick={() => toggle(s)}>{s.isActive ? 'Switch off' : 'Switch on'}</Button> }] : []),
          ]} />
      </Card>
    </>
  );
}

export function CatalogueFormPage() {
  const { serviceId } = useParams();
  const { workspace } = useAuth();
  const wid = workspace.id;
  const state = useAsync(async () => {
    const [service, categories] = await Promise.all([serviceId ? business.catalogue.get(wid, serviceId) : null, business.categories.list(wid)]);
    return { service, categories };
  }, [wid, serviceId]);
  return (
    <>
      <PageHeader icon={serviceId ? 'edit' : 'add'} title={serviceId ? 'Edit catalogue service' : 'Add catalogue service'} />
      <Async state={state}>{({ service, categories }) => <CatalogueForm initial={service} categories={categories} />}</Async>
      {serviceId && <TaskScheduleCard serviceId={serviceId} />}
    </>
  );
}

const EMPTY = {
  name: '', code: '', categoryId: '', description: '', defaultPrice: '', taxApplicable: false, billingCycle: 'monthly', cycleMonths: '', termMonths: '12',
  billingMode: 'advance', invoiceLeadDays: '7', paymentTermsDays: '7', graceDays: '0', fields: [], documents: [],
};

let rowId = 0;
const keyed = (value) => { rowId += 1; return { ...value, key: rowId }; };
const fieldRow = (f) => keyed({ ...f, options: (f.options ?? []).join(', ') });
const docRow = (name) => keyed({ name });

const fromService = (s) => ({
  ...EMPTY, ...Object.fromEntries(Object.keys(EMPTY).map((k) => [k, s[k] ?? ''])),
  taxApplicable: s.taxApplicable, termMonths: s.termMonths ? String(s.termMonths) : '', fields: s.fields.map(fieldRow), documents: s.documents.map(docRow),
});

function CatalogueForm({ initial, categories }) {
  const { workspace, can } = useAuth();
  const [preset, setPreset] = useState(null);
  const [setUp, setSetUp] = useState(true);
  const maySetUp = can('reminder_rules.manage');
  const navigate = useNavigate();
  const toast = useToast();
  const [v, setV] = useState(() => (initial ? fromService(initial) : EMPTY));
  const [errors, setErrors] = useState({});
  const [serverError, setServerError] = useState('');
  const [saving, setSaving] = useState(false);

  const set = (patch) => setV((old) => ({ ...old, ...patch }));
  const bind = (name) => ({ value: v[name], error: errors[name], onChange: (e) => set({ [name]: e.target.value }) });
  const setRow = (list, key, patch) => setV((old) => ({ ...old, [list]: old[list].map((r) => (r.key === key ? { ...r, ...patch } : r)) }));
  const dropRow = (list, key) => setV((old) => ({ ...old, [list]: old[list].filter((r) => r.key !== key) }));

  const applyPreset = (key) => {
    const p = PRESETS.find((x) => x.key === key);
    setPreset(p ?? null);
    if (!p) return;
    set({ name: p.name, code: p.code, billingCycle: p.billingCycle, cycleMonths: '', termMonths: p.termMonths, fields: p.fields.map(fieldRow), documents: p.documents.map(docRow) });
  };

  const submit = async (e) => {
    e.preventDefault();
    const missing = {};
    if (!v.name.trim()) missing.name = 'Enter the service name';
    if (!v.code.trim()) missing.code = 'Enter a short code';
    if (String(v.defaultPrice).trim() === '') missing.defaultPrice = 'Enter the default price';
    if (v.billingCycle === 'custom' && !v.cycleMonths) missing.cycleMonths = 'Enter the number of months';
    setErrors(missing);
    setServerError('');
    if (Object.keys(missing).length) return;
    const body = {
      name: v.name, code: v.code, categoryId: v.categoryId || null, description: v.description || null, defaultPrice: String(v.defaultPrice).trim(),
      taxApplicable: v.taxApplicable, billingCycle: v.billingCycle, cycleMonths: v.billingCycle === 'custom' ? Number(v.cycleMonths) : null,
      termMonths: v.termMonths ? Number(v.termMonths) : null, billingMode: v.billingMode, invoiceLeadDays: Number(v.invoiceLeadDays || 0),
      paymentTermsDays: Number(v.paymentTermsDays || 0), graceDays: Number(v.graceDays || 0),
      // rows left blank are ignored
      fields: v.fields.filter((f) => f.label.trim()).map((f) => ({
        label: f.label, type: f.type, required: f.required, options: f.type === 'dropdown' ? f.options.split(',').map((o) => o.trim()).filter(Boolean) : [],
      })),
      documents: v.documents.map((d) => d.name.trim()).filter(Boolean),
    };
    setSaving(true);
    try {
      if (initial) await business.catalogue.update(workspace.id, initial.id, body);
      else {
        const made = await business.catalogue.create(workspace.id, body);
        if (preset && setUp && maySetUp) {
          // the service is already saved, so a failure here is reported but does not keep the form open
          try { await setUpFromPreset(workspace.id, made.id, preset); } catch (err) { toast.error(`Service saved, but the reminders and tasks were not set up: ${apiError(err).message}`); }
        }
      }
      toast.success(initial ? 'Service updated' : 'Service added');
      navigate(BASE);
    } catch (err) {
      const x = apiError(err);
      setErrors(x.fields ?? {});
      setServerError(x.message);
      setSaving(false);
    }
  };

  return (
    <form onSubmit={submit} noValidate>
      {serverError && <div className="form-error" role="alert" style={{ marginBottom: '1rem' }}>{serverError}</div>}
      {!initial && (
        <Card icon="categories" title="Start from a preset">
          <Field label="Business type" as="select" defaultValue="" hint="Fills the form below. You can change everything." onChange={(e) => applyPreset(e.target.value)}>
            <option value="">Blank service</option>{PRESETS.map((p) => <option key={p.key} value={p.key}>{p.label}</option>)}
          </Field>
          {preset && maySetUp && (
            <label className="checkbox">
              <input type="checkbox" checked={setUp} onChange={(e) => setSetUp(e.target.checked)} /> Also set up reminder days ({preset.renewal.join(', ')} from expiry{preset.payment ? `; ${preset.payment.join(', ')} from payment due` : ''}){preset.tasks.length ? ` and the task "${preset.tasks[0].name}"` : ''}
            </label>
          )}
        </Card>
      )}
      <Card icon="services" title="Basic details">
        <div className="form-grid">
          <Field label="Service name" required maxLength={200} {...bind('name')} />
          <Field label="Code" required maxLength={30} hint="Letters, numbers, - and _" {...bind('code')} />
          <Field label="Category" as="select" {...bind('categoryId')}>
            <option value="">Uncategorised</option>{categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </Field>
          <Field label={`Default price (${initial?.currency ?? workspace.defaultCurrency})`} required inputMode="decimal" {...bind('defaultPrice')} />
          <Field className="span-2" label="Description" as="textarea" {...bind('description')} />
          <label className="checkbox span-2"><input type="checkbox" checked={v.taxApplicable} onChange={(e) => set({ taxApplicable: e.target.checked })} /> Tax applies to this service</label>
        </div>
      </Card>
      <Card icon="calendar" title="Billing and term">
        <div className="form-grid">
          <Field label="Billing cycle" as="select" {...bind('billingCycle')}>{CYCLES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</Field>
          {v.billingCycle === 'custom' && <Field label="Months between bills" type="number" min="1" {...bind('cycleMonths')} />}
          <Field label="Term length (months)" type="number" min="1" hint="Leave empty for open-ended: billed until cancelled" {...bind('termMonths')} />
          <Field label="Billing mode" as="select" {...bind('billingMode')}><option value="advance">In advance</option><option value="arrears">In arrears</option></Field>
          <Field label="Invoice lead days" type="number" min="0" {...bind('invoiceLeadDays')} />
          <Field label="Payment terms (days)" type="number" min="0" {...bind('paymentTermsDays')} />
          <Field label="Grace days" type="number" min="0" {...bind('graceDays')} />
        </div>
      </Card>
      <Card icon="edit" title="Service detail fields">
        <p className="muted">Extra information asked for on each subscription, for example the unit number.</p>
        {errors.fields && <div className="form-error" role="alert">{errors.fields}</div>}
        <div className="stack">
          {v.fields.map((f, i) => (
            <div className="row" key={f.key}>
              <Field label={`Field ${i + 1} name`} value={f.label} maxLength={100} onChange={(e) => setRow('fields', f.key, { label: e.target.value })} />
              <Field label={`Field ${i + 1} type`} as="select" value={f.type} onChange={(e) => setRow('fields', f.key, { type: e.target.value })}>{FIELD_TYPES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</Field>
              {f.type === 'dropdown' && <Field label={`Field ${i + 1} choices`} hint="Separate with commas" value={f.options} onChange={(e) => setRow('fields', f.key, { options: e.target.value })} />}
              <label className="checkbox"><input type="checkbox" checked={f.required} onChange={(e) => setRow('fields', f.key, { required: e.target.checked })} /> Required</label>
              <Button type="button" size="sm" variant="secondary" icon="delete" aria-label={`Remove field ${i + 1}`} onClick={() => dropRow('fields', f.key)} />
            </div>
          ))}
          <div><Button type="button" variant="secondary" icon="add" onClick={() => set({ fields: [...v.fields, fieldRow({ label: '', type: 'text', required: false })] })}>Add field</Button></div>
        </div>
      </Card>
      <Card icon="attach" title="Required documents">
        <p className="muted">Subscriptions with a missing document are flagged.</p>
        {errors.documents && <div className="form-error" role="alert">{errors.documents}</div>}
        <div className="stack">
          {v.documents.map((d, i) => (
            <div className="row" key={d.key}>
              <Field label={`Document ${i + 1}`} value={d.name} maxLength={150} onChange={(e) => setRow('documents', d.key, { name: e.target.value })} />
              <Button type="button" size="sm" variant="secondary" icon="delete" aria-label={`Remove document ${i + 1}`} onClick={() => dropRow('documents', d.key)} />
            </div>
          ))}
          <div><Button type="button" variant="secondary" icon="add" onClick={() => set({ documents: [...v.documents, docRow('')] })}>Add document</Button></div>
        </div>
      </Card>
      <div className="row">
        <Button type="submit" icon="save" loading={saving}>Save service</Button>
        <Link className="btn btn-secondary" to={BASE}>Cancel</Link>
      </div>
    </form>
  );
}
