import { useEffect, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { portal as api } from '../../api/index.js';
import { apiError } from '../../api/client.js';
import { Badge, Button, Card, ConfirmDialog, PageHeader, Spinner } from '../../components/common/ui.jsx';
import { DataTable } from '../../components/common/DataTable.jsx';
import { useToast } from '../../components/common/Toast.jsx';
import { downloadBlob, formatDate, formatMoney } from '../../utils/format.js';
import { openCheckout } from '../billing/razorpay.js';

const KEY = 'portal-token';
const words = (s) => (s.charAt(0).toUpperCase() + s.slice(1)).replace(/_/g, ' ');

/** The secret arrives after the # (never sent to a server log). It is kept for this tab only and taken out of the address bar. */
function useToken() {
  const { hash } = useLocation();
  const [token] = useState(() => {
    const fresh = hash.slice(1);
    try {
      if (fresh) sessionStorage.setItem(KEY, fresh);
      return fresh || sessionStorage.getItem(KEY) || '';
    } catch { return fresh; }
  });
  useEffect(() => { if (hash) window.history.replaceState(null, '', window.location.pathname); }, [hash]);
  return token;
}

export function PortalPage() {
  const token = useToken();
  const toast = useToast();
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [answering, setAnswering] = useState(null);
  const [paying, setPaying] = useState('');

  useEffect(() => {
    api.overview(token).then(setData).catch((e) => setError(apiError(e).message));
  }, [token]);

  if (error) return <main className="portal"><Card title="We cannot open this page"><p role="alert">{error}</p></Card></main>;
  if (!data) return <main className="portal"><Spinner /></main>;

  const download = (kind, id, name) => async () => {
    try { downloadBlob(await api.file(token, kind, id), name); } catch { toast.error('The file could not be downloaded'); }
  };
  const answer = async () => {
    const { id, status } = answering;
    setAnswering(null);
    try { setData(await api.answer(token, id, status)); toast.success('Thank you. Your answer is saved.'); } catch (e) { toast.error(apiError(e).message); }
  };
  // the server checks Razorpay's proof; only then does the invoice change
  const pay = async (invoice) => {
    setPaying(invoice.id);
    try {
      const order = await api.pay(token, invoice.id);
      const proof = await openCheckout(order, { onFailure: (m) => toast.error(m) });
      setData(await api.verify(token, proof));
      toast.success('Payment received. Thank you.');
    } catch (e) {
      if (!e?.dismissed) toast.error(e?.response ? apiError(e).message : e?.message || 'The payment could not be completed');
    }
    setPaying('');
  };
  const pdf = (kind, id, number) => <Button size="sm" variant="secondary" icon="pdf" aria-label={`Download ${number}`} onClick={download(kind, id, `${number}.pdf`.replace(/\//g, '-'))}>PDF</Button>;
  const none = (text) => <p className="muted card-body" style={{ margin: 0 }}>{text}</p>;
  const table = (caption, rows, columns, text) => (rows.length ? <DataTable caption={caption} rows={rows} showId={false} columns={columns} /> : none(text));
  const waiting = data.quotations.filter((q) => q.status === 'open' && !q.lapsed);
  const contact = [data.company.email, data.company.phone].filter(Boolean).join(' · ');

  return (
    <main className="portal stack">
      <PageHeader icon="company" title={data.company.name} subtitle={`Account of ${data.clientName}${contact ? ` · Questions: ${contact}` : ''}`} />
      {data.quotations.length > 0 && (
        <Card pad={false} title={waiting.length ? 'Renewal quotations waiting for your answer' : 'Renewal quotations'}>
          {table('Renewal quotations', data.quotations, [
            { key: 'n', header: 'Quotation', render: (q) => <><strong>{q.number}</strong><div className="muted">{q.service}</div></> },
            { key: 't', header: 'New term', render: (q) => `${formatDate(q.startDate)} to ${formatDate(q.expiryDate)}` },
            { key: 'a', header: 'Total', render: (q) => formatMoney(q.termTotal, q.currency) },
            { key: 's', header: 'Answer', render: (q) => (q.status !== 'open' ? <Badge tone={q.status === 'approved' ? 'success' : 'neutral'}>{words(q.status)}</Badge> : q.lapsed ? <Badge tone="warn">Out of date</Badge> : <span className="muted">Valid until {formatDate(q.validUntil)}</span>) },
            { key: 'x', header: '', render: (q) => (
              <div className="row">
                {pdf('quotations', q.id, q.number)}
                {q.status === 'open' && !q.lapsed && <Button size="sm" onClick={() => setAnswering({ id: q.id, number: q.number, status: 'approved' })}>Approve</Button>}
                {q.status === 'open' && !q.lapsed && <Button size="sm" variant="secondary" onClick={() => setAnswering({ id: q.id, number: q.number, status: 'declined' })}>Decline</Button>}
              </div>
            ) },
          ])}
        </Card>
      )}
      <Card pad={false} title="Your subscriptions">
        {table('Your subscriptions', data.subscriptions, [
          { key: 's', header: 'Service', render: (s) => <><strong>{s.service}</strong><div className="muted">{s.number}</div></> },
          { key: 'f', header: 'Start', render: (s) => formatDate(s.startDate) },
          { key: 'e', header: 'Expiry', render: (s) => (s.expiryDate ? formatDate(s.expiryDate) : 'Open-ended') },
          { key: 'a', header: 'Amount per bill', render: (s) => formatMoney(s.amount, s.currency) },
          { key: 'st', header: 'Status', render: (s) => <Badge tone={s.status === 'active' ? 'success' : 'neutral'}>{words(s.status)}</Badge> },
        ], 'No subscriptions yet.')}
      </Card>
      <Card pad={false} title="Invoices">
        {table('Invoices', data.invoices, [
          { key: 'n', header: 'Invoice', render: (i) => <strong>{i.number}</strong> },
          { key: 'd', header: 'Date', render: (i) => formatDate(i.date) },
          { key: 'u', header: 'Due', render: (i) => formatDate(i.dueDate) },
          { key: 't', header: 'Total', render: (i) => formatMoney(i.total, i.currency) },
          { key: 'b', header: 'Still to pay', render: (i) => formatMoney(i.balance, i.currency) },
          { key: 'x', header: '', render: (i) => (
            <div className="row">
              {pdf('invoices', i.id, i.number)}
              {data.onlinePayment && Number(i.balance) > 0 && <Button size="sm" aria-label={`Pay ${i.number}`} disabled={!!paying} onClick={() => pay(i)}>{paying === i.id ? 'Opening…' : 'Pay now'}</Button>}
            </div>
          ) },
        ], 'No invoices yet.')}
      </Card>
      <Card pad={false} title="Receipts">
        {table('Receipts', data.receipts, [
          { key: 'n', header: 'Receipt', render: (r) => <strong>{r.number}</strong> },
          { key: 'd', header: 'Paid on', render: (r) => formatDate(r.date) },
          { key: 'a', header: 'Amount', render: (r) => formatMoney(r.amount, r.currency) },
          { key: 'x', header: '', render: (r) => pdf('receipts', r.id, r.number) },
        ], 'No receipts yet.')}
      </Card>
      <Card pad={false} title="Documents">
        {table('Documents', data.documents, [
          { key: 't', header: 'Document', render: (d) => <strong>{d.title}</strong> },
          { key: 'e', header: 'Expires', render: (d) => (d.expiryDate ? formatDate(d.expiryDate) : '—') },
          { key: 'x', header: '', render: (d) => <Button size="sm" variant="secondary" aria-label={`Download ${d.title}`} onClick={download('documents', d.id, d.title)}>Download</Button> },
        ], 'No documents have been shared with you.')}
      </Card>
      {answering && <ConfirmDialog title={`${answering.status === 'approved' ? 'Approve' : 'Decline'} ${answering.number}?`}
        message={`${data.company.name} will be told your answer. You cannot change it here afterwards.`}
        confirmLabel={answering.status === 'approved' ? 'Approve' : 'Decline'} onConfirm={answer} onClose={() => setAnswering(null)} />}
    </main>
  );
}
