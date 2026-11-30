import { useEffect, useMemo, useRef, useState } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { Link, Navigate, useNavigate, useSearchParams } from 'react-router-dom';
import { billing } from '../../api/index.js';
import { apiError } from '../../api/client.js';
import { Button, EmptyState, Field, Spinner } from '../../components/common/ui.jsx';
import { Icon } from '../../components/common/Icon.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { useCountry } from '../../hooks/useCountry.js';
import { TaxNote, clearChoice } from '../../pages/pricing.jsx';
import { formatMinor, intervalAdj } from '../../utils/format.js';
import { InviteRegisterPage, phoneSchema } from '../auth/pages.jsx';
import { openCheckout } from './razorpay.js';

const REG_KEY = 'rm.registration';
const store = {
  read: () => { try { return JSON.parse(sessionStorage.getItem(REG_KEY) ?? 'null'); } catch { return null; } },
  write: (v) => { try { sessionStorage.setItem(REG_KEY, JSON.stringify(v)); } catch { /* storage may be unavailable */ } },
  clear: () => { try { sessionStorage.removeItem(REG_KEY); } catch { /* ignore */ } },
};

function CheckoutShell({ title, children, footer }) {
  return (
    <div className="auth-wrap">
      <div className="auth-card auth-card-wide">
        <Link to="/" className="brand"><span className="brand-mark" aria-hidden><Icon name="confirm" /></span> Subscription Manager</Link>
        <h1>{title}</h1>
        {children}
        {footer && <p className="muted" style={{ marginTop: '1.25rem' }}>{footer}</p>}
      </div>
    </div>
  );
}

/** Joining a company through an invitation needs no plan of your own; every other sign-up starts from a plan. */
export function RegisterPage() {
  const [params] = useSearchParams();
  if (params.get('invite')) return <InviteRegisterPage />;
  const plan = params.get('plan');
  if (!plan) return <Navigate to="/#pricing" replace />;
  // Start Free Trial: the page only asks for it, the server decides whether the plan really offers one
  if (params.get('trial') === '1') return <TrialSignUp planCode={plan} />;
  return <PaidSignUp planCode={plan} />;
}

const schema = z.object({
  fullName: z.string().trim().min(1, 'Enter your name').max(200),
  email: z.string().trim().email('Enter a valid email'),
  phone: phoneSchema,
  password: z.string().min(10, 'Use at least 10 characters').max(128, 'Use at most 128 characters'),
  confirm: z.string(),
  accept: z.literal(true, { message: 'You must accept the Terms and Privacy Policy' }),
}).refine((d) => d.password === d.confirm, { path: ['confirm'], message: 'Passwords do not match' });

const SERVER_FIELD = { confirmPassword: 'confirm', acceptTerms: 'accept' };

function Summary({ quote, market }) {
  const total = formatMinor(quote.totalMinor, quote.currency, quote.exponent);
  return (
    <aside className="checkout-summary" aria-label="Order summary">
      <h2>Your plan</h2>
      <dl className="kv">
        <dt>Plan</dt><dd><strong>{quote.planName}</strong></dd>
        <dt>Billing</dt><dd>{intervalAdj(quote.interval)}, paid once per period</dd>
        <dt>Country</dt>
        <dd>{market.name}</dd>
        <dt>Currency</dt><dd>{quote.currency}</dd>
        <dt>Price</dt><dd>{formatMinor(quote.amountMinor, quote.currency, quote.exponent)}</dd>
        <dt>Total due today</dt><dd><strong className="checkout-total">{total}</strong> <span className="muted">{quote.currency}</span></dd>
      </dl>
      <TaxNote price={{ ...quote, taxLabel: market.taxLabel, taxNote: market.taxNote, taxRatePercent: market.taxRatePercent }} />
      <p className="muted checkout-fine">The price is confirmed by our server before payment. If it changes you will see the new amount first.</p>
    </aside>
  );
}

