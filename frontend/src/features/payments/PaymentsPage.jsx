import { useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { payments as api } from '../../api/index.js';
import { apiError } from '../../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { Badge, Button, Card, EmptyState, Field, Modal, PageHeader } from '../../components/common/ui.jsx';
import { DataTable } from '../../components/common/DataTable.jsx';
import { useDebouncedValue, useListParams } from '../../hooks/useListParams.js';
import { useToast } from '../../components/common/Toast.jsx';
import { PaymentForm } from './PaymentForm.jsx';
import { Icon } from '../../components/common/Icon.jsx';
import { METHODS, STATUS_TONE, downloadBlob, formatDate, formatMoney, methodLabel, toneIcon } from '../../utils/format.js';

export function PaymentsPage() {
  const { workspace, can, user } = useAuth();
  const toast = useToast();
  const list = useListParams({ filters: ['from', 'to', 'method'], defaults: { sort: 'date', order: 'desc' } });
  const [search, setSearch] = useDebouncedValue(list.values.q, (q) => list.set({ q }));
  const [correcting, setCorrecting] = useState(null);
  const fileRef = useRef(null);
  const [uploadFor, setUploadFor] = useState(null);
  const wid = workspace.id;
  const state = useAsync(() => api.list(wid, list.query), [wid, list.key]);
  const set = list.set;
  const filters = list.values;
  const filtered = !!(filters.q || filters.from || filters.to || filters.method);

  const upload = async (file) => {
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) { toast.error('Receipts must be 5 MB or smaller'); return; }
    try { await api.uploadReceipt(wid, uploadFor, file); toast.success('Receipt attached'); state.reload(); } catch (e) { toast.error(apiError(e).message); }
    setUploadFor(null);
  };
  const download = async (p) => {
    try { downloadBlob(await api.receiptBlob(wid, p.id), `receipt-payment-${p.number}`); } catch (e) { toast.error(apiError(e).message); }
  };
  const canEdit = (p) => p.status === 'confirmed' && (can('payment.write') || (workspace.role === 'member' && p.recordedBy === user.id));

  return (
    <>
      <PageHeader icon="payments" title="Payments" subtitle="Payments you recorded for renewals paid outside this app." />
      <Card pad={false}>
        <div className="filters">
          <Field label={<><Icon name="search" /> Search</>} type="search" placeholder="Renewal or reference" value={search} onChange={(e) => setSearch(e.target.value)} />
          <Field label={<><Icon name="filter" /> From</>} type="date" value={filters.from} onChange={(e) => set({ from: e.target.value })} />
          <Field label="To" type="date" value={filters.to} onChange={(e) => set({ to: e.target.value })} />
          <Field label="Method" as="select" value={filters.method} onChange={(e) => set({ method: e.target.value })}>
            <option value="">All methods</option>{METHODS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </Field>
        </div>
        <input ref={fileRef} type="file" accept="application/pdf,image/png,image/jpeg" hidden onChange={(e) => { upload(e.target.files[0]); e.target.value = ''; }} />
        {state.data?.totals?.length > 0 && (
          <div className="row" style={{ padding: '.75rem 1rem' }}>
            <strong>Totals (confirmed):</strong>
            {state.data.totals.map((t) => <Badge key={t.currency} tone="info" icon="payments">{formatMoney(t.total, t.currency)} · {t.count}</Badge>)}
          </div>
        )}
        <DataTable caption="Payments" rows={state.data?.items} meta={state.data?.meta} loading={state.loading} error={state.error} onRetry={state.reload}
          filtered={filtered} onPage={list.setPage} onPageSize={list.setPageSize} sort={filters.sort} order={filters.order} onSort={list.setSort}
          empty={<EmptyState icon={filtered ? 'search' : 'payments'} title="No payments found" text={filtered ? 'Try a different search or date range.' : "Record a payment from a renewal's page."} />}
          columns={[
            { key: 'd', header: 'Date', sortKey: 'date', render: (p) => formatDate(p.paymentDate) },
            { key: 'r', header: 'Renewal', sortKey: 'renewal', render: (p) => <Link to={`/app/renewals/${p.renewalId}`}>{p.renewalName}</Link> },
            { key: 'a', header: 'Amount', sortKey: 'amount', className: 'num', render: (p) => formatMoney(p.amount, p.currency) },
            { key: 'm', header: 'Method', render: (p) => methodLabel(p.method) },
            { key: 'ref', header: 'Reference', render: (p) => p.transactionRef ?? '—' },
            { key: 's', header: 'Status', render: (p) => <Badge tone={STATUS_TONE[p.status]} icon={toneIcon(STATUS_TONE[p.status])}>{p.status}</Badge> },
            { key: 'act', header: '', render: (p) => (
              <div className="row">
                {p.hasReceipt ? <Button size="sm" variant="secondary" icon="download" onClick={() => download(p)}>Receipt</Button> : null}
                {canEdit(p) && <Button size="sm" variant="secondary" icon="attach" onClick={() => { setUploadFor(p.id); fileRef.current?.click(); }}>{p.hasReceipt ? 'Replace' : 'Attach receipt'}</Button>}
                {canEdit(p) && <Button size="sm" variant="secondary" icon="edit" onClick={() => setCorrecting(p)}>Correct</Button>}
              </div>
            ) },
          ]} />
      </Card>
      {correcting && (
        <Modal title="Correct payment" wide onClose={() => setCorrecting(null)} footer={<><Button variant="secondary" onClick={() => setCorrecting(null)}>Cancel</Button><Button type="submit" form="correct-form" icon="save">Save correction</Button></>}>
          <p className="muted">The original payment is marked voided and kept for the audit trail; a corrected record replaces it.</p>
          <PaymentForm id="correct-form" workspace={workspace} initial={correcting} requireReason hideSubmit
            onSubmit={(v) => api.correct(wid, correcting.id, v)} onDone={() => { toast.success('Payment corrected'); setCorrecting(null); state.reload(); }} />
        </Modal>
      )}
    </>
  );
}
