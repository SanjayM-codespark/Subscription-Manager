import { useState } from 'react';
import { Link } from 'react-router-dom';
import { business, workspaces as wsApi } from '../../api/index.js';
import { apiError } from '../../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { Badge, Button, Field, Modal } from '../../components/common/ui.jsx';
import { useToast } from '../../components/common/Toast.jsx';
import { CLIENT_METHODS, PAYMENT_STATUS, SERVICE_STATUS, TERM_STATUS, formatMoney, periodLabel, todayISO } from '../../utils/format.js';

export const BASE = '/app/business';

export function ServiceStatusBadge({ status }) {
  const s = SERVICE_STATUS[status];
  return s ? <Badge tone={s.tone} icon={s.icon}>{s.label}</Badge> : null;
}

export function PaymentStatusBadge({ status }) {
  const s = PAYMENT_STATUS[status];
  return s ? <Badge tone={s.tone}>{s.label}</Badge> : null;
}

export function TermStatusBadge({ status }) {
  const s = TERM_STATUS[status];
  return s ? <Badge tone={s.tone}>{s.label}</Badge> : null;
}

/** Plain tab bar (the shared StatusTabs always shows a count; these tabs have none). */
export function Tabs({ label, tabs, value, onChange }) {
  const onKey = (e) => {
    const i = tabs.findIndex((t) => t.value === value);
    const next = e.key === 'ArrowRight' ? tabs[(i + 1) % tabs.length] : e.key === 'ArrowLeft' ? tabs[(i - 1 + tabs.length) % tabs.length] : null;
    if (next) { e.preventDefault(); onChange(next.value); }
  };
  return (
    <div className="tabs" role="tablist" aria-label={label} onKeyDown={onKey}>
      {tabs.map((t) => (
        <button key={t.value || 'all'} type="button" role="tab" aria-selected={t.value === value} tabIndex={t.value === value ? 0 : -1}
          className={`tab ${t.value === value ? 'is-active' : ''}`} onClick={() => onChange(t.value)}>{t.label}</button>
      ))}
    </div>
  );
}

/** Clients, service categories and team members for the filter and form drop-downs. */
export function useLookups() {
  const { workspace } = useAuth();
  const wid = workspace.id;
  const clients = useAsync(() => business.clients.options(wid), [wid]);
  const categories = useAsync(() => business.categories.list(wid), [wid]);
  const members = useAsync(() => wsApi.members(wid), [wid]);
  return { clients: clients.data ?? [], categories: categories.data ?? [], members: members.data ?? [], loading: clients.loading || categories.loading || members.loading };
}

export const ClientLink = ({ id, name }) => <Link to={`${BASE}/clients/${id}`}>{name}</Link>;
export const ServiceLink = ({ id, name }) => <Link to={`${BASE}/services/${id}`}><strong>{name}</strong></Link>;

const addMonthsISO = (iso, n) => {
  const [y, m, d] = iso.split('-').map(Number);
  const t = y * 12 + (m - 1) + n;
  const ny = Math.floor(t / 12);
  const nm = (t % 12) + 1;
  const last = new Date(Date.UTC(ny, nm, 0)).getUTCDate();
  return `${String(ny).padStart(4, '0')}-${String(nm).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`;
};
const PERIOD_MONTHS = { monthly: 1, quarterly: 3, half_yearly: 6, yearly: 12 };
export const nextExpiry = (start, period, custom) => {
  const n = period === 'custom' ? Number(custom) : PERIOD_MONTHS[period];
  return start && n ? addMonthsISO(start, n) : '';
};
const cents = (v) => { const [a, b = ''] = String(v || 0).split('.'); return Number(a) * 100 + Number(`${b}00`.slice(0, 2)); };
const AMOUNT = /^\d{1,12}(\.\d{1,2})?$/;

