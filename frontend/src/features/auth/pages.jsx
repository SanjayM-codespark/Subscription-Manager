import { useEffect, useRef, useState } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { Link, Navigate, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { auth, workspaces } from '../../api/index.js';
import { apiError } from '../../api/client.js';
import { Async, Button, Field, Spinner } from '../../components/common/ui.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { Icon } from '../../components/common/Icon.jsx';
import { useAuth } from './AuthContext.jsx';

const password = z.string().min(10, 'Use at least 10 characters').max(128, 'Use at most 128 characters');
export const phoneSchema = z.string().trim().regex(/^\+?[0-9][0-9 ()-]{5,18}[0-9]$/, 'Enter a valid phone number, for example +91 98765 43210');

export function AuthShell({ title, children, footer }) {
  return (
    <div className="auth-wrap">
      <div className="auth-card">
        <Link to="/" className="brand"><span className="brand-mark" aria-hidden><Icon name="confirm" /></span> Subscription Manager</Link>
        <h1>{title}</h1>
        {children}
        {footer && <p className="muted" style={{ marginTop: '1.25rem' }}>{footer}</p>}
      </div>
    </div>
  );
}

/** Maps server-side field errors onto react-hook-form, returns a general message otherwise. */
export function applyServerError(err, setError) {
  const e = apiError(err);
  let mapped = false;
  for (const [field, message] of Object.entries(e.fields || {})) {
    if (field !== '_') { setError(field, { message }); mapped = true; }
  }
  return mapped ? '' : e.message;
}

export function LoginPage() {
  const { login, user, loading } = useAuth();
  const navigate = useNavigate();
  const loc = useLocation();
  const [serverError, setServerError] = useState('');
  const [unverified, setUnverified] = useState(null); // email awaiting verification
  const { register, handleSubmit, formState: { errors, isSubmitting } } = useForm({
    resolver: zodResolver(z.object({ email: z.string().trim().email('Enter a valid email'), password: z.string().min(1, 'Enter your password') })),
  });
  if (loading) return <Spinner />;
  const dest = loc.state?.from || '/app';
  if (user) return <Navigate to={dest} replace />;
  const submit = async (v) => {
    setServerError('');
    try { await login(v); navigate(dest, { replace: true }); } catch (e) {
      const err = apiError(e);
      if (err.code === 'EMAIL_NOT_VERIFIED') setUnverified(v.email.trim().toLowerCase()); else setServerError(err.message);
    }
  };
  if (unverified) return <CheckEmail email={unverified} onBack={() => setUnverified(null)} signingIn />;
  return (
    <AuthShell title="Sign in" footer={<>New here? <a href={`${import.meta.env.BASE_URL}#pricing`}>See plans and pricing</a></>}>
      <form className="stack" onSubmit={handleSubmit(submit)} noValidate>
        {serverError && <div className="form-error" role="alert">{serverError}</div>}
        <Field label="Email" type="email" autoComplete="email" error={errors.email?.message} {...register('email')} />
        <Field label="Password" type="password" autoComplete="current-password" error={errors.password?.message} {...register('password')} />
        <Button type="submit" icon="signin" loading={isSubmitting}>Sign in</Button>
        <Link to="/forgot-password">Forgot your password?</Link>
      </form>
    </AuthShell>
  );
}

const registerSchema = z.object({
  fullName: z.string().trim().min(1, 'Enter your name').max(200),
  email: z.string().trim().email('Enter a valid email'),
  phone: phoneSchema,
  password,
  confirm: z.string(),
  accept: z.literal(true, { message: 'You must accept the terms' }),
}).refine((d) => d.password === d.confirm, { path: ['confirm'], message: 'Passwords do not match' });

/** Account creation for someone joining a company through an invitation: no plan of their own is needed. */
export function InviteRegisterPage() {
  const { login } = useAuth();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const invite = params.get('invite'); // set when arriving from a workspace invitation email
  const [invited, setInvited] = useState(null);
  const [serverError, setServerError] = useState('');
  const [pending, setPending] = useState(null); // email awaiting verification after sign-up
  const { register, handleSubmit, setError, setValue, formState: { errors, isSubmitting } } = useForm({ resolver: zodResolver(registerSchema) });
  useEffect(() => {
    if (!invite) return;
    // the account must use the invited address, so it is filled in and locked
    auth.invitationPreview(invite).then((p) => { setInvited(p); setValue('email', p.email); }).catch(() => {});
  }, [invite, setValue]);
  const back = invite ? `/accept-invitation?token=${encodeURIComponent(invite)}` : '/app';
  const submit = async ({ fullName, email, phone, password: pw }) => {
    setServerError('');
    try {
      await auth.register({ fullName, email, phone, password: pw, inviteToken: invite || undefined, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC' });
    } catch (e) { setServerError(applyServerError(e, setError)); return; }
    // an invitation link already proved the mailbox, so those accounts continue straight to the invitation;
    // everyone else must click the link we just emailed before they can sign in
    if (invite) {
      try { await login({ email, password: pw }); navigate(back, { replace: true }); return; } catch (e) { if (apiError(e).code !== 'EMAIL_NOT_VERIFIED') { setServerError(apiError(e).message); return; } }
    }
    setPending(email.trim().toLowerCase());
  };
  if (pending) return <CheckEmail email={pending} />;
  return (
    <AuthShell title="Join your team" footer={<>Already registered? <Link to="/login" state={invite ? { from: back } : undefined}>Sign in</Link></>}>
      {invited && <p className="muted">Create your account to join <strong>{invited.workspaceName}</strong>. Use the email address the invitation was sent to.</p>}
      <form className="stack" onSubmit={handleSubmit(submit)} noValidate>
        {serverError && <div className="form-error" role="alert">{serverError}</div>}
        <Field label="Full name" autoComplete="name" error={errors.fullName?.message} {...register('fullName')} />
        <Field label="Email" type="email" autoComplete="email" readOnly={!!invited} error={errors.email?.message} {...register('email')} />
        <Field label="Phone number" type="tel" autoComplete="tel" placeholder="+91 98765 43210" error={errors.phone?.message} {...register('phone')} />
        <Field label="Password" type="password" autoComplete="new-password" hint="At least 10 characters" error={errors.password?.message} {...register('password')} />
        <Field label="Confirm password" type="password" autoComplete="new-password" error={errors.confirm?.message} {...register('confirm')} />
        <div>
          <label className="checkbox"><input type="checkbox" {...register('accept')} /> I accept the <Link to="/terms" target="_blank">Terms</Link> and <Link to="/privacy" target="_blank">Privacy Policy</Link></label>
          {errors.accept && <small className="error-text" role="alert">{errors.accept.message}</small>}
        </div>
        <Button type="submit" icon="invite" loading={isSubmitting}>Create account</Button>
      </form>
    </AuthShell>
  );
}

/** Shown after sign-up and when an unverified account tries to sign in: the next step is the email link. */
export function CheckEmail({ email, onBack, signingIn }) {
  const [state, setState] = useState({ status: 'idle', cooldown: false });
  const resend = async () => {
    setState({ status: 'sending' });
    try { await auth.resendVerificationByEmail(email); setState({ status: 'sent' }); } catch (e) { setState({ status: 'error', message: apiError(e).message }); }
  };
  return (
    <AuthShell title="Verify your email" footer={onBack ? <button type="button" className="linklike" onClick={onBack}>Back to sign in</button> : <>Already verified? <Link to="/login">Sign in</Link></>}>
      <div className="stack">
        <p>{signingIn ? 'This account has not been verified yet. ' : 'Your account has been created. '}We sent a verification link to <strong>{email}</strong>. Open it to confirm your email address, then sign in.</p>
        <p className="muted">You cannot use the dashboard until your email address is verified. Check your spam folder if it does not arrive.</p>
        {state.status === 'sent' && <div className="form-success" role="status"><Icon name="success" />A new link is on its way.</div>}
        {state.status === 'error' && <div className="form-error" role="alert">{state.message}</div>}
        <Button variant="secondary" icon="send" onClick={resend} loading={state.status === 'sending'}>Resend verification email</Button>
      </div>
    </AuthShell>
  );
}

export function VerifyEmailPage() {
  const [params] = useSearchParams();
  const { user, refreshUser } = useAuth();
  const [state, setState] = useState({ status: 'working', message: '' });
  const started = useRef(false); // StrictMode runs effects twice in dev; a verification token must be sent once
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const token = params.get('token');
    if (!token) { setState({ status: 'error', message: 'This link is missing its token.' }); return; }
    auth.verifyEmail(token)
      .then(async () => { setState({ status: 'ok' }); if (user) await refreshUser(); })
      .catch((e) => setState({ status: 'error', message: apiError(e).message }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <AuthShell title="Email verification">
      {state.status === 'working' && <Spinner />}
      {state.status === 'ok' && <><p>Your email address is verified. {user ? '' : 'You can now sign in.'}</p><Link className="btn btn-primary" to={user ? '/app' : '/login'}>{user ? 'Continue' : 'Sign in'}<Icon name="forward" /></Link></>}
      {state.status === 'error' && <><div className="form-error" role="alert">{state.message}</div><p><Link to="/login">Sign in</Link> to request a new link.</p></>}
    </AuthShell>
  );
}

export function ForgotPasswordPage() {
  const [sent, setSent] = useState(false);
  const [serverError, setServerError] = useState('');
  const { register, handleSubmit, formState: { errors, isSubmitting } } = useForm({ resolver: zodResolver(z.object({ email: z.string().trim().email('Enter a valid email') })) });
  const submit = async ({ email }) => { setServerError(''); try { await auth.forgot(email); setSent(true); } catch (e) { setServerError(apiError(e).message); } };
  return (
    <AuthShell title="Reset your password" footer={<Link to="/login"><Icon name="back" /> Back to sign in</Link>}>
      {sent ? <p role="status">If that email is registered, a reset link is on its way. It expires in 1 hour.</p> : (
        <form className="stack" onSubmit={handleSubmit(submit)} noValidate>
          {serverError && <div className="form-error" role="alert">{serverError}</div>}
          <Field label="Email" type="email" error={errors.email?.message} {...register('email')} />
          <Button type="submit" icon="send" loading={isSubmitting}>Send reset link</Button>
        </form>
      )}
    </AuthShell>
  );
}

export function ResetPasswordPage() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const [serverError, setServerError] = useState('');
  const schema = z.object({ password, confirm: z.string() }).refine((d) => d.password === d.confirm, { path: ['confirm'], message: 'Passwords do not match' });
  const { register, handleSubmit, formState: { errors, isSubmitting } } = useForm({ resolver: zodResolver(schema) });
  const submit = async ({ password: pw }) => {
    setServerError('');
    try { await auth.reset(params.get('token') || '', pw); navigate('/login', { replace: true, state: {} }); } catch (e) { setServerError(apiError(e).message); }
  };
  return (
    <AuthShell title="Choose a new password">
      <form className="stack" onSubmit={handleSubmit(submit)} noValidate>
        {serverError && <div className="form-error" role="alert">{serverError}</div>}
        <Field label="New password" type="password" autoComplete="new-password" error={errors.password?.message} {...register('password')} />
        <Field label="Confirm password" type="password" autoComplete="new-password" error={errors.confirm?.message} {...register('confirm')} />
        <Button type="submit" icon="key" loading={isSubmitting}>Update password</Button>
      </form>
    </AuthShell>
  );
}

export function AcceptInvitationPage() {
  const [params] = useSearchParams();
  const { user, loading, loadWorkspaces, selectWorkspace, refreshUser } = useAuth();
  const navigate = useNavigate();
  const [state, setState] = useState({ status: 'idle', message: '' });
  const token = params.get('token');
  const preview = useAsync(() => (token ? auth.invitationPreview(token) : Promise.reject(new Error('This invitation link is incomplete.'))), [token]);
  if (loading) return <Spinner />;
  if (!user) {
    // a visitor without a session sees who invited them and is guided to sign in or create the account first
    const back = `/accept-invitation?token=${encodeURIComponent(token ?? '')}`;
    return (
      <AuthShell title="Workspace invitation">
        <Async state={preview}>{(p) => (
          <div className="stack">
            <p><strong>{p.inviter}</strong> invited you to join <strong>{p.workspaceName}</strong> as {p.role}.</p>
            <p className="muted">
              {p.hasAccount
                ? <>Sign in with <strong>{p.email}</strong> to accept.</>
                : <>You need an account first. Create one with <strong>{p.email}</strong>, the address this invitation was sent to; you will come straight back here to accept.</>}
            </p>
            {p.hasAccount
              ? <Link className="btn btn-primary" to="/login" state={{ from: back }}><Icon name="signin" />Sign in to accept</Link>
              : <Link className="btn btn-primary" to={`/register?invite=${encodeURIComponent(token)}`}><Icon name="invite" />Create account to accept</Link>}
            <small className="muted">{p.hasAccount ? <>No account yet? <Link to={`/register?invite=${encodeURIComponent(token)}`}>Create one</Link></> : <>Already registered? <Link to="/login" state={{ from: back }}>Sign in</Link></>}</small>
          </div>
        )}</Async>
      </AuthShell>
    );
  }
  const accept = async () => {
    setState({ status: 'working' });
    try {
      const r = await workspaces.acceptInvite(token);
      await loadWorkspaces();
      selectWorkspace(r.workspaceId);
      await refreshUser(); // accepting verifies the invited email, so drop the stale "unverified" state
      navigate('/app', { replace: true });
    } catch (e) { setState({ status: 'error', message: apiError(e).message }); }
  };
  return (
    <AuthShell title="Workspace invitation">
      <p>You are signed in as <strong>{user.email}</strong>. Accept the invitation to join the workspace.</p>
      {state.status === 'error' && <div className="form-error" role="alert">{state.message}</div>}
      <Button icon="confirm" onClick={accept} loading={state.status === 'working'} disabled={!token}>Accept invitation</Button>
    </AuthShell>
  );
}