function PaidSignUp({ planCode }) {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const interval = params.get('interval') === 'year' ? 'year' : 'month';
  // the plan link carries the country the visitor was priced in; without it (a bookmarked address) it is detected again
  const { country, detecting } = useCountry(params.get('country'));
  const pricing = useAsync(() => (detecting ? Promise.resolve(null) : billing.pricing(country)), [country, detecting]);
  const [reg, setReg] = useState(() => store.read());
  const [stage, setStage] = useState('form'); // form | paying | verifying | unpaid
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [exists, setExists] = useState(false);
  const busy = stage === 'paying' || stage === 'verifying';
  const { register, handleSubmit, setError: setFieldError, formState: { errors, isSubmitting } } = useForm({ resolver: zodResolver(schema) });

  const plan = pricing.data?.plans.find((p) => p.code === planCode);
  const price = plan?.prices[interval];
  const market = pricing.data?.market;
  // once a registration exists its server quote is the truth; before that, the price comes from the pricing API
  const quote = useMemo(() => {
    if (reg?.quote && reg.quote.plan.code === planCode) return { ...reg.quote, planName: reg.quote.plan.name };
    return price && plan ? { planName: plan.name, interval, currency: price.currency, exponent: price.exponent, amountMinor: price.amountMinor, taxMinor: price.taxMinor, totalMinor: price.totalMinor, taxInclusive: price.taxInclusive } : null;
  }, [reg, plan, price, interval, planCode]);
  const stale = reg && reg.quote?.plan.code !== planCode;

  useEffect(() => { if (stale) { store.clear(); setReg(null); } }, [stale]);

  const adopt = (r) => { setReg(r); store.write(r); };

  const pay = async (r) => {
    setError(''); setNotice(''); setStage('paying');
    try {
      const order = await billing.createOrder({ registrationId: r.registrationId, resumeToken: r.resumeToken, expectedTotalMinor: r.quote.totalMinor, expectedCurrency: r.quote.currency });
      const proof = await openCheckout(order, { onFailure: (m) => setNotice(`${m} You can try another payment method.`) });
      setStage('verifying');
      await billing.verify({ registrationId: r.registrationId, resumeToken: r.resumeToken, ...proof });
      navigate('/checkout/success', { replace: true });
    } catch (e) {
      if (e?.dismissed) { setNotice('The payment window was closed before the payment was completed. Nothing was charged and your account has not been created yet.'); setStage('unpaid'); return; }
      const err = e?.response ? apiError(e) : { message: e?.message || 'Something went wrong.' };
      if (err.code === 'PRICE_CHANGED' && err.fields?.quote) {
        const q = err.fields.quote;
        adopt({ ...r, quote: q });
        setNotice(`The price changed to ${formatMinor(q.totalMinor, q.currency, q.exponent)}. Please check it, then continue to payment.`);
      } else setError(err.message);
      setStage('unpaid');
    }
  };

  const submit = async (v) => {
    setError(''); setNotice(''); setExists(false);
    if (!price || !market) return;
    try {
      const r = await billing.registerPending({
        planCode, interval, countryCode: market.countryCode, expectedTotalMinor: price.totalMinor, expectedCurrency: price.currency,
        fullName: v.fullName, email: v.email, phone: v.phone, password: v.password, confirmPassword: v.confirm, acceptTerms: v.accept,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
      });
      const withEmail = { ...r, email: v.email.trim().toLowerCase() };
      adopt(withEmail);
      await pay(withEmail);
    } catch (e) {
      const err = apiError(e);
      if (err.code === 'EMAIL_EXISTS') { setExists(true); return; }
      if (err.code === 'PRICE_CHANGED') { setNotice(`${err.message} The new price is ${formatMinor(err.fields.quote.totalMinor, err.fields.quote.currency, err.fields.quote.exponent)}.`); pricing.reload(); return; }
      let mapped = false;
      for (const [field, message] of Object.entries(err.fields || {})) { if (field !== '_' && typeof message === 'string') { setFieldError(SERVER_FIELD[field] ?? field, { message }); mapped = true; } }
      if (!mapped) setError(err.message);
    }
  };

  const startOver = () => { store.clear(); setReg(null); setStage('form'); setNotice(''); setError(''); };

  if (detecting || (pricing.loading && !pricing.data)) return <CheckoutShell title="Create your account"><Spinner /></CheckoutShell>;
  if (pricing.error) return <CheckoutShell title="Create your account"><EmptyState icon="error" title="Could not load the plan" text={pricing.error} action={<Button variant="secondary" icon="retry" onClick={pricing.reload}>Try again</Button>} /></CheckoutShell>;
  if (!plan || !price || !quote || !market) {
    return (
      <CheckoutShell title="Create your account">
        <EmptyState icon="plans" title="That plan is not available" text="It may have been withdrawn or has no price in this country. Choose a plan again." action={<a className="btn btn-primary" href={`${import.meta.env.BASE_URL}#pricing`}>See plans</a>} />
      </CheckoutShell>
    );
  }
  const resuming = reg && stage !== 'paying' && stage !== 'verifying';

  return (
    <CheckoutShell title="Create your account" footer={<>Already have an account? <Link to="/login">Sign in</Link></>}>
      <div className="checkout-grid">
        <Summary quote={quote} market={market} />
        <div>
          {pricing.data.fallbackUsed && <p className="form-notice" role="status"><Icon name="info" />We do not have prices for {pricing.data.requestedCountry} yet, so these are {market.name} prices.</p>}
          {notice && <p className="form-notice" role="status"><Icon name="info" />{notice}</p>}
          {error && <div className="form-error" role="alert">{error}</div>}
          {exists && <div className="form-error" role="alert">An account with this email already exists. <Link to="/login">Sign in</Link> and renew or change your plan from the Subscription page.</div>}
          {busy && <div className="form-notice" role="status"><span className="spinner spinner-sm" aria-hidden />{stage === 'paying' ? 'Waiting for the payment window…' : 'Confirming your payment with the bank. Please do not close this page.'}</div>}
          {resuming ? (
            <div className="stack">
              <p>You started signing up as <strong>{reg.email}</strong>. Your account is created only after the payment is confirmed.</p>
              <div className="row">
                <Button icon="card" onClick={() => pay(reg)}>Continue to payment · {formatMinor(reg.quote.totalMinor, reg.quote.currency, reg.quote.exponent)}</Button>
                <Button variant="secondary" onClick={startOver}>Change my details</Button>
              </div>
            </div>
          ) : (
            <form className="stack" onSubmit={handleSubmit(submit)} noValidate>
              <Field label="Full name" autoComplete="name" error={errors.fullName?.message} disabled={busy} {...register('fullName')} />
              <Field label="Email" type="email" autoComplete="email" error={errors.email?.message} disabled={busy} {...register('email')} />
              <Field label="Phone number" type="tel" autoComplete="tel" placeholder={`${market.callingCode ?? '+91'} 98765 43210`} hint="Include the country calling code" error={errors.phone?.message} disabled={busy} {...register('phone')} />
              <Field label="Password" type="password" autoComplete="new-password" hint="At least 10 characters" error={errors.password?.message} disabled={busy} {...register('password')} />
              <Field label="Confirm password" type="password" autoComplete="new-password" error={errors.confirm?.message} disabled={busy} {...register('confirm')} />
              <div>
                <label className="checkbox"><input type="checkbox" disabled={busy} {...register('accept')} /> I accept the <Link to="/terms" target="_blank">Terms</Link> and <Link to="/privacy" target="_blank">Privacy Policy</Link></label>
                {errors.accept && <small className="error-text" role="alert">{errors.accept.message}</small>}
              </div>
              <Button type="submit" icon="card" loading={isSubmitting || busy}>Continue to payment · {formatMinor(quote.totalMinor, quote.currency, quote.exponent)}</Button>
              <small className="muted">You will pay securely with Razorpay. Your account is created and activated only after the payment is confirmed.</small>
            </form>
          )}
        </div>
      </div>
    </CheckoutShell>
  );
}

