import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { renewals as api } from '../../api/index.js';
import { apiError } from '../../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { Async, Badge, Button, Card, ConfirmDialog, EmptyState, Field, Modal, PageHeader } from '../../components/common/ui.jsx';
import { DataTable } from '../../components/common/DataTable.jsx';
import { useToast } from '../../components/common/Toast.jsx';
import { PaymentForm } from '../payments/PaymentForm.jsx';
import { ConditionBadge } from './RenewalListPage.jsx';
import { Icon } from '../../components/common/Icon.jsx';
import { STATUS_TONE, formatDate, formatDateTime, formatMoney, frequencyLabel, methodLabel, toneIcon } from '../../utils/format.js';

export function RenewalDetailPage() {
  const { renewalId } = useParams();
  const { workspace } = useAuth();
  const wid = workspace.id;
  const renewal = useAsync(() => api.get(wid, renewalId), [wid, renewalId]);
  const periods = useAsync(() => api.periods(wid, renewalId), [wid, renewalId]);
  const payments = useAsync(() => api.payments(wid, renewalId), [wid, renewalId]);
  const reloadAll = () => { renewal.reload(); periods.reload(); payments.reload(); };
  return (
    <Async state={renewal}>
      {(r) => <Detail r={r} periods={periods} payments={payments} reloadAll={reloadAll} />}
    </Async>
  );
}

function Detail({ r, periods, payments, reloadAll }) {
  const { workspace, can } = useAuth();
  const navigate = useNavigate();
  const toast = useToast();
  const [dialog, setDialog] = useState(null); // complete | pay | cancel | archive
  const [busy, setBusy] = useState(false);
  const wid = workspace.id;
  const active = r.status === 'active';
  const canWrite = can('renewal.write');
  const canComplete = active && r.currentPeriodId && can('renewal.complete', { renewal: r });
  const canPay = active && can('payment.write', { renewal: r });

  const lifecycle = async (kind) => {
    setBusy(true);
    try {
      await (kind === 'cancel' ? api.cancel : api.archive)(wid, r.id);
      toast.success(kind === 'cancel' ? 'Renewal cancelled' : 'Renewal archived');
      setDialog(null); reloadAll();
    } catch (e) { toast.error(apiError(e).message); } finally { setBusy(false); }
  };

  return (
    <>
      <PageHeader icon="renewals" title={r.name} subtitle={[r.vendor, r.categoryName].filter(Boolean).join(' · ')} actions={(
        <>
          {canComplete && <Button icon="complete" onClick={() => setDialog('complete')}>Complete renewal</Button>}
          {canPay && <Button variant="secondary" icon="payments" onClick={() => setDialog('pay')}>Record payment</Button>}
          {canWrite && active && <Link to={`/app/renewals/${r.id}/edit`} className="btn btn-secondary"><Icon name="edit" />Edit</Link>}
          {canWrite && active && <Button variant="secondary" icon="cancel" onClick={() => setDialog('cancel')}>Cancel</Button>}
          {canWrite && r.status !== 'archived' && <Button variant="secondary" icon="archive" onClick={() => setDialog('archive')}>Archive</Button>}
        </>
      )} />
      <div className="grid grid-2">
        <Card icon="info" title="Overview">
          <dl className="kv">
            <dt>Status</dt><dd><ConditionBadge renewal={r} /></dd>
            <dt>Expires</dt><dd>{formatDate(r.expiryDate)}</dd>
            <dt>Started</dt><dd>{formatDate(r.startDate)}</dd>
            <dt>Frequency</dt><dd>{frequencyLabel(r.frequency)}{r.customIntervalMonths ? ` (${r.customIntervalMonths} months)` : ''}</dd>
            <dt>Expected cost</dt><dd>{formatMoney(r.expectedCost, r.currency)}</dd>
            <dt>Auto-renews</dt><dd>{r.autoRenew ? 'Yes' : 'No'}</dd>
            {workspace.type === 'company' && <><dt>Assigned to</dt><dd>{r.assignedUserName ?? '—'}</dd></>}
            <dt>Reference</dt><dd>{r.referenceNumber ?? '—'}</dd>
          </dl>
        </Card>
        <Card icon="email" title="Contact and notes">
          <dl className="kv">
            <dt>Contact</dt><dd>{r.contactName ?? '—'}</dd>
            <dt>Email</dt><dd>{r.contactEmail ? <a href={`mailto:${r.contactEmail}`}>{r.contactEmail}</a> : '—'}</dd>
            <dt>Phone</dt><dd>{r.contactPhone ?? '—'}</dd>
            <dt>Description</dt><dd>{r.description ?? '—'}</dd>
            <dt>Notes</dt><dd>{r.notes ?? '—'}</dd>
          </dl>
        </Card>
      </div>

      <Card icon="history" title="Renewal history" pad={false}>
        <Async state={periods} empty={<EmptyState icon="history" title="No periods yet" />}>
          {(list) => (
            <DataTable caption="Renewal periods" rows={list} columns={[
              { key: 'p', header: 'Period', render: (p) => `${formatDate(p.periodStart)} to ${formatDate(p.periodEnd)}` },
              { key: 's', header: 'Status', render: (p) => <Badge tone={STATUS_TONE[p.status]} icon={toneIcon(STATUS_TONE[p.status])}>{p.status}</Badge> },
              { key: 'c', header: 'Cost', className: 'num', render: (p) => formatMoney(p.cost, p.currency) },
              { key: 'paid', header: 'Paid', className: 'num', render: (p) => (p.paymentCount ? formatMoney(p.paidTotal, p.currency) : '—') },
              { key: 'done', header: 'Completed', render: (p) => formatDateTime(p.completedAt) },
            ]} />
          )}
        </Async>
      </Card>

      <Card icon="payments" title="Payments" pad={false}>
        <Async state={payments} empty={<EmptyState icon="payments" title="No payments recorded" text="Record a payment you made outside this app." />}>
          {({ items }) => (items.length ? (
            <DataTable caption="Payments" rows={items} columns={[
              { key: 'd', header: 'Date', render: (p) => formatDate(p.paymentDate) },
              { key: 'a', header: 'Amount', className: 'num', render: (p) => formatMoney(p.amount, p.currency) },
              { key: 'm', header: 'Method', render: (p) => methodLabel(p.method) },
              { key: 'ref', header: 'Reference', render: (p) => p.transactionRef ?? '—' },
              { key: 'st', header: 'Status', render: (p) => <Badge tone={STATUS_TONE[p.status]} icon={toneIcon(STATUS_TONE[p.status])}>{p.status}</Badge> },
            ]} />
          ) : <EmptyState icon="payments" title="No payments recorded" text="Record a payment you made outside this app." />)}
        </Async>
      </Card>

      {dialog === 'complete' && <CompleteModal r={r} onClose={() => setDialog(null)} onDone={() => { setDialog(null); reloadAll(); }} />}
      {dialog === 'pay' && (
        <Modal title="Record payment" wide onClose={() => setDialog(null)} footer={<><Button variant="secondary" onClick={() => setDialog(null)}>Cancel</Button><Button type="submit" form="pay-form" icon="save">Record payment</Button></>}>
          <PaymentForm id="pay-form" workspace={workspace} initial={{ amount: r.expectedCost, currency: r.currency }} hideSubmit
            onSubmit={(v) => api.recordPayment(wid, r.id, v)} onDone={() => { toast.success('Payment recorded'); setDialog(null); reloadAll(); }} />
        </Modal>
      )}
      {(dialog === 'cancel' || dialog === 'archive') && (
        <ConfirmDialog danger loading={busy} title={dialog === 'cancel' ? 'Cancel this renewal?' : 'Archive this renewal?'}
          message={dialog === 'cancel' ? 'Reminders stop and no further period will be created. Payment and period history is kept.' : 'It will be hidden from the default list. Payment and period history is kept.'}
          confirmLabel={dialog === 'cancel' ? 'Cancel renewal' : 'Archive'} onConfirm={() => lifecycle(dialog)} onClose={() => setDialog(null)} />
      )}
      <p><Button variant="ghost" icon="back" onClick={() => navigate('/app/renewals')}>Back to renewals</Button></p>
    </>
  );
}

