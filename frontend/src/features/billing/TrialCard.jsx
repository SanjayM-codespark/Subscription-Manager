import { useState } from 'react';
import { Link } from 'react-router-dom';
import { billing, subscription as api } from '../../api/index.js';
import { apiError } from '../../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { Badge, Button, Card, Modal, Spinner } from '../../components/common/ui.jsx';
import { Icon } from '../../components/common/Icon.jsx';
import { useToast } from '../../components/common/Toast.jsx';
import { TaxNote } from '../../pages/pricing.jsx';
import { SUB_TONE, formatDayInZone, formatMinor, intervalAdj, statusText, toneIcon } from '../../utils/format.js';
import { openCheckout } from './razorpay.js';

const STATE_TEXT = { trialing: 'Active', grace_period: 'Grace period', expired: 'Expired', suspended: 'Suspended', cancelled: 'Cancelled' };

/** Pays for the plan the trial is on (or another one), then asks the server whether the payment is real. Nothing is charged until the customer confirms here. */
function UpgradeDialog({ trial, onClose, onDone }) {
  const toast = useToast();
  const pricing = useAsync(() => billing.pricing(trial.country), [trial.country]);
  const [interval, setInterval_] = useState(trial.billingInterval);
  const [busy, setBusy] = useState(false);
  const plan = pricing.data?.plans.find((p) => p.code === trial.planCode);
  const price = plan?.prices[interval];
  const market = pricing.data?.market;

  const pay = async () => {
    setBusy(true);
    try {
      const order = await api.checkout({ planCode: trial.planCode, interval, countryCode: trial.country, expectedTotalMinor: price.totalMinor, expectedCurrency: price.currency });
      const proof = await openCheckout(order, { onFailure: (m) => toast.error(`${m} Your trial is unchanged and you can try again.`) });
      const res = await api.verify(proof);
      toast.success(res.status === 'paid' ? 'Payment confirmed. Your subscription is active.' : 'Payment received. We are confirming it with the bank; this page will update shortly.');
      window.dispatchEvent(new Event('rm:subscription'));
      onDone();
    } catch (e) {
      if (e?.dismissed) toast.error('The payment window was closed. Nothing was charged.');
      else if (e?.response && apiError(e).code === 'PRICE_CHANGED') { toast.error('The price changed. Please check the new amount and try again.'); pricing.reload(); }
      else toast.error(e?.response ? apiError(e).message : e.message);
    } finally { setBusy(false); }
  };

  return (
    <Modal title="Upgrade to a paid plan" onClose={onClose} footer={(
      <>
        <Button variant="secondary" onClick={onClose}>Not now</Button>
        <Button icon="card" loading={busy} disabled={!price} onClick={pay}>{price ? `Pay ${formatMinor(price.totalMinor, price.currency, price.exponent)}` : 'Pay'}</Button>
      </>
    )}>
      {pricing.loading && !pricing.data ? <Spinner /> : !plan || !price ? (
        <p className="form-error" role="alert">This plan has no {interval === 'year' ? 'yearly' : 'monthly'} price in your country right now. Choose another plan from the Subscription page.</p>
      ) : (
        <div className="stack">
          <dl className="kv">
            <dt>Plan</dt><dd><strong>{plan.name}</strong></dd>
            <dt>Country</dt><dd>{market.name} ({price.currency})</dd>
            {plan.intervals.length > 1 && (
              <><dt>Billing</dt><dd><div className="seg" role="group" aria-label="Billing period">{plan.intervals.map((i) => <button key={i} type="button" aria-pressed={interval === i} className={interval === i ? 'is-active' : ''} onClick={() => setInterval_(i)}>{intervalAdj(i)}</button>)}</div></dd></>
            )}
            {plan.intervals.length === 1 && <><dt>Billing</dt><dd>{intervalAdj(interval)}</dd></>}
            <dt>Price</dt><dd>{formatMinor(price.amountMinor, price.currency, price.exponent)}</dd>
            <dt>Total due today</dt><dd><strong className="checkout-total">{formatMinor(price.totalMinor, price.currency, price.exponent)}</strong> <span className="muted">{price.currency}</span></dd>
          </dl>
          <TaxNote price={price} />
          <small className="muted">Paid once for the {interval === 'year' ? 'year' : 'month'}. It does not renew by itself; you pay again when you want to continue. You pay securely with Razorpay and your plan starts when the payment is confirmed.</small>
        </div>
      )}
    </Modal>
  );
}

