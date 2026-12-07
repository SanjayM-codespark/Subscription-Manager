import { Fragment, useState } from 'react';
import { subscription as api, workspaces as wsApi } from '../../api/index.js';
import { apiError } from '../../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { useListParams } from '../../hooks/useListParams.js';
import { Async, Badge, Button, Card, ConfirmDialog, EmptyState, PageHeader } from '../../components/common/ui.jsx';
import { DataTable } from '../../components/common/DataTable.jsx';
import { useToast } from '../../components/common/Toast.jsx';
import { Icon } from '../../components/common/Icon.jsx';
import { PricingSection } from '../../pages/pricing.jsx';
import { SUB_TONE, TX_TONE, formatDate, formatDateTime, formatMinor, intervalAdj, statusText, toneIcon } from '../../utils/format.js';
import { openCheckout } from './razorpay.js';
import { TrialCard } from './TrialCard.jsx';

const LIMIT_LABEL = {
  maxActiveRenewals: 'Active renewals', maxCustomCategories: 'Custom categories', maxMembers: 'Team members', maxCompanies: 'Company workspaces you own',
};
const EVENT_LABEL = {
  activated: 'Subscription started', renewed: 'Renewed', plan_changed: 'Plan changed', cancelled: 'Cancelled', resumed: 'Cancellation undone',
  past_due: 'Term ended (grace period)', expired: 'Expired', granted: 'Granted by the platform team', refund: 'Refund',
  trial_started: 'Free trial started', trial_grace: 'Trial ended (grace period)', trial_expired: 'Trial expired', trial_converted: 'Upgraded from free trial',
  trial_extended: 'Trial extended', trial_suspend: 'Trial suspended', trial_resume: 'Trial resumed', trial_cancel: 'Trial cancelled', trial_allow_upgrade: 'Upgrade allowed by our team', trial_denied: 'Free trial not available',
};

/** Starts a payment for this customer and finishes only when the server confirms it. */
function useBuy(onDone) {
  const toast = useToast();
  const [busy, setBusy] = useState('');
  const buy = async ({ planCode, interval, countryCode, price }) => {
    setBusy(planCode + interval);
    try {
      const order = await api.checkout({ planCode, interval, countryCode, expectedTotalMinor: price.totalMinor, expectedCurrency: price.currency });
      const proof = await openCheckout(order, { onFailure: (m) => toast.error(`${m} You can try another payment method.`) });
      const res = await api.verify(proof);
      if (res.status === 'paid') { toast.success('Payment confirmed. Your subscription is updated.'); window.dispatchEvent(new Event('rm:subscription')); onDone(); }
      else toast.success('Payment received. We are confirming it with the bank; this page will update shortly.');
    } catch (e) {
      if (e?.dismissed) toast.error('The payment window was closed. Nothing was charged.');
      else toast.error(e?.response ? apiError(e).message : e.message);
    } finally { setBusy(''); }
  };
  return { buy, busy };
}

