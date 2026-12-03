import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { apiError } from '../../api/client.js';
import { Button, Field } from '../../components/common/ui.jsx';
import { CurrencyField } from '../../components/common/CurrencyField.jsx';
import { METHODS, todayISO } from '../../utils/format.js';

export const paymentSchema = z.object({
  amount: z.string().regex(/^\d{1,12}(\.\d{1,2})?$/, 'Enter an amount like 120 or 120.50'),
  currency: z.string().trim().length(3, 'Use a 3-letter code').transform((s) => s.toUpperCase()),
  paymentDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Choose the payment date'),
  method: z.enum(['bank_transfer', 'card', 'cash', 'upi', 'other']),
  transactionRef: z.string().trim().max(200).optional(),
  notes: z.string().trim().max(2000).optional(),
  reason: z.string().trim().max(500).optional(),
});

/** Records (or corrects) a payment. `onSubmit(values)` must reject with an axios error on failure. */
export function PaymentForm({ id = 'payment-form', initial, workspace, requireReason, onSubmit, onDone, submitLabel = 'Record payment', hideSubmit }) {
  const [serverError, setServerError] = useState('');
  const schema = requireReason ? paymentSchema.refine((d) => !!d.reason, { path: ['reason'], message: 'Explain why this is being corrected' }) : paymentSchema;
  const { register, handleSubmit, setError, formState: { errors, isSubmitting } } = useForm({
    resolver: zodResolver(schema),
    defaultValues: {
      amount: initial?.amount ?? '', currency: initial?.currency ?? workspace.defaultCurrency, paymentDate: initial?.paymentDate ?? todayISO(workspace.timezone),
      method: initial?.method ?? 'bank_transfer', transactionRef: initial?.transactionRef ?? '', notes: initial?.notes ?? '', reason: '',
    },
  });
  const submit = async (v) => {
    setServerError('');
    try {
      const body = { ...v, transactionRef: v.transactionRef || null, notes: v.notes || null };
      if (!requireReason) delete body.reason;
      await onSubmit(body);
      onDone?.();
    } catch (e) {
      const err = apiError(e);
      for (const [field, message] of Object.entries(err.fields)) if (field !== '_') setError(field, { message });
      setServerError(err.message);
    }
  };
  return (
    <form id={id} className="stack" onSubmit={handleSubmit(submit)} noValidate>
      {serverError && <div className="form-error" role="alert">{serverError}</div>}
      <div className="form-grid">
        <Field label="Amount" inputMode="decimal" required error={errors.amount?.message} {...register('amount')} />
        <CurrencyField label="Currency" current={initial?.currency} error={errors.currency?.message} {...register('currency')} />
        <Field label="Payment date" type="date" required error={errors.paymentDate?.message} {...register('paymentDate')} />
        <Field label="Method" as="select" error={errors.method?.message} {...register('method')}>
          {METHODS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
        </Field>
        <Field className="span-2" label="Transaction reference" error={errors.transactionRef?.message} {...register('transactionRef')} />
        <Field className="span-2" label="Notes" as="textarea" error={errors.notes?.message} {...register('notes')} />
        {requireReason && <Field className="span-2" label="Reason for correction" required error={errors.reason?.message} {...register('reason')} />}
      </div>
      <p className="muted" style={{ margin: 0 }}>Only record payments already made elsewhere. Never enter card numbers or bank credentials.</p>
      {!hideSubmit && <Button type="submit" icon="save" loading={isSubmitting}>{submitLabel}</Button>}
    </form>
  );
}