/** The trial section of the dashboard and subscription page. Paid subscribers never get one (the server sends no trial for them). */
export function TrialCard({ subscription: s, notices = [], onChanged }) {
  const { workspace } = useAuth();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const t = s?.trial;
  if (!t) return null;
  const tz = workspace?.timezone;

  if (t.unavailable) {
    return (
      <Card icon="trial" title="Free trial">
        <div className="stack">
          <p className="form-notice" role="status"><Icon name="info" />{t.message || 'A free trial is not available for this account.'}</p>
          <div><Link className="btn btn-primary" to="/app/subscription"><Icon name="card" />Choose a plan</Link></div>
        </div>
      </Card>
    );
  }

  const live = t.status === 'trialing';
  const grace = t.status === 'grace_period';
  const ended = !live && !grace;
  const pct = live && t.daysTotal ? Math.max(0, Math.min(100, Math.round((t.remainingDays / t.daysTotal) * 100))) : 0;
  const tone = live ? (t.warning ? 'warn' : 'success') : grace ? 'warn' : 'danger';
  const dismiss = async () => { try { await api.readNotices(); onChanged?.(); } catch (e) { toast.error(apiError(e).message); } };

  return (
    <Card icon="trial" title={`Your ${t.planName} Trial`} actions={<Badge tone={tone} icon={toneIcon(SUB_TONE[t.status] ?? 'info')}>{STATE_TEXT[t.status] ?? statusText(t.status)}</Badge>}>
      <div className="stack">
        {notices.map((n) => (
          <p className="form-notice" role="status" key={n.id}><Icon name="info" /><span><strong>{n.title}.</strong> {n.body}</span></p>
        ))}
        {notices.length > 0 && <div><Button variant="secondary" size="sm" onClick={dismiss}>Dismiss</Button></div>}
        {live && t.warning && <p className="form-notice form-notice-warn" role="alert"><Icon name="warning" />Only {t.remainingDays} day{t.remainingDays === 1 ? '' : 's'} left in your free trial. Upgrade to keep your plan without interruption.</p>}
        {grace && <p className="form-notice form-notice-warn" role="alert"><Icon name="warning" />Your free trial has ended. You still have full access until {formatDayInZone(t.graceEndsAt, tz)}. Upgrade to keep going.</p>}
        {ended && !t.onHold && <p className="form-error" role="alert">{t.status === 'cancelled' ? 'Your free trial was cancelled.' : `Your free trial ended on ${formatDayInZone(t.endsAt, tz)}.`} Your data is safe and can be viewed, but nothing can be added or changed and reminders are paused until you upgrade.</p>}
        {t.onHold && <p className="form-error" role="alert">This trial was stopped by our team, so it cannot be upgraded here. Please contact support.</p>}
        {live && (
          <div className="trial-meter" role="progressbar" aria-label="Trial days remaining" aria-valuemin={0} aria-valuemax={t.daysTotal} aria-valuenow={t.remainingDays}>
            <span className={`trial-meter-fill trial-meter-${tone}`} style={{ width: `${pct}%` }} />
          </div>
        )}
        <dl className="kv">
          <dt>Trial status</dt><dd>{STATE_TEXT[t.status] ?? statusText(t.status)}</dd>
          <dt>Trial started</dt><dd>{formatDayInZone(t.startedAt, tz)}</dd>
          <dt>Trial expires</dt><dd>{formatDayInZone(t.endsAt, tz)}</dd>
          {live && <><dt>Remaining days</dt><dd><strong>{t.remainingDays}</strong> of {t.daysTotal}{t.daysExtended > 0 ? ` (includes ${t.daysExtended} added by our team)` : ''}</dd></>}
          <dt>Paid plan price</dt>
          <dd>{t.totalMinor != null ? <>{formatMinor(t.totalMinor, t.currency, t.exponent)} <span className="muted">{t.currency} {t.billingInterval === 'year' ? '/ year' : '/ month'}</span></> : '—'}</dd>
        </dl>
        {t.canUpgrade && <div className="row"><Button icon="card" onClick={() => setOpen(true)}>Upgrade Now</Button></div>}
        <small className="muted">Nothing is charged automatically when your trial ends. You only pay if you choose to upgrade.</small>
      </div>
      {open && <UpgradeDialog trial={t} onClose={() => setOpen(false)} onDone={() => { setOpen(false); onChanged?.(); }} />}
    </Card>
  );
}
