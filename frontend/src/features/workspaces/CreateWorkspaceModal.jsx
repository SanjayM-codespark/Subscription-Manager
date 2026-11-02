import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { useNavigate } from 'react-router-dom';
import { workspaces } from '../../api/index.js';
import { apiError } from '../../api/client.js';
import { Button, Field, Modal } from '../../components/common/ui.jsx';
import { CurrencyField } from '../../components/common/CurrencyField.jsx';
import { useToast } from '../../components/common/Toast.jsx';
import { useAuth } from '../auth/AuthContext.jsx';

const schema = z.object({
  name: z.string().trim().min(1, 'Enter a company name').max(200),
  timezone: z.string().min(1, 'Choose a timezone'),
  currency: z.string().trim().length(3, 'Use a 3-letter code, e.g. USD').transform((s) => s.toUpperCase()),
});

const timezones = () => { try { return Intl.supportedValuesOf('timeZone'); } catch { return ['UTC']; } };

export function CreateWorkspaceModal({ onClose }) {
  const { loadWorkspaces, selectWorkspace } = useAuth();
  const toast = useToast();
  const navigate = useNavigate();
  const [serverError, setServerError] = useState('');
  const { register, handleSubmit, formState: { errors, isSubmitting } } = useForm({
    resolver: zodResolver(schema),
    defaultValues: { name: '', timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC', currency: 'USD' },
  });

  const submit = async (values) => {
    setServerError('');
    try {
      const ws = await workspaces.create(values);
      await loadWorkspaces();
      selectWorkspace(ws.id);
      toast.success('Company workspace created');
      onClose();
      navigate('/app');
    } catch (e) {
      setServerError(apiError(e).message);
    }
  };

  return (
    <Modal title="New company workspace" onClose={onClose} footer={(
      <>
        <Button variant="secondary" onClick={onClose}>Cancel</Button>
        <Button type="submit" form="create-ws" icon="company" loading={isSubmitting}>Create workspace</Button>
      </>
    )}>
      <form id="create-ws" className="stack" onSubmit={handleSubmit(submit)} noValidate>
        {serverError && <div className="form-error" role="alert">{serverError}</div>}
        <Field label="Company name" required error={errors.name?.message} {...register('name')} />
        <Field label="Timezone" as="select" error={errors.timezone?.message} hint="Expiry conditions and reminders use this timezone." {...register('timezone')}>
          {timezones().map((t) => <option key={t} value={t}>{t}</option>)}
        </Field>
        <CurrencyField label="Default currency" error={errors.currency?.message} {...register('currency')} />
      </form>
    </Modal>
  );
}
