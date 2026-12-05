import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { business } from '../../api/index.js';
import { apiError } from '../../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { Button, Field, Modal } from '../../components/common/ui.jsx';
import { useToast } from '../../components/common/Toast.jsx';
import { formatDate, todayISO } from '../../utils/format.js';

const nextDay = (iso) => new Date(Date.parse(`${iso}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
const RENEWABLE = ['active', 'due_soon', 'grace', 'expired'];

/** Renew, Suspend and Resume buttons of one subscription, with their dialogs. */
export function RenewalActions({ subscription: s, reload }) {
  const { workspace } = useAuth();
  const navigate = useNavigate();
  const toast = useToast();
  const [modal, setModal] = useState(null);
  const [v, setV] = useState({});
  const [errors, setErrors] = useState({});
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const set = (patch) => setV((old) => ({ ...old, ...patch }));
  const bind = (name) => ({ value: v[name], error: errors[name], onChange: (e) => set({ [name]: e.target.value }) });
  const open = (kind, values) => { setV(values); setErrors({}); setError(''); setBusy(false); setModal(kind); };

  const run = async (fn) => {
    setBusy(true); setError(''); setErrors({});
    try { await fn(); setModal(null); } catch (e) { const x = apiError(e); setError(x.message); setErrors(x.fields ?? {}); }
    setBusy(false);
  };
  const renew = () => run(async () => {
    const r = await business.subscriptions.renew(workspace.id, s.id, {
      startDate: v.startDate || null, termMonths: Number(v.termMonths) || null, unitPrice: v.unitPrice === '' ? null : v.unitPrice,
      createInvoice: v.createInvoice, sendConfirmation: v.sendConfirmation,
    });
    toast.success('Subscription renewed');
    r.warnings.forEach((w) => toast.error(w));
    navigate(`/app/business/subscriptions/${r.subscription.id}`);
  });
  const suspend = () => run(async () => {
    await business.subscriptions.suspend(workspace.id, s.id, { reason: v.reason.trim(), fromDate: v.fromDate || null });
    toast.success('Subscription suspended');
    reload();
  });
  const resume = () => run(async () => {
    await business.subscriptions.resume(workspace.id, s.id, { extend: v.extend });
    toast.success('Subscription resumed');
    reload();
  });

  const footer = (label, action, disabled) => (
    <><Button variant="secondary" onClick={() => setModal(null)}>Close</Button><Button icon="confirm" loading={busy} disabled={disabled} onClick={action}>{label}</Button></>
  );
  const alert = error && <div className="form-error" role="alert">{error}</div>;

  return (
    <>
      {s.expiryDate && RENEWABLE.includes(s.status) && (
        <Button icon="renew" onClick={() => open('renew', { startDate: nextDay(s.expiryDate), termMonths: s.termMonths ? String(s.termMonths) : '', unitPrice: s.unitPrice, createInvoice: true, sendConfirmation: true })}>Renew</Button>
      )}
      {['active', 'due_soon'].includes(s.status) && <Button variant="secondary" onClick={() => open('suspend', { reason: '', fromDate: todayISO(workspace.timezone) })}>Suspend</Button>}
      {s.status === 'suspended' && <Button icon="confirm" onClick={() => open('resume', { extend: false })}>Resume</Button>}

      {modal === 'renew' && (
        <Modal wide title="Renew subscription" onClose={() => setModal(null)} footer={footer('Renew now', renew)}>
          <div className="stack">
            {alert}
            <p className="muted" style={{ margin: 0 }}>The current term ends on {formatDate(s.expiryDate)}. Renewing adds a new term; this one stays as it is.</p>
            <div className="form-grid">
              <Field label="New start date" type="date" {...bind('startDate')} />
              <Field label="Term length (months)" type="number" min="1" {...bind('termMonths')} />
              <Field label={`Unit price (${s.currency})`} inputMode="decimal" {...bind('unitPrice')} />
            </div>
            <label className="checkbox"><input type="checkbox" checked={v.createInvoice} onChange={(e) => set({ createInvoice: e.target.checked })} /> Create and issue the first invoice</label>
            <label className="checkbox"><input type="checkbox" checked={v.sendConfirmation} onChange={(e) => set({ sendConfirmation: e.target.checked })} /> Email a renewal confirmation to the client</label>
          </div>
        </Modal>
      )}
      {modal === 'suspend' && (
        <Modal title="Suspend subscription" onClose={() => setModal(null)} footer={footer('Suspend now', suspend, !v.reason?.trim())}>
          <div className="stack">
            {alert}
            <p className="muted" style={{ margin: 0 }}>Billing and reminders pause until you resume.</p>
            <Field label="Reason" required maxLength={500} {...bind('reason')} />
            <Field label="Suspended from" type="date" max={todayISO(workspace.timezone)} {...bind('fromDate')} />
          </div>
        </Modal>
      )}
      {modal === 'resume' && (
        <Modal title="Resume subscription" onClose={() => setModal(null)} footer={footer('Resume now', resume)}>
          <div className="stack">
            {alert}
            <p style={{ margin: 0 }}>Suspended since {formatDate(s.suspendedFrom)}.</p>
            <label className="checkbox"><input type="checkbox" checked={v.extend} onChange={(e) => set({ extend: e.target.checked })} /> Extend by the suspended days</label>
            <p className="muted" style={{ margin: 0 }}>
              {v.extend ? 'Bills not yet invoiced move later, and the expiry date moves with them.' : 'Billing periods that started while suspended are not charged. The expiry date stays.'}
            </p>
          </div>
        </Modal>
      )}
    </>
  );
}