function TrialSummary({ plan, price, market }) {
  return (
    <aside className="checkout-summary" aria-label="Free trial summary">
      <h2>Your free trial</h2>
      <dl className="kv">
        <dt>Plan</dt><dd><strong>{plan.name}</strong></dd>
        <dt>Free trial</dt><dd><strong>{plan.trial.days} {plan.trial.days === 1 ? 'day' : 'days'}</strong></dd>
        <dt>Due today</dt><dd><strong className="checkout-total">{formatMinor(0, price.currency, price.exponent)}</strong> <span className="muted">{price.currency}</span></dd>
        <dt>Country</dt><dd>{market.name}</dd>
        <dt>After the trial</dt><dd>{formatMinor(price.totalMinor, price.currency, price.exponent)} <span className="muted">{price.currency} · {intervalAdj(price.interval).toLowerCase()}</span></dd>
      </dl>
      <TaxNote price={{ ...price, taxLabel: market.taxLabel, taxNote: market.taxNote, taxRatePercent: market.taxRatePercent }} />
      <p className="muted checkout-fine">No payment details are needed and nothing is charged automatically. When the trial ends, upgrade to the paid plan to continue.</p>
    </aside>
  );
}

/** Start Free Trial: registration only. No payment, no Razorpay; the trial starts when the email address is verified. */
function TrialSignUp({ planCode }) {
  const [params] = useSearchParams();
  const interval = params.get('interval') === 'year' ? 'year' : 'month';
  const { country, detecting } = useCountry(params.get('country'));
  const pricing = useAsync(() => (detecting ? Promise.resolve(null) : billing.pricing(country)), [country, detecting]);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [problem, setProblem] = useState('');
  const [done, setDone] = useState(null);
  const { register, handleSubmit, setError: setFieldError, formState: { errors, isSubmitting } } = useForm({ resolver: zodResolver(schema) });

  const plan = pricing.data?.plans.find((p) => p.code === planCode);
  const price = plan?.prices[interval];
  const market = pricing.data?.market;
  const paidLink = `/register?plan=${planCode}&interval=${interval}&country=${market?.countryCode ?? params.get('country') ?? ''}`;

  const submit = async (v) => {
    setError(''); setNotice(''); setProblem('');
    if (!price || !market) return;
    try {
      const r = await billing.registerTrial({
        planCode, interval, countryCode: market.countryCode, expectedTotalMinor: price.totalMinor, expectedCurrency: price.currency,
        fullName: v.fullName, email: v.email, phone: v.phone, password: v.password, confirmPassword: v.confirm, acceptTerms: v.accept,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
      });
      setDone(r);
    } catch (e) {
      const err = apiError(e);
      if (err.code === 'EMAIL_EXISTS' || err.code === 'TRIAL_ALREADY_USED' || err.code === 'TRIAL_NOT_AVAILABLE') { setProblem(err.code); setError(err.message); return; }
      if (err.code === 'PRICE_CHANGED') { setNotice(`${err.message} The new price is ${formatMinor(err.fields.quote.totalMinor, err.fields.quote.currency, err.fields.quote.exponent)}.`); pricing.reload(); return; }
      let mapped = false;
      for (const [field, message] of Object.entries(err.fields || {})) { if (field !== '_' && typeof message === 'string') { setFieldError(SERVER_FIELD[field] ?? field, { message }); mapped = true; } }
      if (!mapped) setError(err.message);
    }
  };

  if (done) {
    return (
      <CheckoutShell title="Check your email">
        <div className="stack">
          <p className="form-success" role="status"><Icon name="success" />Your account is ready. Your {done.trialDays}-day free trial starts as soon as you verify your email.</p>
          <p>We sent a verification link to <strong>{done.email}</strong>. Open it, then sign in. Nothing has been charged.</p>
          <Link className="btn btn-primary" to="/login"><Icon name="signin" />Go to Login</Link>
        </div>
      </CheckoutShell>
    );
  }
  if (detecting || (pricing.loading && !pricing.data)) return <CheckoutShell title="Start your free trial"><Spinner /></CheckoutShell>;
  if (pricing.error) return <CheckoutShell title="Start your free trial"><EmptyState icon="error" title="Could not load the plan" text={pricing.error} action={<Button variant="secondary" icon="retry" onClick={pricing.reload}>Try again</Button>} /></CheckoutShell>;
  if (!plan || !price || !market) {
    return (
      <CheckoutShell title="Start your free trial">
        <EmptyState icon="plans" title="That plan is not available" text="It may have been withdrawn or has no price in this country. Choose a plan again." action={<a className="btn btn-primary" href={`${import.meta.env.BASE_URL}#pricing`}>See plans</a>} />
      </CheckoutShell>
    );
  }
  if (!plan.trial) {
    return (
      <CheckoutShell title="Start your free trial">
        <EmptyState icon="trial" title={`${plan.name} has no free trial in ${market.name}`} text="You can subscribe to it instead." action={<Link className="btn btn-primary" to={paidLink}><Icon name="card" />Subscribe to {plan.name}</Link>} />
      </CheckoutShell>
    );
  }

  return (
    <CheckoutShell title="Start your free trial" footer={<>Already have an account? <Link to="/login">Sign in</Link></>}>
      <div className="checkout-grid">
        <TrialSummary plan={plan} price={{ ...price, interval }} market={market} />
        <div>
          {pricing.data.fallbackUsed && <p className="form-notice" role="status"><Icon name="info" />We do not have prices for {pricing.data.requestedCountry} yet, so these are {market.name} prices.</p>}
          {notice && <p className="form-notice" role="status"><Icon name="info" />{notice}</p>}
          {error && (
            <div className="form-error" role="alert">
              {error}{' '}
              {problem === 'EMAIL_EXISTS' && <Link to="/login">Sign in</Link>}
              {(problem === 'TRIAL_ALREADY_USED' || problem === 'TRIAL_NOT_AVAILABLE') && <Link to={paidLink}>Subscribe to {plan.name}</Link>}
            </div>
          )}
          <form className="stack" onSubmit={handleSubmit(submit)} noValidate>
            <Field label="Full name" autoComplete="name" error={errors.fullName?.message} {...register('fullName')} />
            <Field label="Email" type="email" autoComplete="email" error={errors.email?.message} {...register('email')} />
            <Field label="Phone number" type="tel" autoComplete="tel" placeholder={`${market.callingCode ?? '+91'} 98765 43210`} hint="Include the country calling code" error={errors.phone?.message} {...register('phone')} />
            <Field label="Password" type="password" autoComplete="new-password" hint="At least 10 characters" error={errors.password?.message} {...register('password')} />
            <Field label="Confirm password" type="password" autoComplete="new-password" error={errors.confirm?.message} {...register('confirm')} />
            <div>
              <label className="checkbox"><input type="checkbox" {...register('accept')} /> I accept the <Link to="/terms" target="_blank">Terms</Link> and <Link to="/privacy" target="_blank">Privacy Policy</Link></label>
              {errors.accept && <small className="error-text" role="alert">{errors.accept.message}</small>}
            </div>
            <Button type="submit" icon="trial" loading={isSubmitting}>Start {plan.trial.days}-day free trial</Button>
            <small className="muted">No card or payment details. We email you a link to verify your address; your trial starts when you use it.</small>
          </form>
        </div>
      </div>
    </CheckoutShell>
  );
}

