import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { Link, Navigate, useNavigate } from 'react-router-dom';
import { apiError } from '../../api/client.js';
import { Button, Field, Spinner } from '../../components/common/ui.jsx';
import { AuthShell, applyServerError } from '../auth/pages.jsx';
import { useOperator } from './OperatorContext.jsx';

const MIN = 12;

/** Operator sign-in. Operators are separate accounts from customers and have their own credentials. */
export function OperatorLoginPage() {
  const { login, operator, loading } = useOperator();
  const navigate = useNavigate();
  const [serverError, setServerError] = useState('');
  const { register, handleSubmit, formState: { errors, isSubmitting } } = useForm({
    resolver: zodResolver(z.object({ email: z.string().trim().email('Enter a valid email'), password: z.string().min(1, 'Enter your password') })),
  });
  if (loading) return <Spinner />;
  if (operator?.mustChangePassword) return <OperatorChangePassword />;
  if (operator) return <Navigate to="/platform" replace />;
  const submit = async (v) => {
    setServerError('');
    try {
      const o = await login(v);
      if (!o.mustChangePassword) navigate('/platform', { replace: true });
    } catch (e) { setServerError(apiError(e).message); }
  };
  return (
    <AuthShell title="Operator sign in" footer={<>Looking for your renewals? <Link to="/login">Customer sign in</Link></>}>
      <form className="stack" onSubmit={handleSubmit(submit)} noValidate>
        {serverError && <div className="form-error" role="alert">{serverError}</div>}
        <Field label="Operator email" type="email" autoComplete="username" error={errors.email?.message} {...register('email')} />
        <Field label="Password" type="password" autoComplete="current-password" error={errors.password?.message} {...register('password')} />
        <Button type="submit" icon="signin" loading={isSubmitting}>Sign in</Button>
      </form>
    </AuthShell>
  );
}

const changeSchema = z.object({
  currentPassword: z.string().min(1, 'Enter your temporary password'),
  newPassword: z.string().min(MIN, `Use at least ${MIN} characters`).max(128),
  confirm: z.string(),
}).refine((d) => d.newPassword === d.confirm, { path: ['confirm'], message: 'Passwords do not match' });

/** Shown instead of the console until the temporary password issued by the server shell is replaced. */
export function OperatorChangePassword() {
  const { operator, changePassword, logout } = useOperator();
  const navigate = useNavigate();
  const [serverError, setServerError] = useState('');
  const { register, handleSubmit, setError, formState: { errors, isSubmitting } } = useForm({ resolver: zodResolver(changeSchema) });
  const submit = async (v) => {
    setServerError('');
    try { await changePassword({ currentPassword: v.currentPassword, newPassword: v.newPassword }); navigate('/platform', { replace: true }); }
    catch (e) { setServerError(applyServerError(e, setError)); }
  };
  return (
    <AuthShell title="Choose a new password" footer={<>Signed in as {operator.email}. <Button type="button" variant="secondary" size="sm" icon="signout" onClick={logout}>Sign out</Button></>}>
      <p className="muted">Your temporary password must be replaced before you can use the operator console.</p>
      <form className="stack" onSubmit={handleSubmit(submit)} noValidate>
        {serverError && <div className="form-error" role="alert">{serverError}</div>}
        <Field label="Temporary password" type="password" autoComplete="current-password" error={errors.currentPassword?.message} {...register('currentPassword')} />
        <Field label="New password" type="password" autoComplete="new-password" hint={`At least ${MIN} characters`} error={errors.newPassword?.message} {...register('newPassword')} />
        <Field label="Confirm new password" type="password" autoComplete="new-password" error={errors.confirm?.message} {...register('confirm')} />
        <Button type="submit" icon="save" loading={isSubmitting}>Save and continue</Button>
      </form>
    </AuthShell>
  );
}