function CompleteModal({ r, onClose, onDone }) {
  const { workspace } = useAuth();
  const toast = useToast();
  const [withPayment, setWithPayment] = useState(true);
  const [nextCost, setNextCost] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const wid = workspace.id;
  const oneTime = r.frequency === 'one_time';

  const complete = async (payment) => {
    setError(''); setBusy(true);
    try {
      const body = {};
      if (payment) body.payment = payment;
      if (nextCost) body.nextCost = nextCost;
      const res = await api.complete(wid, r.id, body);
      toast.success(res.nextPeriodId ? `Renewed. Next expiry ${formatDate(res.renewal.expiryDate)}` : 'Marked complete');
      onDone();
    } catch (e) { setError(apiError(e).message); throw e; } finally { setBusy(false); }
  };

  return (
    <Modal title="Complete renewal" wide onClose={onClose} footer={(
      <>
        <Button variant="secondary" onClick={onClose}>Cancel</Button>
        <Button type="submit" icon="complete" form={withPayment ? 'complete-form' : undefined} loading={busy} onClick={withPayment ? undefined : () => complete(null).catch(() => {})}>Complete renewal</Button>
      </>
    )}>
      <div className="stack">
        <p style={{ margin: 0 }}>Closes the current period ending <strong>{formatDate(r.expiryDate)}</strong>{oneTime ? '. This is a one-time item, so no new period is created.' : ' and opens the next period. The old period stays in the history.'}</p>
        {error && !withPayment && <div className="form-error" role="alert">{error}</div>}
        <label className="checkbox"><input type="checkbox" checked={withPayment} onChange={(e) => setWithPayment(e.target.checked)} /> Also record the payment I made</label>
        {!oneTime && <Field label="Cost of the next period (optional)" inputMode="decimal" placeholder={r.expectedCost} value={nextCost} onChange={(e) => setNextCost(e.target.value)} hint="Leave blank to keep the current expected cost." />}
        {withPayment && <PaymentForm id="complete-form" workspace={workspace} initial={{ amount: r.expectedCost, currency: r.currency }} hideSubmit onSubmit={complete} />}
      </div>
    </Modal>
  );
}