function Usage({ workspace }) {
  const state = useAsync(() => wsApi.entitlements(workspace.id), [workspace.id]);
  return (
    <Card icon="dashboard" title={`Usage in ${workspace.type === 'personal' ? 'your personal workspace' : workspace.name}`}>
      <Async state={state}>{(e) => (
        <>
          {!e.youArePayer && <p className="muted">This workspace is covered by its owner's {e.plan?.name ?? ''} plan. Ask the owner to renew or upgrade it.</p>}
          <dl className="kv">
            {Object.entries(LIMIT_LABEL).filter(([k]) => k in e.usage && (e.limits[k] !== undefined || k === 'maxActiveRenewals')).map(([k, label]) => (
              <Fragment key={k}><dt>{label}</dt><dd>{e.usage[k]} of {e.limits[k] === undefined ? 'unlimited' : e.limits[k]}</dd></Fragment>
            ))}
          </dl>
        </>
      )}</Async>
    </Card>
  );
}

export function SubscriptionPage() {
  const { workspace } = useAuth();
  const toast = useToast();
  const me = useAsync(() => api.me(), []);
  const hist = useListParams({ prefix: 'h' });
  const pays = useListParams({ prefix: 'p' });
  const history = useAsync(() => api.history(hist.query), [hist.key]);
  const payments = useAsync(() => api.payments(pays.query), [pays.key]);
  const [choosing, setChoosing] = useState(false);
  const [confirm, setConfirm] = useState('');
  const [working, setWorking] = useState(false);
  const refresh = () => { me.reload(); history.reload(); payments.reload(); setChoosing(false); };
  const { buy, busy } = useBuy(refresh);

  const act = async (fn, okMsg) => {
    setWorking(true);
    try { await fn(); toast.success(okMsg); setConfirm(''); refresh(); window.dispatchEvent(new Event('rm:subscription')); }
    catch (e) { toast.error(apiError(e).message); } finally { setWorking(false); }
  };

  return (
    <>
      <PageHeader icon="card" title="Subscription" subtitle="Your plan, renewal date, payments and history." />
      <Async state={me}>{({ subscription: s, graceDays, notices }) => (
        <>
          {s?.trial && <TrialCard subscription={s} notices={notices} onChanged={refresh} />}
          <Card icon="plans" title="Your plan">
            {!s ? (
              <EmptyState icon="plans" title="You do not have a subscription of your own" text="You can still use companies you were invited to. Choose a plan to use your personal workspace and create your own." action={<Button icon="card" onClick={() => setChoosing(true)}>Choose a plan</Button>} />
            ) : (
              <div className="stack">
                <div className="sub-head">
                  <h3>{s.plan.name}</h3>
                  <Badge tone={SUB_TONE[s.status]} icon={toneIcon(SUB_TONE[s.status])}>{statusText(s.status)}</Badge>
                  {s.billingModel === 'complimentary' && <Badge tone="info">Granted by the platform team</Badge>}
                  {s.billingModel === 'trial' && <Badge tone="info" icon="trial">Free trial</Badge>}
                </div>
                <dl className="kv">
                  {s.billingModel !== 'complimentary' && s.billingModel !== 'trial' && <><dt>Billing</dt><dd>{intervalAdj(s.billingInterval)} · {formatMinor(s.totalMinor, s.currency, s.exponent)} {s.currency} ({s.country})</dd></>}
                  <dt>{s.billingModel === 'trial' ? 'Trial period' : 'Term'}</dt><dd>{s.currentPeriodEnd ? <>{formatDate(s.currentPeriodStart)} to <strong>{formatDate(s.currentPeriodEnd)}</strong></> : s.billingModel === 'trial' ? 'Starts when you verify your email' : 'No end date'}</dd>
                  <dt>Renewal</dt><dd>{s.billingModel === 'complimentary' ? 'Not billed' : s.billingModel === 'trial' ? 'Nothing is charged automatically. Upgrade to continue after the trial.' : s.cancelAtPeriodEnd ? <>Cancelled. Access continues until {formatDate(s.currentPeriodEnd)}.</> : 'Not automatic. Pay again before the term ends to keep going.'}</dd>
                </dl>
                {s.status === 'past_due' && <p className="form-notice" role="status"><Icon name="warning" />Your term ended on {formatDate(s.currentPeriodEnd)}. Full access continues until {formatDate(s.graceEndsAt)} ({graceDays} days). Renew to avoid a read-only workspace.</p>}
                {s.status === 'expired' && <p className="form-error" role="alert">Your subscription has ended. Your data is safe and can be viewed, but nothing can be added or changed and reminders are paused until you renew.</p>}
                <ul className="plan-features">{s.plan.highlights.map((h) => <li key={h}><Icon name="success" />{h}</li>)}</ul>
                <div className="row">
                  {s.billingModel === 'fixed_term' && s.currency && (
                    <Button icon="card" loading={!!busy} onClick={() => buy({ planCode: s.plan.code, interval: s.billingInterval, countryCode: s.country, price: { totalMinor: s.totalMinor, currency: s.currency } })}>
                      Renew now · {formatMinor(s.totalMinor, s.currency, s.exponent)}
                    </Button>
                  )}
                  <Button variant="secondary" icon="plans" onClick={() => setChoosing((v) => !v)}>{choosing ? 'Hide plans' : s.billingModel === 'trial' ? 'Choose a different plan' : 'Change plan'}</Button>
                  {s.billingModel === 'fixed_term' && !s.cancelAtPeriodEnd && s.accessMode !== 'restricted' && <Button variant="secondary" icon="cancel" onClick={() => setConfirm('cancel')}>Cancel subscription</Button>}
                  {s.cancelAtPeriodEnd && s.accessMode === 'full' && <Button variant="secondary" icon="retry" onClick={() => act(api.resume, 'Cancellation undone')}>Keep my subscription</Button>}
                </div>
                <small className="muted">Renewing pays the price shown above and adds a new term. Changing plan starts the new plan today; the unused part of the old term is not refunded.</small>
              </div>
            )}
          </Card>
          {choosing && (
            <Card icon="price" title="Choose a plan">
              <PricingSection country={s?.country} embedded action={(plan, price, ctx) => (
                <Button icon="card" loading={busy === plan.code + ctx.interval} onClick={() => buy({ planCode: plan.code, interval: ctx.interval, countryCode: ctx.countryCode, price })}>
                  {s?.plan.code === plan.code ? 'Renew' : s ? 'Switch to' : 'Choose'} {plan.name}
                </Button>
              )} />
            </Card>
          )}
        </>
      )}</Async>
      {workspace && <Usage workspace={workspace} />}
      <Card icon="receipt" title="Payments" pad={false}>
        <DataTable caption="Payments" rows={payments.data?.items} meta={payments.data?.meta} loading={payments.loading} error={payments.error} onRetry={payments.reload}
          onPage={pays.setPage} onPageSize={pays.setPageSize}
          empty={<EmptyState icon="receipt" title="No payments yet" text="Payments for your subscription will appear here." />}
          columns={[
            { key: 'd', header: 'Date', render: (t) => formatDateTime(t.paidAt ?? t.createdAt) },
            { key: 'p', header: 'Plan', render: (t) => `${t.plan} · ${intervalAdj(t.billingInterval)}` },
            { key: 'a', header: 'Amount', render: (t) => <>{formatMinor(t.totalMinor, t.currency, t.exponent)} <span className="muted">{t.currency}</span></> },
            { key: 'term', header: 'Term', render: (t) => (t.periodEnd ? `${formatDate(t.periodStart)} to ${formatDate(t.periodEnd)}` : '—') },
            { key: 's', header: 'Status', render: (t) => <Badge tone={TX_TONE[t.status]} icon={toneIcon(TX_TONE[t.status])}>{statusText(t.status)}</Badge> },
          ]} />
      </Card>
      <Card icon="history" title="History" pad={false}>
        <DataTable caption="Subscription history" rows={history.data?.items} meta={history.data?.meta} loading={history.loading} error={history.error} onRetry={history.reload}
          onPage={hist.setPage} onPageSize={hist.setPageSize}
          empty={<EmptyState icon="history" title="No history yet" />}
          columns={[
            { key: 'd', header: 'When', render: (e) => formatDateTime(e.createdAt) },
            { key: 'e', header: 'Event', render: (e) => EVENT_LABEL[e.type] ?? statusText(e.type) },
            { key: 'p', header: 'Plan', render: (e) => e.plan ?? '—' },
            { key: 'a', header: 'Amount', render: (e) => (e.amountMinor ? <>{formatMinor(e.amountMinor, e.currency)} <span className="muted">{e.currency}</span></> : '—') },
            { key: 'end', header: 'Term ends', render: (e) => (e.periodEnd ? formatDate(e.periodEnd) : '—') },
          ]} />
      </Card>
      {confirm === 'cancel' && (
        <ConfirmDialog title="Cancel subscription?" danger confirmLabel="Cancel subscription" loading={working} onClose={() => setConfirm('')}
          message="Your plan will not be renewed. You keep full access until the end of the term you paid for, and you can undo this until then. Payments already made are not refunded."
          onConfirm={() => act(api.cancel, 'Subscription cancelled')} />
      )}
    </>
  );
}
