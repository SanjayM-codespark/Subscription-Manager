import { useState } from 'react';
import { business, clientMoney as api } from '../../api/index.js';
import { apiError } from '../../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { Async, Button, Card, ConfirmDialog, EmptyState, Field, Modal } from '../../components/common/ui.jsx';
import { DataTable } from '../../components/common/DataTable.jsx';
import { useToast } from '../../components/common/Toast.jsx';
import { downloadBlob, formatDate, formatMoney, todayISO } from '../../utils/format.js';

const METHODS = [['bank_transfer', 'Bank transfer'], ['duitnow', 'DuitNow'], ['fpx', 'FPX'], ['upi', 'UPI'], ['cash', 'Cash'], ['cheque', 'Cheque'], ['card', 'Card'], ['other', 'Other']];
const AMOUNT = /^\d{1,12}(\.\d{1,2})?$/;

function Statement({ clientId }) {
  const { workspace, can } = useAuth();
  const toast = useToast();
  const [period, setPeriod] = useState({ from: `${todayISO(workspace.timezone).slice(0, 4)}-01-01`, to: todayISO(workspace.timezone) });
  const [busy, setBusy] = useState('');
  const run = async (name, fn) => { setBusy(name); try { await fn(); } catch (e) { toast.error(apiError(e).message); } setBusy(''); };
  return (
    <Card icon="reports" title="Statement of account">
      <div className="stack">
        <div className="form-grid">
          <Field label="From" type="date" value={period.from} onChange={(e) => setPeriod({ ...period, from: e.target.value })} />
          <Field label="To" type="date" value={period.to} onChange={(e) => setPeriod({ ...period, to: e.target.value })} />
        </div>
        <div className="row">
          <Button variant="secondary" icon="pdf" loading={busy === 'pdf'} onClick={() => run('pdf', async () => downloadBlob(await api.statementPdf(workspace.id, clientId, period), 'statement.pdf'))}>Download statement</Button>
          {can('invoices.write') && <Button variant="secondary" icon="email" loading={busy === 'send'} onClick={() => run('send', async () => { const r = await api.sendStatement(workspace.id, clientId, period); toast.success(`Statement queued for ${r.recipients.join(', ')}`); })}>Email to client</Button>}
        </div>
      </div>
    </Card>
  );
}

function DepositModal({ clientId, onClose, onDone }) {
  const { workspace } = useAuth();
  const toast = useToast();
  const subs = useAsync(() => business.subscriptions.list(workspace.id, { clientId, pageSize: 100 }), [workspace.id, clientId]);
  const [v, setV] = useState({ amount: '', receivedOn: todayISO(workspace.timezone), method: 'bank_transfer', subscriptionId: '', reference: '' });
  const [error, setError] = useState('');
  const set = (patch) => setV((x) => ({ ...x, ...patch }));
  const save = async () => {
    if (!AMOUNT.test(v.amount) || !Number(v.amount)) { setError('Enter an amount above zero'); return; }
    try {
      await api.addDeposit(workspace.id, { ...v, clientId, subscriptionId: v.subscriptionId || null, reference: v.reference || null });
      toast.success('Deposit recorded'); onDone();
    } catch (e) { setError(apiError(e).message); }
  };
  return (
    <Modal title="Record a deposit" onClose={onClose} footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button icon="save" onClick={save}>Save deposit</Button></>}>
      <div className="stack">
        {error && <div className="form-error" role="alert">{error}</div>}
        <div className="form-grid">
          <Field label={`Amount (${workspace.defaultCurrency})`} required inputMode="decimal" value={v.amount} onChange={(e) => set({ amount: e.target.value.trim() })} />
          <Field label="Received on" type="date" required value={v.receivedOn} onChange={(e) => set({ receivedOn: e.target.value })} />
          <Field label="Method" as="select" value={v.method} onChange={(e) => set({ method: e.target.value })}>{METHODS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</Field>
          <Field label="For subscription (optional)" as="select" value={v.subscriptionId} onChange={(e) => set({ subscriptionId: e.target.value })}>
            <option value="">Not linked</option>
            {(subs.data?.items ?? []).map((s) => <option key={s.id} value={s.id}>SUB-{String(s.number).padStart(4, '0')} {s.serviceName}</option>)}
          </Field>
          <Field label="Reference (optional)" value={v.reference} maxLength={200} onChange={(e) => set({ reference: e.target.value })} />
        </div>
      </div>
    </Modal>
  );
}

