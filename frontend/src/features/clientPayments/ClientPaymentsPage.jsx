import { useState } from 'react';
import { clientPayments as api } from '../../api/index.js';
import { apiError } from '../../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { useDebouncedValue, useListParams } from '../../hooks/useListParams.js';
import { Button, Card, EmptyState, Field, Modal, PageHeader } from '../../components/common/ui.jsx';
import { DataTable } from '../../components/common/DataTable.jsx';
import { useToast } from '../../components/common/Toast.jsx';
import { INVOICE_METHODS, downloadBlob, formatDate, formatMoney, todayISO } from '../../utils/format.js';
import { ClientLink, useLookups } from '../clients/shared.jsx';

const AMOUNT = /^\d{1,12}(\.\d{1,2})?$/;
const cents = (v) => (AMOUNT.test(v || '') ? Math.round(Number(v) * 100) : 0);
const money = (c) => (c / 100).toFixed(2);

/** Oldest due invoice first, until the amount is used up. */
export function autoAllocate(amount, invoices) {
  let left = cents(amount);
  return Object.fromEntries(invoices.map((i) => {
    const take = Math.min(left, cents(i.balance));
    left -= take;
    return [i.id, take ? money(take) : ''];
  }));
}

export function ClientPaymentsPage() {
  const { workspace, can } = useAuth();
  const toast = useToast();
  const list = useListParams({ filters: ['clientId'] });
  const [text, setText] = useDebouncedValue(list.values.q, (q) => list.set({ q }));
  const lookups = useLookups();
  const state = useAsync(() => api.list(workspace.id, list.query), [workspace.id, list.key]);
  const [receiving, setReceiving] = useState(false);
  const run = async (fn) => { try { await fn(); } catch (e) { toast.error(apiError(e).message); } };
  const write = can('invoices.write');
  return (
    <>
      <PageHeader icon="payments" title="Receipts & Credit" subtitle="Money received from clients, with receipts and any credit they hold"
        actions={write && <Button icon="payments" onClick={() => setReceiving(true)}>Receive payment</Button>} />
      <Card pad={false}>
        <div className="card-body form-grid">
          <Field label="Search" placeholder="Receipt number, reference or client" value={text} onChange={(e) => setText(e.target.value)} />
          <Field label="Client" as="select" value={list.values.clientId ?? ''} onChange={(e) => list.set({ clientId: e.target.value })}>
            <option value="">All clients</option>
            {(lookups.clients ?? []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </Field>
        </div>
        <DataTable caption="Payments" rows={state.data?.items} meta={state.data?.meta} onPage={(page) => list.set({ page })} loading={state.loading} error={state.error} onRetry={state.reload}
          empty={<EmptyState icon="payments" title="No payments yet" text="Record money received from a client to issue a receipt." />}
          columns={[
            { key: 'r', header: 'Receipt', render: (p) => <><strong>{p.receiptNumber}</strong><div className="muted">{formatDate(p.paymentDate)}</div></> },
            { key: 'c', header: 'Client', render: (p) => <ClientLink id={p.clientId} name={p.clientName} /> },
            { key: 'a', header: 'Received', render: (p) => <>{formatMoney(p.amount, p.currency)}<div className="muted">{INVOICE_METHODS.find(([k]) => k === p.method)?.[1]}{p.transactionRef ? ` · ${p.transactionRef}` : ''}</div></> },
            { key: 'i', header: 'Applied to', render: (p) => p.invoiceNumbers ?? '—' },
            { key: 'cr', header: 'Credit left', render: (p) => (Number(p.credit) > 0 ? <strong>{formatMoney(p.credit, p.currency)}</strong> : '—') },
            { key: 'x', header: 'Actions', render: (p) => (
              <div className="row">
                <Button size="sm" variant="secondary" icon="download" aria-label={`Download receipt ${p.receiptNumber}`} onClick={() => run(async () => downloadBlob(await api.receiptBlob(workspace.id, p.id), `${p.receiptNumber}.pdf`))}>Receipt</Button>
                {write && <Button size="sm" variant="secondary" icon="email" onClick={() => run(async () => { const r = await api.sendReceipt(workspace.id, p.id); toast.success(`Receipt queued for ${r.recipients.join(', ')}`); })}>Email</Button>}
                {p.hasAttachment && <Button size="sm" variant="secondary" icon="attach" onClick={() => run(async () => downloadBlob(await api.slipBlob(workspace.id, p.id), `slip-${p.receiptNumber}`))}>Slip</Button>}
              </div>
            ) },
          ]} />
      </Card>
      {receiving && <ReceiveModal clients={lookups.clients ?? []} onClose={() => setReceiving(false)} onDone={() => { setReceiving(false); state.reload(); }} />}
    </>
  );
}

export function ReceiveModal({ clients, onClose, onDone }) {
  const { workspace } = useAuth();
  const toast = useToast();
  const [v, setV] = useState({ clientId: '', paymentDate: todayISO(workspace.timezone), amount: '', method: 'bank_transfer', transactionRef: '', notes: '', sendReceipt: true });
  const [manual, setManual] = useState(null); // null = filled automatically
  const [file, setFile] = useState(null);
  const [errors, setErrors] = useState({});
  const [serverError, setServerError] = useState('');
  const [busy, setBusy] = useState(false);
  const open = useAsync(() => (v.clientId ? api.open(workspace.id, v.clientId) : Promise.resolve(null)), [workspace.id, v.clientId]);
  const currency = workspace.defaultCurrency;
  const invoices = (open.data?.invoices ?? []).filter((i) => i.currency === currency);
  const credit = open.data?.credit.find((c) => c.currency === currency);
  const alloc = manual ?? autoAllocate(v.amount, invoices);
  const applied = invoices.reduce((sum, i) => sum + cents(alloc[i.id]), 0);
  const left = cents(v.amount) - applied;
  const set = (p) => setV((s) => ({ ...s, ...p }));

  const submit = async (e) => {
    e.preventDefault();
    const err = {};
    if (!v.clientId) err.clientId = 'Choose the client';
    if (!cents(v.amount)) err.amount = 'Enter the amount received';
    if (!v.paymentDate) err.paymentDate = 'Choose the payment date';
    if (left < 0) err.allocations = 'You applied more than the amount received';
    for (const i of invoices) if (alloc[i.id] && (!AMOUNT.test(alloc[i.id]) || cents(alloc[i.id]) > cents(i.balance))) err.allocations = `${i.invoiceNumber}: at most ${formatMoney(i.balance, i.currency)}`;
    if (file && !['application/pdf', 'image/png', 'image/jpeg'].includes(file.type)) err.file = 'A PDF, PNG or JPEG file';
    setErrors(err);
    if (Object.keys(err).length) return;
    setBusy(true); setServerError('');
    try {
      const r = await api.receive(workspace.id, {
        clientId: v.clientId, paymentDate: v.paymentDate, amount: v.amount, currency, method: v.method, transactionRef: v.transactionRef || null,
        notes: v.notes || null, sendReceipt: v.sendReceipt,
        allocations: invoices.filter((i) => cents(alloc[i.id])).map((i) => ({ invoiceId: i.id, amount: alloc[i.id] })),
      });
      if (file) {
        try { await api.uploadSlip(workspace.id, r.id, file); } catch (x) { toast.error(`Payment recorded, but the slip was not saved: ${apiError(x).message}`); }
      }
      toast.success(`Receipt ${r.receiptNumber} created`);
      onDone();
    } catch (x) { const er = apiError(x); setServerError(er.message); setErrors(er.fields || {}); } finally { setBusy(false); }
  };

  return (
    <Modal wide title="Receive payment" onClose={onClose} footer={(
      <><Button variant="secondary" onClick={onClose}>Cancel</Button><Button type="submit" form="receive" icon="save" loading={busy} disabled={open.loading}>Record payment</Button></>
    )}>
      <form id="receive" className="stack" onSubmit={submit} noValidate>
        {serverError && <div className="form-error" role="alert">{serverError}</div>}
        <div className="form-grid">
          <Field label="Client" as="select" required value={v.clientId} error={errors.clientId} onChange={(e) => { set({ clientId: e.target.value }); setManual(null); }}>
            <option value="">Choose a client</option>
            {clients.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </Field>
          <Field label={`Amount received (${currency})`} inputMode="decimal" required value={v.amount} error={errors.amount} onChange={(e) => { set({ amount: e.target.value }); setManual(null); }} />
          <Field label="Payment date" type="date" required value={v.paymentDate} error={errors.paymentDate} onChange={(e) => set({ paymentDate: e.target.value })} />
          <Field label="Payment method" as="select" value={v.method} onChange={(e) => set({ method: e.target.value })}>{INVOICE_METHODS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</Field>
          <Field label="Transaction reference" value={v.transactionRef} onChange={(e) => set({ transactionRef: e.target.value })} />
          <Field label="Payment slip (optional)" type="file" accept="application/pdf,image/png,image/jpeg" error={errors.file} onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
          <Field className="span-2" label="Notes" as="textarea" value={v.notes} onChange={(e) => set({ notes: e.target.value })} />
        </div>
        {v.clientId && open.data && (
          <fieldset className="stack">
            <legend>Apply to unpaid invoices</legend>
            {credit && <p className="muted" style={{ margin: 0 }}>This client already holds {formatMoney(credit.amount, credit.currency)} credit. Use it from the invoice screen.</p>}
            {!invoices.length && <p className="muted" style={{ margin: 0 }}>No unpaid invoices. The whole amount is kept as client credit.</p>}
            {invoices.map((i) => (
              <Field key={i.id} label={`${i.invoiceNumber} · due ${formatDate(i.dueDate)} · balance ${formatMoney(i.balance, i.currency)}`} inputMode="decimal"
                value={alloc[i.id] ?? ''} onChange={(e) => setManual({ ...alloc, [i.id]: e.target.value })} />
            ))}
            {errors.allocations && <div className="form-error" role="alert">{errors.allocations}</div>}
            {left > 0 && <p style={{ margin: 0 }}>Kept as client credit: <strong>{formatMoney(money(left), currency)}</strong></p>}
          </fieldset>
        )}
        <label className="checkbox"><input type="checkbox" checked={v.sendReceipt} onChange={(e) => set({ sendReceipt: e.target.checked })} />Email the receipt to the client</label>
        <p className="muted" style={{ margin: 0 }}>Only record payments already made elsewhere. A recorded payment cannot be deleted.</p>
      </form>
    </Modal>
  );
}
