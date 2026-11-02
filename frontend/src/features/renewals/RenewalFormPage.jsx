import { useEffect, useState } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { useNavigate, useParams } from 'react-router-dom';
import { categories as catApi, renewals as api, workspaces as wsApi } from '../../api/index.js';
import { apiError } from '../../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { Async, Button, Card, Field, PageHeader, Spinner } from '../../components/common/ui.jsx';
import { useToast } from '../../components/common/Toast.jsx';
import { CurrencyField } from '../../components/common/CurrencyField.jsx';
import { FREQUENCIES, todayISO } from '../../utils/format.js';

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Choose a date');
const opt = z.string().trim().max(4000).optional();

export const renewalSchema = z.object({
  name: z.string().trim().min(1, 'Enter a name').max(250),
  categoryId: z.string().optional(),
  vendor: z.string().trim().max(250).optional(),
  referenceNumber: z.string().trim().max(200).optional(),
  description: opt,
  startDate: date,
  expiryDate: date,
  frequency: z.enum(['one_time', 'monthly', 'quarterly', 'semi_annual', 'yearly', 'custom']),
  customIntervalMonths: z.string().optional(),
  expectedCost: z.string().regex(/^\d{1,12}(\.\d{1,2})?$/, 'Enter an amount like 120 or 120.50'),
  currency: z.string().trim().length(3, 'Use a 3-letter code').transform((s) => s.toUpperCase()),
  autoRenew: z.boolean(),
  assignedUserId: z.string().optional(),
  ownerUserId: z.string().optional(),
  contactName: z.string().trim().max(200).optional(),
  contactEmail: z.string().trim().email('Enter a valid email').or(z.literal('')).optional(),
  contactPhone: z.string().trim().max(40).optional(),
  notes: opt,
}).refine((d) => d.expiryDate >= d.startDate, { path: ['expiryDate'], message: 'Expiry cannot be before the start date' })
  .refine((d) => d.frequency !== 'custom' || (Number(d.customIntervalMonths) >= 1 && Number.isInteger(Number(d.customIntervalMonths))), { path: ['customIntervalMonths'], message: 'Enter the interval in whole months' });

/** Form values -> API payload (empty strings become null so fields can be cleared). */
export function toPayload(v) {
  const n = (s) => (s === '' || s === undefined ? null : s);
  return {
    name: v.name, categoryId: n(v.categoryId), vendor: n(v.vendor), referenceNumber: n(v.referenceNumber), description: n(v.description),
    startDate: v.startDate, expiryDate: v.expiryDate, frequency: v.frequency,
    customIntervalMonths: v.frequency === 'custom' ? Number(v.customIntervalMonths) : null,
    expectedCost: v.expectedCost, currency: v.currency, autoRenew: v.autoRenew,
    assignedUserId: n(v.assignedUserId), ownerUserId: n(v.ownerUserId),
    contactName: n(v.contactName), contactEmail: n(v.contactEmail), contactPhone: n(v.contactPhone), notes: n(v.notes),
  };
}

const fromRenewal = (r) => ({
  name: r.name, categoryId: r.categoryId ?? '', vendor: r.vendor ?? '', referenceNumber: r.referenceNumber ?? '', description: r.description ?? '',
  startDate: r.startDate, expiryDate: r.expiryDate, frequency: r.frequency, customIntervalMonths: r.customIntervalMonths ? String(r.customIntervalMonths) : '',
  expectedCost: r.expectedCost, currency: r.currency, autoRenew: r.autoRenew, assignedUserId: r.assignedUserId ?? '', ownerUserId: r.ownerUserId ?? '',
  contactName: r.contactName ?? '', contactEmail: r.contactEmail ?? '', contactPhone: r.contactPhone ?? '', notes: r.notes ?? '',
});

export function RenewalFormPage() {
  const { renewalId } = useParams();
  const { workspace } = useAuth();
  const editing = !!renewalId;
  const existing = useAsync(() => (editing ? api.get(workspace.id, renewalId) : Promise.resolve(null)), [workspace.id, renewalId]);
  return (
    <>
      <PageHeader icon={editing ? 'edit' : 'add'} title={editing ? 'Edit renewal' : 'Add renewal'} />
      <Async state={existing}>{(r) => <RenewalForm initial={r} />}</Async>
    </>
  );
}

