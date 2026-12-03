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
import { browserTimeZone } from '../../utils/timezones.js';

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
  const { login, verifyOtp, user, loading } = useAuth();
  const navigate = useNavigate();
  const loc = useLocation();
  const [serverError, setServerError] = useState('');
  const [otp, setOtp] = useState(null); // { challenge, email, ... } while the emailed code is awaited
  const [unverified, setUnverified] = useState(null); // email awaiting verification
  const { register, handleSubmit, formState: { errors, isSubmitting } } = useForm({
    resolver: zodResolver(z.object({ email: z.string().trim().email('Enter a valid email'), password: z.string().min(1, 'Enter your password') })),
  });
  if (loading) return <Spinner />;
  const dest = loc.state?.from || '/app';
  if (user) return <Navigate to={dest} replace />;
  const submit = async (v) => {
    setServerError('');
    try {
      const res = await login(v);
      if (res?.otpRequired) { setOtp(res); return; }
      navigate(dest, { replace: true });
    } catch (e) {
      const err = apiError(e);
      if (err.code === 'EMAIL_NOT_VERIFIED') setUnverified(v.email.trim().toLowerCase()); else setServerError(err.message);
    }
  };
  if (unverified) return <CheckEmail email={unverified} onBack={() => setUnverified(null)} signingIn />;
  if (otp) return <OtpStep otp={otp} onBack={() => setOtp(null)} onVerify={async (code) => { await verifyOtp({ challenge: otp.challenge, code }); navigate(dest, { replace: true }); }} />;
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

/** Second step of two-step sign-in: the 6-digit code emailed to the account holder. */
export function OtpStep({ otp, onVerify, onBack }) {
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [info, setInfo] = useState('');
  const [busy, setBusy] = useState(false);
  const [wait, setWait] = useState(otp.resendAfterSeconds ?? 30);
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    if (wait <= 0) return undefined;
    const t = setTimeout(() => setWait((w) => w - 1), 1000);
    return () => clearTimeout(t);
  }, [wait]);
  const valid = /^\d{6}$/.test(code);
  const submit = async (e) => {
    e.preventDefault();
    if (!valid) { setError('Enter the 6-digit code'); return; }
    setBusy(true); setError(''); setInfo('');
    try { await onVerify(code); } catch (err) {
      const a = apiError(err);
      setError(a.message);
      if (a.code === 'OTP_EXPIRED') setExpired(true);
      setCode('');
    } finally { setBusy(false); }
  };
  const resend = async () => {
    setError(''); setInfo('');
    try { const r = await auth.resendOtp({ challenge: otp.challenge }); setWait(r.resendAfterSeconds ?? 30); setInfo('A new code is on its way.'); } catch (err) {
      const a = apiError(err); setError(a.message); if (a.code === 'OTP_EXPIRED' || a.code === 'OTP_RESEND_LIMIT') setExpired(true);
    }
  };
  return (
    <AuthShell title="Enter your sign-in code" footer={<button type="button" className="linklike" onClick={onBack}>Back to sign in</button>}>
      <form className="stack" onSubmit={submit} noValidate>
        <p>We sent a 6-digit code to <strong>{otp.email}</strong>. It is valid for {Math.round((otp.expiresInSeconds ?? 600) / 60)} minutes. Check your spam folder if it does not arrive.</p>
        {error && <div className="form-error" role="alert">{error}</div>}
        {info && <div className="form-success" role="status"><Icon name="success" />{info}</div>}
        <Field label="Sign-in code" inputMode="numeric" autoComplete="one-time-code" maxLength={6} placeholder="123456" value={code} disabled={expired}
          onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))} />
        <Button type="submit" icon="signin" loading={busy} disabled={expired}>Verify and sign in</Button>
        {!expired && <Button type="button" variant="secondary" icon="send" disabled={wait > 0} onClick={resend}>{wait > 0 ? `Resend code in ${wait}s` : 'Resend code'}</Button>}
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
      await auth.register({ fullName, email, phone, password: pw, inviteToken: invite || undefined, timezone: browserTimeZone() });
    } catch (e) { setServerError(applyServerError(e, setError)); return; }
    // an invitation link already proved the mailbox, so those accounts continue straight to the invitation;
    // everyone else must click the link we just emailed before they can sign in
    if (invite) {
      try { const res = await login({ email, password: pw }); navigate(res?.otpRequired ? '/login' : back, { replace: true }); return; } catch (e) { if (apiError(e).code !== 'EMAIL_NOT_VERIFIED') { setServerError(apiError(e).message); return; } }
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