/** Where checkout ends. Nothing is shown as successful until the server says the account is active. */
export function CheckoutSuccessPage() {
  const reg = useMemo(() => store.read(), []);
  const [state, setState] = useState({ status: reg ? 'checking' : 'unknown', tries: 0, message: '' });
  const timer = useRef(null);

  useEffect(() => {
    if (!reg) return undefined;
    let alive = true;
    const poll = async (n) => {
      try {
        const s = await billing.status({ registrationId: reg.registrationId, resumeToken: reg.resumeToken });
        if (!alive) return;
        if (s.activated) { store.clear(); clearChoice(); setState({ status: 'active' }); return; }
        if (s.payment === 'failed') { setState({ status: 'failed', message: s.failureReason || 'The payment did not go through.' }); return; }
      } catch (e) { if (alive) { setState({ status: 'error', message: apiError(e).message }); return; } }
      if (n >= 30) { setState({ status: 'slow' }); return; }
      timer.current = setTimeout(() => poll(n + 1), 3000);
    };
    poll(0);
    return () => { alive = false; clearTimeout(timer.current); };
  }, [reg]);

  return (
    <CheckoutShell title={state.status === 'active' ? 'Payment confirmed' : state.status === 'failed' ? 'Payment not completed' : 'Confirming your payment'}>
      {state.status === 'checking' && <div className="stack" role="status"><Spinner /><p className="center-text">We are confirming your payment. This usually takes a few seconds.</p></div>}
      {state.status === 'active' && (
        <div className="stack">
          <p className="form-success" role="status"><Icon name="success" />Your payment was confirmed and your account is active.</p>
          <p>We emailed <strong>{reg?.email}</strong> a receipt and a link to verify your email address. Verify it, then sign in.</p>
          <Link className="btn btn-primary" to="/login"><Icon name="signin" />Continue to Login</Link>
        </div>
      )}
      {state.status === 'failed' && (
        <div className="stack">
          <div className="form-error" role="alert">{state.message}</div>
          <p>You were not charged for a failed payment, and no account was created. You can try again.</p>
          <a className="btn btn-primary" href={`${import.meta.env.BASE_URL}#pricing`}><Icon name="retry" />Choose a plan again</a>
        </div>
      )}
      {state.status === 'slow' && <div className="stack"><p>The bank is taking longer than usual. If the payment went through, your account will be activated automatically and we will email you. You can close this page.</p><Link className="btn btn-secondary" to="/login">Go to Login</Link></div>}
      {state.status === 'error' && <div className="stack"><div className="form-error" role="alert">{state.message}</div><Link className="btn btn-secondary" to="/login">Go to Login</Link></div>}
      {state.status === 'unknown' && <div className="stack"><p>If you just paid, we will email you as soon as your account is active. Then you can sign in.</p><Link className="btn btn-primary" to="/login"><Icon name="signin" />Continue to Login</Link></div>}
    </CheckoutShell>
  );
}