function PaymentFields({ v, set, currency, total, errors, statuses = ['paid', 'partially_paid'] }) {
  return (
    <>
      <Field label="Payment date" type="date" required value={v.paymentDate} error={errors.paymentDate} onChange={(e) => set({ paymentDate: e.target.value })} />
      <Field label={`Amount received (${currency})`} inputMode="decimal" required value={v.paymentAmount} error={errors.paymentAmount} onChange={(e) => set({ paymentAmount: e.target.value })}
        hint={total != null ? `Renewal total ${formatMoney(total, currency)}` : undefined} />
      <Field label="Payment method" as="select" value={v.method} onChange={(e) => set({ method: e.target.value })}>
        {CLIENT_METHODS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
      </Field>
      <Field label="Payment status" as="select" value={v.status} onChange={(e) => set({ status: e.target.value })}>
        {statuses.map((k) => <option key={k} value={k}>{PAYMENT_STATUS[k].label}</option>)}
      </Field>
      <Field label="Transaction reference" value={v.transactionRef} onChange={(e) => set({ transactionRef: e.target.value })} />
      <Field label="Invoice number (optional)" value={v.invoiceNumber} onChange={(e) => set({ invoiceNumber: e.target.value })} />
      <Field className="span-2" label="Notes" as="textarea" value={v.notes} onChange={(e) => set({ notes: e.target.value })} />
    </>
  );
}

const paymentPayload = (v) => ({
  paymentDate: v.paymentDate, amount: v.paymentAmount, method: v.method, status: v.status,
  transactionRef: v.transactionRef || null, invoiceNumber: v.invoiceNumber || null, notes: v.notes || null,
});

/**
 * Staff confirm the client has paid. This closes the current term (kept in the history), starts the next one, records
 * the payment and re-plans the reminders, all in one request.
 */
export function RenewModal({ service, onClose, onDone }) {
  const { workspace } = useAuth();
  const toast = useToast();
  const start = service.expiryDate;
  const [v, setV] = useState({
    startDate: start, newExpiryDate: nextExpiry(start, service.renewalPeriod, service.customIntervalMonths), amount: service.amount, taxAmount: service.taxAmount,
    paymentDate: todayISO(workspace.timezone), paymentAmount: service.totalAmount, method: 'bank_transfer', status: 'paid', transactionRef: '', invoiceNumber: '', notes: '',
  });
  const [errors, setErrors] = useState({});
  const [serverError, setServerError] = useState('');
  const [busy, setBusy] = useState(false);
  const total = ((cents(v.amount) + cents(v.taxAmount)) / 100).toFixed(2);
  const set = (patch) => {
    setV((s) => {
      const next = { ...s, ...patch };
      if ('startDate' in patch) next.newExpiryDate = nextExpiry(next.startDate, service.renewalPeriod, service.customIntervalMonths);
      if (('amount' in patch || 'taxAmount' in patch) && s.paymentAmount === ((cents(s.amount) + cents(s.taxAmount)) / 100).toFixed(2)) next.paymentAmount = ((cents(next.amount) + cents(next.taxAmount)) / 100).toFixed(2);
      return next;
    });
  };

  const submit = async (e) => {
    e.preventDefault();
    const err = {};
    if (!AMOUNT.test(v.amount)) err.amount = 'Enter an amount like 1200 or 1200.50';
    if (!AMOUNT.test(v.taxAmount || '0')) err.taxAmount = 'Enter an amount like 216 or 216.00';
    if (!AMOUNT.test(v.paymentAmount)) err.paymentAmount = 'Enter the amount received';
    if (!v.paymentDate) err.paymentDate = 'Choose the payment date';
    if (!v.newExpiryDate || v.newExpiryDate <= v.startDate) err.newExpiryDate = 'The new expiry must be after the new term starts';
    setErrors(err);
    if (Object.keys(err).length) return;
    setBusy(true); setServerError('');
    try {
      await business.services.renew(workspace.id, service.id, {
        expectedExpiryDate: service.expiryDate, startDate: v.startDate, newExpiryDate: v.newExpiryDate, amount: v.amount, taxAmount: v.taxAmount || '0', payment: paymentPayload(v),
      });
      toast.success(`${service.name} renewed until ${v.newExpiryDate}`);
      onDone();
    } catch (x) { setServerError(apiError(x).message); } finally { setBusy(false); }
  };

  return (
    <Modal wide title={`Renew ${service.name}`} onClose={onClose} footer={(
      <>
        <Button variant="secondary" onClick={onClose}>Cancel</Button>
        <Button type="submit" form="renew-form" icon="renew" loading={busy}>Record payment and renew</Button>
      </>
    )}>
      <form id="renew-form" className="stack" onSubmit={submit} noValidate>
        {serverError && <div className="form-error" role="alert">{serverError}</div>}
        <p className="muted" style={{ margin: 0 }}>
          {service.clientName} · {periodLabel(service.renewalPeriod)} · currently expires {service.expiryDate}. Record this only after the client has paid outside this system.
        </p>
        <h3 className="sub-head">New term</h3>
        <div className="form-grid">
          <Field label="New term starts" type="date" value={v.startDate} onChange={(e) => set({ startDate: e.target.value })} />
          <Field label="New expiry date" type="date" required value={v.newExpiryDate} error={errors.newExpiryDate} onChange={(e) => set({ newExpiryDate: e.target.value })} />
          <Field label={`Renewal amount (${service.currency})`} inputMode="decimal" value={v.amount} error={errors.amount} onChange={(e) => set({ amount: e.target.value })} />
          <Field label={`Tax (${service.currency})`} inputMode="decimal" value={v.taxAmount} error={errors.taxAmount} onChange={(e) => set({ taxAmount: e.target.value })} hint={`Total ${formatMoney(total, service.currency)}`} />
        </div>
        <h3 className="sub-head">Payment received</h3>
        <div className="form-grid"><PaymentFields v={v} set={set} currency={service.currency} total={total} errors={errors} /></div>
      </form>
    </Modal>
  );
}

/** Records a payment against a term that is already open (a balance paid later, a failed attempt, a refund). */
export function RecordPaymentModal({ term, onClose, onDone }) {
  const { workspace } = useAuth();
  const toast = useToast();
  const [v, setV] = useState({ paymentDate: todayISO(workspace.timezone), paymentAmount: String(term.balance > 0 ? term.balance.toFixed(2) : ''), method: 'bank_transfer', status: 'paid', transactionRef: '', invoiceNumber: '', notes: '' });
  const [errors, setErrors] = useState({});
  const [serverError, setServerError] = useState('');
  const [busy, setBusy] = useState(false);
  const set = (patch) => setV((s) => ({ ...s, ...patch }));
  const submit = async (e) => {
    e.preventDefault();
    const err = {};
    if (!AMOUNT.test(v.paymentAmount)) err.paymentAmount = 'Enter an amount like 500 or 500.50';
    if (!v.paymentDate) err.paymentDate = 'Choose the payment date';
    setErrors(err);
    if (Object.keys(err).length) return;
    setBusy(true); setServerError('');
    try {
      await business.terms.pay(workspace.id, term.id, paymentPayload(v));
      toast.success('Payment recorded');
      onDone();
    } catch (x) { setServerError(apiError(x).message); } finally { setBusy(false); }
  };
  return (
    <Modal wide title={`Record payment: ${term.serviceName} (term ${term.termNo})`} onClose={onClose} footer={(
      <>
        <Button variant="secondary" onClick={onClose}>Cancel</Button>
        <Button type="submit" form="pay-form" icon="save" loading={busy}>Record payment</Button>
      </>
    )}>
      <form id="pay-form" className="stack" onSubmit={submit} noValidate>
        {serverError && <div className="form-error" role="alert">{serverError}</div>}
        <p className="muted" style={{ margin: 0 }}>Collected {formatMoney(term.collected, term.currency)} of {formatMoney(term.totalAmount, term.currency)}; balance {formatMoney(term.balance, term.currency)}.</p>
        <div className="form-grid"><PaymentFields v={v} set={set} currency={term.currency} total={term.totalAmount} errors={errors} statuses={['paid', 'partially_paid', 'pending', 'failed', 'refunded']} /></div>
        <p className="muted" style={{ margin: 0 }}>Only record payments already made elsewhere. Never enter card numbers or bank credentials.</p>
      </form>
    </Modal>
  );
}

export function SendReminderModal({ service, onClose }) {
  const { workspace } = useAuth();
  const toast = useToast();
  const [audience, setAudience] = useState('both');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const go = async () => {
    setBusy(true); setError('');
    try {
      const r = await business.services.sendReminder(workspace.id, service.id, audience);
      toast.success(`${r.queued} email${r.queued === 1 ? '' : 's'} queued`);
      onClose();
    } catch (x) { setError(apiError(x).message); } finally { setBusy(false); }
  };
  return (
    <Modal title={`Send reminder: ${service.name}`} onClose={onClose} footer={(
      <>
        <Button variant="secondary" onClick={onClose}>Cancel</Button>
        <Button icon="send" loading={busy} onClick={go}>Send now</Button>
      </>
    )}>
      <div className="stack">
        {error && <div className="form-error" role="alert">{error}</div>}
        <p>Sends the reminder email for {service.clientName} straight away. The usual schedule is not affected.</p>
        <Field label="Send to" as="select" value={audience} onChange={(e) => setAudience(e.target.value)}>
          <option value="both">The client and our team</option>
          <option value="client">The client only</option>
          <option value="internal">Our team only</option>
        </Field>
      </div>
    </Modal>
  );
}