function MoveModal({ deposit, onClose, onDone }) {
  const { workspace } = useAuth();
  const toast = useToast();
  const [v, setV] = useState({ kind: 'refund', amount: deposit.held, date: todayISO(workspace.timezone), reason: '' });
  const [error, setError] = useState('');
  const set = (patch) => setV((x) => ({ ...x, ...patch }));
  const save = async () => {
    if (!v.reason.trim()) { setError('Say why'); return; }
    try { await api.moveDeposit(workspace.id, deposit.id, v); toast.success('Saved'); onDone(); } catch (e) { const x = apiError(e); setError(x.fields?.amount ?? x.fields?.date ?? x.message); }
  };
  return (
    <Modal title={`Refund or deduct from ${deposit.number}`} onClose={onClose} footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button icon="save" onClick={save}>Save</Button></>}>
      <div className="stack">
        {error && <div className="form-error" role="alert">{error}</div>}
        <p style={{ margin: 0 }}>Held now: <strong>{formatMoney(deposit.held, deposit.currency)}</strong></p>
        <div className="form-grid">
          <Field label="What happens" as="select" value={v.kind} onChange={(e) => set({ kind: e.target.value })}><option value="refund">Refund to the client</option><option value="deduction">Deduct (we keep it)</option></Field>
          <Field label="Amount" required inputMode="decimal" value={v.amount} onChange={(e) => set({ amount: e.target.value.trim() })} />
          <Field label="Date" type="date" required value={v.date} onChange={(e) => set({ date: e.target.value })} />
        </div>
        <Field label="Reason" required value={v.reason} maxLength={500} onChange={(e) => set({ reason: e.target.value })} />
      </div>
    </Modal>
  );
}

function Deposits({ clientId }) {
  const { workspace, can } = useAuth();
  const state = useAsync(() => api.deposits(workspace.id, clientId), [workspace.id, clientId]);
  const [modal, setModal] = useState(null); // 'add' or a deposit
  const write = can('invoices.write');
  const toast = useToast();
  const [removing, setRemoving] = useState(null);
  const done = () => { setModal(null); state.reload(); };
  const remove = async () => {
    try { await api.removeDeposit(workspace.id, removing.id); toast.success('Deposit deleted'); state.reload(); } catch (e) { toast.error(apiError(e).message); }
    setRemoving(null);
  };
  return (
    <Card icon="receipt" title="Deposits">
      <div className="stack">
        <p className="muted" style={{ margin: 0 }}>Money held for the client, such as a rental deposit. It is not counted as income.</p>
        {write && <div><Button icon="add" onClick={() => setModal('add')}>Record deposit</Button></div>}
        <Async state={state}>
          {(rows) => (
            <DataTable caption="Deposits" rows={rows ?? []} showId={false} empty={<EmptyState icon="receipt" title="No deposits" />}
              columns={[
                { key: 'n', header: 'Deposit', render: (d) => <><strong>{d.number}</strong><div className="muted">{formatDate(d.receivedOn)}{d.subscriptionNumber ? ` · SUB-${String(d.subscriptionNumber).padStart(4, '0')}` : ''}</div></> },
                { key: 'a', header: 'Received', render: (d) => formatMoney(d.amount, d.currency) },
                { key: 'm', header: 'Refunds and deductions', render: (d) => (d.movements.length ? d.movements.map((m) => <div key={m.id}>{m.kind === 'refund' ? 'Refunded' : 'Deducted'} {formatMoney(m.amount, d.currency)} on {formatDate(m.date)}: {m.reason}</div>) : '—') },
                { key: 'h', header: 'Still held', render: (d) => <strong>{formatMoney(d.held, d.currency)}</strong> },
                { key: 'x', header: '', render: (d) => (
                  <div className="row">
                    {write && Number(d.held) > 0 && <Button size="sm" variant="secondary" aria-label={`Refund or deduct ${d.number}`} onClick={() => setModal(d)}>Refund / deduct</Button>}
                    {can('invoices.manage') && d.movements.length === 0 && <Button size="sm" variant="secondary" icon="delete" aria-label={`Delete ${d.number}`} onClick={() => setRemoving(d)}>Delete</Button>}
                  </div>
                ) },
              ]} />
          )}
        </Async>
      </div>
      {removing && <ConfirmDialog danger title={`Delete ${removing.number}?`} message="Use this only for a deposit entered by mistake." confirmLabel="Delete" onConfirm={remove} onClose={() => setRemoving(null)} />}
      {modal === 'add' && <DepositModal clientId={clientId} onClose={() => setModal(null)} onDone={done} />}
      {modal && modal !== 'add' && <MoveModal deposit={modal} onClose={() => setModal(null)} onDone={done} />}
    </Card>
  );
}

export function ClientMoney({ clientId }) {
  return <div className="stack"><Statement clientId={clientId} /><Deposits clientId={clientId} /></div>;
}