export function RenewalForm({ initial }) {
  const { workspace } = useAuth();
  const navigate = useNavigate();
  const toast = useToast();
  const [serverError, setServerError] = useState('');
  const company = workspace.type === 'company';
  const cats = useAsync(() => catApi.list(workspace.id), [workspace.id]);
  const members = useAsync(() => (company ? wsApi.members(workspace.id) : Promise.resolve([])), [workspace.id]);
  const today = todayISO(workspace.timezone);
  const { register, handleSubmit, watch, setError, formState: { errors, isSubmitting } } = useForm({
    resolver: zodResolver(renewalSchema),
    defaultValues: initial ? fromRenewal(initial) : {
      name: '', categoryId: '', vendor: '', referenceNumber: '', description: '', startDate: today, expiryDate: '', frequency: 'yearly',
      customIntervalMonths: '', expectedCost: '0', currency: workspace.defaultCurrency, autoRenew: false, assignedUserId: '', ownerUserId: '',
      contactName: '', contactEmail: '', contactPhone: '', notes: '',
    },
  });
  const frequency = watch('frequency');
  useEffect(() => { window.scrollTo?.(0, 0); }, []);

  // the drop-downs must have their options before the saved values are applied, or they fall back to the first option
  if (cats.loading || members.loading) return <Spinner />;

  const submit = async (values) => {
    setServerError('');
    try {
      const body = toPayload(values);
      const saved = initial ? await api.update(workspace.id, initial.id, body) : await api.create(workspace.id, body);
      toast.success(initial ? 'Renewal updated' : 'Renewal added');
      navigate(`/app/renewals/${saved.id}`);
    } catch (e) {
      const err = apiError(e);
      for (const [field, message] of Object.entries(err.fields)) if (field !== '_') setError(field, { message });
      setServerError(err.message);
    }
  };

  return (
    <form onSubmit={handleSubmit(submit)} noValidate>
      {serverError && <div className="form-error" role="alert" style={{ marginBottom: '1rem' }}>{serverError}</div>}
      <Card icon="info" title="Details">
        <div className="form-grid">
          <Field className="span-2" label="Renewal name" required error={errors.name?.message} {...register('name')} />
          <Field label="Category" as="select" error={errors.categoryId?.message} {...register('categoryId')}>
            <option value="">Uncategorised</option>{(cats.data ?? []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </Field>
          <Field label="Provider / vendor" error={errors.vendor?.message} {...register('vendor')} />
          <Field label="Reference number" error={errors.referenceNumber?.message} {...register('referenceNumber')} />
          <Field label="Auto-renews" as="select" {...register('autoRenew', { setValueAs: (v) => v === true || v === 'true' })}>
            <option value="false">No</option><option value="true">Yes</option>
          </Field>
          <Field className="span-2" label="Description" as="textarea" error={errors.description?.message} {...register('description')} />
        </div>
      </Card>
      <Card icon="calendar" title="Dates and cost">
        <div className="form-grid">
          <Field label="Start date" type="date" required error={errors.startDate?.message} {...register('startDate')} />
          <Field label="Expiry date" type="date" required error={errors.expiryDate?.message} {...register('expiryDate')} />
          <Field label="Renewal frequency" as="select" error={errors.frequency?.message} {...register('frequency')}>
            {FREQUENCIES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </Field>
          {frequency === 'custom' && <Field label="Interval (months)" type="number" min="1" error={errors.customIntervalMonths?.message} {...register('customIntervalMonths')} />}
          <Field label="Expected cost" inputMode="decimal" required error={errors.expectedCost?.message} {...register('expectedCost')} />
          <CurrencyField label="Currency" current={initial?.currency} error={errors.currency?.message} {...register('currency')} />
        </div>
      </Card>
      {company && (
        <Card icon="team" title="Responsibility">
          <div className="form-grid">
            <Field label="Assigned employee" as="select" {...register('assignedUserId')}>
              <option value="">Unassigned</option>{(members.data ?? []).map((m) => <option key={m.userId} value={m.userId}>{m.fullName}</option>)}
            </Field>
            <Field label="Responsible owner" as="select" {...register('ownerUserId')}>
              <option value="">None</option>{(members.data ?? []).map((m) => <option key={m.userId} value={m.userId}>{m.fullName}</option>)}
            </Field>
          </div>
        </Card>
      )}
      <Card icon="email" title="Contact and notes">
        <div className="form-grid">
          <Field label="Business contact" error={errors.contactName?.message} {...register('contactName')} />
          <Field label="Contact email" type="email" error={errors.contactEmail?.message} {...register('contactEmail')} />
          <Field label="Contact phone" error={errors.contactPhone?.message} {...register('contactPhone')} />
          <Field className="span-2" label="Notes" as="textarea" error={errors.notes?.message} {...register('notes')} />
        </div>
      </Card>
      <div className="row">
        <Button type="submit" icon={initial ? 'save' : 'add'} loading={isSubmitting}>{initial ? 'Save changes' : 'Add renewal'}</Button>
        <Button type="button" variant="secondary" icon="close" onClick={() => navigate(-1)}>Cancel</Button>
      </div>
    </form>
  );
}
