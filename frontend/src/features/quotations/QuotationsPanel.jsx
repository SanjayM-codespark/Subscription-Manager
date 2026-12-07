import { useState } from 'react';
import { business, quotations as api } from '../../api/index.js';
import { apiError } from '../../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { Async, Badge, Button, Card, ConfirmDialog, Field, Modal } from '../../components/common/ui.jsx';
import { DataTable } from '../../components/common/DataTable.jsx';
import { useToast } from '../../components/common/Toast.jsx';
import { downloadBlob, formatDate, formatMoney } from '../../utils/format.js';

const TONE = { open: ['Waiting for answer', 'info'], approved: ['Approved', 'success'], declined: ['Declined', 'neutral'], lapsed: ['Out of date', 'warn'] };
const AMOUNT = /^\d{1,12}(\.\d{1,2})?$/;

function QuoteModal({ subscription, onClose, onDone }) {
  const { workspace } = useAuth();
  const toast = useToast();
  const [v, setV] = useState({ unitPrice: subscription.unitPrice, termMonths: String(subscription.termMonths ?? ''), validDays: '14', note: '' });
  const [error, setError] = useState('');
  const set = (patch) => setV((old) => ({ ...old, ...patch }));
  const save = async () => {
    if (!AMOUNT.test(v.unitPrice) || !Number(v.termMonths) || !Number(v.validDays)) { setError('Enter the price, the months and the days'); return; }
    try {
      await api.create(workspace.id, subscription.id, { unitPrice: v.unitPrice, termMonths: Number(v.termMonths), validDays: Number(v.validDays), note: v.note.trim() || null });
      toast.success('Quotation made'); onDone();
    } catch (e) { setError(apiError(e).message); }
  };
  return (
    <Modal title="New renewal quotation" onClose={onClose} footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button icon="save" onClick={save}>Make quotation</Button></>}>
      <div className="stack">
        {error && <div className="form-error" role="alert">{error}</div>}
        <div className="form-grid">
          <Field label={`Unit price (${subscription.currency})`} required inputMode="decimal" value={v.unitPrice} onChange={(e) => set({ unitPrice: e.target.value.trim() })} />
          <Field label="New term (months)" required type="number" min="1" value={v.termMonths} onChange={(e) => set({ termMonths: e.target.value })} />
          <Field label="Valid for (days)" required type="number" min="1" value={v.validDays} onChange={(e) => set({ validDays: e.target.value })} />
        </div>
        <Field label="Note to the client (optional)" as="textarea" maxLength={1000} value={v.note} onChange={(e) => set({ note: e.target.value })} />
        <p className="muted" style={{ margin: 0 }}>This makes a PDF only. Nothing is billed and nothing is sent until you choose to.</p>
      </div>
    </Modal>
  );
}

/** Quotations for the next term of a subscription. `onRenewed` reloads the page after renewing from an approved one. */
export function QuotationsPanel({ subscription, onRenewed }) {
  const { workspace, can } = useAuth();
  const toast = useToast();
  const state = useAsync(() => api.list(workspace.id, subscription.id), [workspace.id, subscription.id]);
  const [adding, setAdding] = useState(false);
  const [renewing, setRenewing] = useState(null);
  const write = can('clients.write');
  const open = subscription.status !== 'draft' && subscription.status !== 'cancelled' && subscription.status !== 'suspended' && !!subscription.expiryDate && !subscription.renewedToId;
  const run = async (fn, message) => { try { await fn(); toast.success(message); state.reload(); } catch (e) { toast.error(apiError(e).message); } };
  const renew = async () => {
    const q = renewing;
    setRenewing(null);
    try {
      const r = await business.subscriptions.renew(workspace.id, subscription.id, { unitPrice: q.unitPrice, termMonths: q.termMonths, createInvoice: true, sendConfirmation: true });
      toast.success('Renewed');
      (r.warnings ?? []).forEach((w) => toast.error(w));
      onRenewed?.();
    } catch (e) { toast.error(apiError(e).message); }
  };
  const rows = Array.isArray(state.data) ? state.data : [];
  if (!open && !rows.length) return null;
  return (
    <Card icon="reports" title="Renewal quotations" actions={write && open && <Button size="sm" variant="secondary" icon="add" onClick={() => setAdding(true)}>New quotation</Button>}>
      {subscription.autoRenew && open && <p className="form-notice" role="status">Auto-renew is on: this subscription renews at its current price even if a quotation is not answered. Switch auto-renew off while you wait.</p>}
      <Async state={state}>
        {() => (rows.length === 0 ? <p className="muted" style={{ margin: 0 }}>Send the price of the next term to the client before you renew.</p> : (
          <DataTable caption="Renewal quotations" rows={rows} showId={false}
            columns={[
              { key: 'n', header: 'Quotation', render: (q) => <><strong>{q.number}</strong><div className="muted">{formatDate(q.date)} · valid until {formatDate(q.validUntil)}</div></> },
              { key: 't', header: 'New term', render: (q) => `${formatDate(q.startDate)} to ${formatDate(q.expiryDate)}` },
              { key: 'a', header: 'Amount', render: (q) => <>{formatMoney(q.termTotal, q.currency)}<div className="muted">{formatMoney(q.totalPerBill, q.currency)} per bill</div></> },
              { key: 's', header: 'Answer', render: (q) => { const [label, tone] = TONE[q.lapsed ? 'lapsed' : q.status]; return <><Badge tone={tone}>{label}</Badge>{q.answeredByClient && <div className="muted">By the client in the portal</div>}</>; } },
              { key: 'x', header: '', render: (q) => (
                <div className="row">
                  <Button size="sm" variant="secondary" icon="pdf" aria-label={`Download ${q.number}`} onClick={async () => { try { downloadBlob(await api.pdf(workspace.id, subscription.id, q.id), `${q.number}.pdf`); } catch (e) { toast.error(apiError(e).message); } }}>PDF</Button>
                  {write && q.status === 'open' && !q.lapsed && <Button size="sm" variant="secondary" icon="email" aria-label={`Email ${q.number}`} onClick={() => run(() => api.send(workspace.id, subscription.id, q.id), 'Quotation queued for the client')}>Email</Button>}
                  {write && q.status === 'open' && <Button size="sm" variant="secondary" aria-label={`Approve ${q.number}`} onClick={() => run(() => api.decide(workspace.id, subscription.id, q.id, 'approved'), 'Marked approved')}>Approved</Button>}
                  {write && q.status === 'open' && <Button size="sm" variant="secondary" aria-label={`Decline ${q.number}`} onClick={() => run(() => api.decide(workspace.id, subscription.id, q.id, 'declined'), 'Marked declined')}>Declined</Button>}
                  {write && open && q.status === 'approved' && <Button size="sm" onClick={() => setRenewing(q)}>Renew at this price</Button>}
                </div>
              ) },
            ]} />
        ))}
      </Async>
      {adding && <QuoteModal subscription={subscription} onClose={() => setAdding(false)} onDone={() => { setAdding(false); state.reload(); }} />}
      {renewing && <ConfirmDialog title={`Renew with ${renewing.number}?`} message="A new term starts at the quoted price. Its first invoice is made and the client gets a renewal confirmation email." confirmLabel="Renew" onConfirm={renew} onClose={() => setRenewing(null)} />}
    </Card>
  );
}
