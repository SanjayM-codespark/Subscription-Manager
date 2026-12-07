import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { clientPayments, invoices as api, subscriptionReminders } from '../../api/index.js';
import { apiError } from '../../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { useDebouncedValue, useListParams } from '../../hooks/useListParams.js';
import { Async, Badge, Button, Card, EmptyState, Field, Modal, PageHeader, Spinner } from '../../components/common/ui.jsx';
import { DataTable } from '../../components/common/DataTable.jsx';
import { Icon } from '../../components/common/Icon.jsx';
import { useToast } from '../../components/common/Toast.jsx';
import { INVOICE_METHODS, INVOICE_STATUS, INVOICE_TYPES, NOTE_TONE, downloadBlob, formatDate, formatDateTime, formatMoney, todayISO } from '../../utils/format.js';
import { BASE, ClientLink, useLookups } from '../clients/shared.jsx';
import { OnlinePaymentCard } from './OnlinePaymentCard.jsx';

const IBASE = `${BASE}/invoices`;
const AMOUNT = /^\d{1,12}(\.\d{1,2})?$/;
const RATE = /^\d{1,3}(\.\d{1,2})?$/;
const QTY = /^\d{1,8}(\.\d{1,2})?$/;
const cents = (v) => { const [a, b = ''] = String(v || 0).split('.'); return Number(a) * 100 + Number(`${b}00`.slice(0, 2)); };
const fromCents = (c) => (c / 100).toFixed(2);
const roundDiv = (n, d) => Math.round(n / d); // half away from zero for positive values, matching the server

export function InvoiceStatusBadge({ status }) {
  const s = INVOICE_STATUS[status];
  return s ? <Badge tone={s.tone} icon={s.icon}>{s.label}</Badge> : null;
}

export const invoiceTitle = (inv) => inv.invoiceNumber ?? `Draft #${inv.number}`;

async function downloadPdf(workspaceId, inv, toast) {
  try { downloadBlob(await api.pdfBlob(workspaceId, inv.id), `${invoiceTitle(inv).replace(/[^\w.-]+/g, '-')}.pdf`); } catch (e) { toast.error(apiError(e).message); }
}

// ------------------------------------------------------------------ list
export function InvoicesPage() {
  const { workspace, can } = useAuth();
  const toast = useToast();
  const list = useListParams({ filters: ['status', 'clientId', 'from', 'to'], defaults: { sort: 'number', order: 'desc' } });
  const f = list.values;
  const [text, setText] = useDebouncedValue(f.q, (q) => list.set({ q }));
  const lookups = useLookups();
  const state = useAsync(() => api.list(workspace.id, list.query), [workspace.id, list.key]);
  const [preview, setPreview] = useState(null);
  return (
    <>
      <PageHeader icon="invoice" title="Invoices" subtitle="Invoices for subscriptions and renewals, and one-off charges" actions={(
        <>
          <Link className="btn btn-secondary" to={`${IBASE}/settings`}><Icon name="settings" />Invoice settings</Link>
          {can('invoices.write') && <Link className="btn btn-primary" to={`${IBASE}/new`}><Icon name="add" />New one-off invoice</Link>}
        </>
      )} />
      <Card pad={false}>
        <div className="filters">
          <Field label={<><Icon name="search" /> Search</>} type="search" placeholder="Invoice number, client, service or domain" value={text} onChange={(e) => setText(e.target.value)} />
          <Field label="Status" as="select" value={f.status} onChange={(e) => list.set({ status: e.target.value })}>
            <option value="">Any</option>
            <option value="unpaid">Awaiting payment</option>
            {Object.entries(INVOICE_STATUS).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
          </Field>
          <Field label="Client" as="select" value={f.clientId} onChange={(e) => list.set({ clientId: e.target.value })}>
            <option value="">All clients</option>{lookups.clients.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </Field>
          <Field label="Invoice date from" type="date" value={f.from} onChange={(e) => list.set({ from: e.target.value })} />
          <Field label="Invoice date to" type="date" value={f.to} onChange={(e) => list.set({ to: e.target.value })} />
        </div>
        {state.data?.totals?.length > 0 && (
          <p className="muted" style={{ padding: '0 1rem' }}>
            In this view (issued invoices): {state.data.totals.map((t) => <span key={t.currency}>invoiced <strong>{formatMoney(t.invoiced, t.currency)}</strong>, received <strong>{formatMoney(t.paid, t.currency)}</strong>, due <strong>{formatMoney(t.balance, t.currency)}</strong>. </span>)}
          </p>
        )}
        <DataTable caption="Invoices" rows={state.data?.items} meta={state.data?.meta} loading={state.loading} error={state.error} onRetry={state.reload}
          filtered={!!(f.q || f.status || f.clientId || f.from || f.to)} onPage={list.setPage} onPageSize={list.setPageSize} sort={f.sort} order={f.order} onSort={list.setSort}
          empty={<EmptyState icon="invoice" title="No invoices yet" text="Invoices are generated automatically for upcoming renewals. Switch on automatic invoices in Invoice settings." />}
          columns={[
            { key: 'no', header: 'Invoice number', sortKey: 'invoiceNumber', render: (i) => <Link to={`${IBASE}/${i.id}`}><strong>{invoiceTitle(i)}</strong></Link> },
            { key: 'cl', header: 'Client', sortKey: 'client', render: (i) => <ClientLink id={i.clientId} name={i.clientName} /> },
            { key: 'ref', header: 'Renewal reference', render: (i) => i.renewalReference ?? <span className="muted">—</span> },
            { key: 'date', header: 'Invoice date', sortKey: 'date', render: (i) => formatDate(i.invoiceDate) },
            { key: 'due', header: 'Due date', sortKey: 'due', render: (i) => formatDate(i.dueDate) },
            { key: 'amt', header: 'Amount', sortKey: 'amount', render: (i) => formatMoney(i.grandTotal, i.currency) },
            { key: 'paid', header: 'Paid', sortKey: 'paid', render: (i) => formatMoney(i.amountPaid, i.currency) },
            { key: 'bal', header: 'Balance due', sortKey: 'balance', render: (i) => (i.status === 'cancelled' ? '—' : formatMoney(i.balanceDue, i.currency)) },
            { key: 'st', header: 'Status', sortKey: 'status', render: (i) => <InvoiceStatusBadge status={i.displayStatus} /> },
            { key: 'created', header: 'Created', sortKey: 'created', render: (i) => formatDate(i.createdAt) },
            { key: 'act', header: 'Actions', render: (i) => (
              <div className="row" style={{ gap: '.35rem', flexWrap: 'nowrap' }}>
                <Link className="btn btn-secondary btn-sm" to={`${IBASE}/${i.id}`} aria-label={`View ${invoiceTitle(i)}`} title="View"><Icon name="view" /></Link>
                <Button size="sm" variant="secondary" icon="pdf" aria-label={`Preview PDF of ${invoiceTitle(i)}`} title="Preview PDF" onClick={() => setPreview(i)} />
                <Button size="sm" variant="secondary" icon="download" aria-label={`Download PDF of ${invoiceTitle(i)}`} title="Download PDF" onClick={() => downloadPdf(workspace.id, i, toast)} />
                {i.status === 'draft' && can('invoices.write') && <Link className="btn btn-secondary btn-sm" to={`${IBASE}/${i.id}/edit`} aria-label={`Edit ${invoiceTitle(i)}`} title="Edit draft"><Icon name="edit" /></Link>}
              </div>
            ) },
          ]} />
      </Card>
      {preview && <PdfPreview inv={preview} onClose={() => setPreview(null)} />}
    </>
  );
}

function PdfPreview({ inv, onClose }) {
  const { workspace } = useAuth();
  const toast = useToast();
  return (
    <Modal wide title={`Preview: ${invoiceTitle(inv)}`} onClose={onClose} footer={(
      <>
        <a className="btn btn-secondary" href={api.pdfUrl(workspace.id, inv.id)} target="_blank" rel="noreferrer"><Icon name="view" />Open in new tab</a>
        <Button icon="download" onClick={() => downloadPdf(workspace.id, inv, toast)}>Download PDF</Button>
      </>
    )}>
      <iframe title={`PDF of ${invoiceTitle(inv)}`} src={api.pdfUrl(workspace.id, inv.id)} style={{ width: '100%', height: '70vh', border: '1px solid var(--border)', borderRadius: 8 }} />
    </Modal>
  );
}

// ------------------------------------------------------------------ create / edit draft
const blankLine = (taxRate = '0') => ({ key: Math.random().toString(36).slice(2), termId: null, description: '', category: '', reference: '', periodStart: '', periodEnd: '', renewalDate: '', quantity: '1', unitPrice: '', discount: '0', taxRate });

function lineMath(l, taxMode) {
  if (!QTY.test(l.quantity) || !AMOUNT.test(l.unitPrice || '') || !AMOUNT.test(l.discount || '0') || !RATE.test(l.taxRate || '0')) return null;
  const gross = Math.round((cents(l.unitPrice) * Number(l.quantity)));
  const taxable = gross - cents(l.discount || '0');
  if (taxable < 0) return null;
  const rate = taxMode === 'none' ? 0 : Number(l.taxRate || 0);
  const tax = roundDiv(taxable * rate, 100);
  return { gross, taxable, tax };
}

export function InvoiceFormPage() {
  const { invoiceId } = useParams();
  const { workspace } = useAuth();
  const settings = useAsync(() => api.settings(workspace.id), [workspace.id]);
  const existing = useAsync(() => (invoiceId ? api.get(workspace.id, invoiceId) : Promise.resolve(null)), [workspace.id, invoiceId]);
  if (settings.loading || existing.loading) return <Spinner />;
  if (settings.error || existing.error) return <EmptyState icon="error" title="Could not load this" text={settings.error || existing.error} />;
  if (existing.data && existing.data.status !== 'draft') {
    return <EmptyState icon="lock" title="This invoice is issued" text="Issued invoices cannot be edited. Cancel it and create a new one if it is wrong." action={<Link className="btn btn-primary" to={`${IBASE}/${invoiceId}`}>Back to the invoice</Link>} />;
  }
  return <InvoiceForm settings={settings.data} initial={existing.data} />;
}

function InvoiceForm({ settings, initial }) {
  const { workspace } = useAuth();
  const toast = useToast();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const lookups = useLookups();
  const editing = !!initial;
  const [clientId, setClientId] = useState(initial?.clientId ?? params.get('clientId') ?? '');
  const [head, setHead] = useState({
    invoiceType: initial?.invoiceType ?? 'tax_invoice', invoiceDate: initial?.invoiceDate ?? todayISO(workspace.timezone), dueDate: initial?.dueDate ?? '',
    supplyType: initial?.supplyType ?? '', notes: initial?.notes ?? '', paymentTerms: initial?.paymentTerms ?? settings.paymentTerms ?? '',
    termsConditions: initial?.termsConditions ?? settings.termsConditions ?? '',
  });
  const taxMode = initial?.taxMode ?? settings.taxMode;
  const [lines, setLines] = useState(() => (initial?.items ?? []).map((i) => ({
    key: i.id, termId: i.termId, billingScheduleId: i.billingScheduleId, description: i.description, category: i.category ?? '', reference: i.reference ?? '', periodStart: i.periodStart ?? '',
    periodEnd: i.periodEnd ?? '', renewalDate: i.renewalDate ?? '', quantity: String(Number(i.quantity)), unitPrice: i.unitPrice, discount: i.discount, taxRate: String(Number(i.taxRate)),
    termLabel: i.serviceCode ? `${i.serviceCode} · Term ${i.termNo}` : null,
  })));
  const [picked, setPicked] = useState(() => new Set(params.get('termId') ? [params.get('termId')] : []));
  const billable = useAsync(() => (clientId && !editing ? api.billableTerms(workspace.id, clientId) : Promise.resolve([])), [workspace.id, clientId, editing]);
  const [errors, setErrors] = useState({});
  const [serverError, setServerError] = useState('');
  const [busy, setBusy] = useState('');
  const setH = (p) => setHead((s) => ({ ...s, ...p }));
  const setLine = (key, p) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...p } : l)));
  const currency = initial?.currency ?? billable.data?.find((b) => picked.has(b.termId))?.currency ?? workspace.currency;

  const totals = useMemo(() => {
    let sub = 0; let disc = 0; let taxable = 0; let tax = 0; let bad = false;
    for (const l of lines) { const m = lineMath(l, taxMode); if (!m) { bad = true; continue; } sub += m.gross; disc += cents(l.discount || '0'); taxable += m.taxable; tax += m.tax; }
    return { sub, disc, taxable, tax, grand: taxable + tax, bad };
  }, [lines, taxMode]);

  const validate = () => {
    const err = {};
    if (!clientId) err.clientId = 'Choose the client';
    if (!editing && !picked.size && !lines.length) err.lines = 'Choose at least one renewal or add a line';
    if (editing && !lines.length) err.lines = 'An invoice needs at least one line';
    lines.forEach((l, i) => {
      if (!l.description.trim()) err[`l${i}.description`] = 'Describe the line';
      if (!QTY.test(l.quantity)) err[`l${i}.quantity`] = 'Quantity above 0';
      if (!AMOUNT.test(l.unitPrice || '')) err[`l${i}.unitPrice`] = 'Enter a price like 1200 or 1200.50';
      if (!AMOUNT.test(l.discount || '0')) err[`l${i}.discount`] = 'Amount like 100';
      if (!RATE.test(l.taxRate || '0') || Number(l.taxRate) > 100) err[`l${i}.taxRate`] = '0 to 100';
      const m = lineMath(l, taxMode);
      if (AMOUNT.test(l.unitPrice || '') && QTY.test(l.quantity) && !m) err[`l${i}.discount`] = 'More than the line amount';
    });
    if (head.dueDate && head.dueDate < head.invoiceDate) err.dueDate = 'On or after the invoice date';
    setErrors(err);
    return !Object.keys(err).length;
  };

  const payloadLines = () => lines.map((l) => ({
    termId: l.termId || undefined, billingScheduleId: l.billingScheduleId || undefined, description: l.description.trim(), category: l.category || null, reference: l.reference || null, periodStart: l.periodStart || null,
    periodEnd: l.periodEnd || null, renewalDate: l.renewalDate || null, quantity: l.quantity, unitPrice: l.unitPrice, discount: l.discount || '0', taxRate: taxMode === 'none' ? '0' : (l.taxRate || '0'),
  }));

  const save = async (issue) => {
    if (!validate()) return;
    setBusy(issue ? 'issue' : 'save'); setServerError('');
    const common = { invoiceType: head.invoiceType, invoiceDate: head.invoiceDate, dueDate: head.dueDate || undefined, notes: head.notes || null, paymentTerms: head.paymentTerms || null,
      termsConditions: head.termsConditions || null, ...(head.supplyType ? { supplyType: head.supplyType } : {}) };
    try {
      let inv;
      if (editing) {
        inv = await api.update(workspace.id, initial.id, { ...common, items: payloadLines() });
        if (issue) inv = await api.issue(workspace.id, initial.id);
      } else {
        inv = await api.create(workspace.id, { clientId, termIds: [...picked], items: payloadLines(), ...common, issue });
      }
      toast.success(issue ? `Invoice ${inv.invoiceNumber} issued` : 'Draft saved');
      navigate(`${IBASE}/${inv.id}`);
    } catch (x) {
      const e = apiError(x);
      setServerError(e.message);
      if (e.fields) setErrors((s) => ({ ...s, ...e.fields }));
    } finally { setBusy(''); }
  };

  const togglePick = (id) => setPicked((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });

  return (
    <>
      <PageHeader icon="invoice" title={editing ? `Edit ${invoiceTitle(initial)}` : 'New invoice'} subtitle={editing ? `${initial.clientName} · draft` : 'Add lines for a one-off charge, such as a repair or a registration fee'} />
      {serverError && <div className="form-error" role="alert" style={{ marginBottom: '1rem' }}>{serverError}</div>}
      <Card icon="clients" title="Client and dates">
        <div className="form-grid">
          {editing ? <Field label="Client" value={initial.clientName} disabled /> : (
            <Field label="Client" as="select" required value={clientId} error={errors.clientId} onChange={(e) => { setClientId(e.target.value); setPicked(new Set()); }}>
              <option value="">Choose a client…</option>{lookups.clients.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </Field>
          )}
          <Field label="Invoice type" as="select" value={head.invoiceType} onChange={(e) => setH({ invoiceType: e.target.value })}>
            {INVOICE_TYPES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </Field>
          <Field label="Invoice date" type="date" value={head.invoiceDate} onChange={(e) => setH({ invoiceDate: e.target.value })} />
          <Field label="Due date" type="date" value={head.dueDate} error={errors.dueDate} onChange={(e) => setH({ dueDate: e.target.value })}
            hint={head.dueDate ? undefined : `Left empty: the earliest renewal date, or ${settings.defaultDueDays} days after the invoice date`} />
          {taxMode === 'gst' && (
            <Field label="GST type" as="select" value={head.supplyType} onChange={(e) => setH({ supplyType: e.target.value })}
              hint="Worked out from your state and the client's state unless you choose">
              <option value="">Automatic</option><option value="intra">Within the state (CGST + SGST)</option><option value="inter">Between states (IGST)</option>
            </Field>
          )}
        </div>
      </Card>

      {!editing && clientId && (
        <Card icon="renew" title="Renewals to bill">
          {billable.loading ? <Spinner /> : !billable.data?.length ? <p className="muted" style={{ margin: 0 }}>This client has no open renewal that is not invoiced already. You can still add lines below.</p> : (
            <ul className="list">
              {billable.data.map((b) => (
                <li key={b.termId}>
                  <label className="checkbox"><input type="checkbox" checked={picked.has(b.termId)} onChange={() => togglePick(b.termId)} />
                    <span><strong>{b.serviceName}</strong>{b.domainName ? ` · ${b.domainName}` : ''} <span className="muted">({b.serviceCode} · renews {formatDate(b.renewalDate)})</span></span>
                  </label>
                  <span>{formatMoney(b.amount, b.currency)}</span>
                </li>
              ))}
            </ul>
          )}
          <p className="muted" style={{ marginBottom: 0 }}>Each chosen renewal becomes a line with its renewal period and your default tax rate ({taxMode === 'none' ? 'no tax' : `${settings.defaultTaxRate}%`}). You can adjust lines after saving the draft.</p>
        </Card>
      )}

      <Card icon="invoice" title={editing ? 'Lines' : 'Other lines (optional)'} actions={<Button size="sm" variant="secondary" icon="add" onClick={() => setLines((ls) => [...ls, blankLine(taxMode === 'none' ? '0' : String(Number(settings.defaultTaxRate)))])}>Add line</Button>}>
        {errors.lines && <p className="error-text" role="alert">{errors.lines}</p>}
        {!lines.length ? <p className="muted" style={{ margin: 0 }}>{editing ? 'No lines.' : 'Add a line for anything that is not a renewal (setup, support hours …).'}</p> : (
          <div className="stack">
            {lines.map((l, i) => {
              const m = lineMath(l, taxMode);
              return (
                <fieldset key={l.key} className="card" style={{ padding: '1rem', margin: 0 }}>
                  <legend className="muted" style={{ padding: '0 .4rem' }}>Line {i + 1}{l.termLabel ? ` · ${l.termLabel}` : l.termId ? ' · renewal' : ''}</legend>
                  <div className="form-grid">
                    <Field className="span-2" label="Service / description" required value={l.description} error={errors[`l${i}.description`]} onChange={(e) => setLine(l.key, { description: e.target.value })} />
                    <Field label="Category" value={l.category} onChange={(e) => setLine(l.key, { category: e.target.value })} />
                    <Field label="Domain or service reference" value={l.reference} onChange={(e) => setLine(l.key, { reference: e.target.value })} />
                    <Field label="Period from" type="date" value={l.periodStart} onChange={(e) => setLine(l.key, { periodStart: e.target.value })} />
                    <Field label="Period to" type="date" value={l.periodEnd} onChange={(e) => setLine(l.key, { periodEnd: e.target.value })} />
                    <Field label="Renewal date" type="date" value={l.renewalDate} onChange={(e) => setLine(l.key, { renewalDate: e.target.value })} />
                    <Field label="Quantity" inputMode="decimal" value={l.quantity} error={errors[`l${i}.quantity`]} onChange={(e) => setLine(l.key, { quantity: e.target.value })} />
                    <Field label={`Unit price (${currency})`} inputMode="decimal" required value={l.unitPrice} error={errors[`l${i}.unitPrice`]} onChange={(e) => setLine(l.key, { unitPrice: e.target.value })} />
                    <Field label={`Discount (${currency})`} inputMode="decimal" value={l.discount} error={errors[`l${i}.discount`]} onChange={(e) => setLine(l.key, { discount: e.target.value })} />
                    {taxMode !== 'none' && <Field label="Tax rate (%)" inputMode="decimal" value={l.taxRate} error={errors[`l${i}.taxRate`]} onChange={(e) => setLine(l.key, { taxRate: e.target.value })} />}
                  </div>
                  <div className="row row-between" style={{ marginTop: '.75rem' }}>
                    <span className="muted">{m ? <>Taxable {formatMoney(fromCents(m.taxable), currency)} · tax {formatMoney(fromCents(m.tax), currency)} · <strong>total {formatMoney(fromCents(m.taxable + m.tax), currency)}</strong></> : 'Complete the amounts to see the total'}</span>
                    <Button size="sm" variant="secondary" icon="delete" onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))}>Remove</Button>
                  </div>
                </fieldset>
              );
            })}
            <dl className="kv" style={{ maxWidth: 420, marginLeft: 'auto' }}>
              <dt>Subtotal</dt><dd>{formatMoney(fromCents(totals.sub), currency)}</dd>
              {totals.disc > 0 && <><dt>Discount</dt><dd>-{formatMoney(fromCents(totals.disc), currency)}</dd></>}
              <dt>Taxable amount</dt><dd>{formatMoney(fromCents(totals.taxable), currency)}</dd>
              {taxMode !== 'none' && <><dt>{taxMode === 'gst' ? 'GST' : settings.taxLabel}</dt><dd>{formatMoney(fromCents(totals.tax), currency)}</dd></>}
              <dt><strong>Total{!editing && picked.size ? ' (these lines)' : ''}</strong></dt><dd><strong>{formatMoney(fromCents(totals.grand), currency)}</strong></dd>
            </dl>
            <p className="muted" style={{ margin: 0 }}>Totals are recalculated by the server when you save{taxMode === 'gst' ? ', including the CGST / SGST or IGST split' : ''}.</p>
          </div>
        )}
      </Card>

      <Card icon="legal" title="Wording on the invoice">
        <div className="form-grid">
          <Field className="span-2" label="Payment terms" as="textarea" rows={2} value={head.paymentTerms} onChange={(e) => setH({ paymentTerms: e.target.value })} />
          <Field className="span-2" label="Notes" as="textarea" rows={2} value={head.notes} onChange={(e) => setH({ notes: e.target.value })} />
          <Field className="span-2" label="Terms and conditions" as="textarea" rows={4} value={head.termsConditions} onChange={(e) => setH({ termsConditions: e.target.value })} />
        </div>
      </Card>
      <div className="row">
        <Button icon="save" variant="secondary" loading={busy === 'save'} disabled={!!busy} onClick={() => save(false)}>Save draft</Button>
        <Button icon="send" loading={busy === 'issue'} disabled={!!busy} onClick={() => save(true)}>Save and issue</Button>
        <Link className="btn btn-secondary" to={editing ? `${IBASE}/${initial.id}` : IBASE}>Cancel</Link>
      </div>
      <p className="muted">Issuing gives the invoice its number and freezes it: an issued invoice cannot be changed, only paid or cancelled.</p>
    </>
  );
}

// ------------------------------------------------------------------ detail
export function InvoiceDetailPage() {
  const { invoiceId } = useParams();
  const { workspace } = useAuth();
  const state = useAsync(() => api.get(workspace.id, invoiceId), [workspace.id, invoiceId]);
  return <Async state={state}>{(inv) => <InvoiceDetail inv={inv} reload={state.reload} />}</Async>;
}

function InvoiceDetail({ inv, reload }) {
  const { workspace, can } = useAuth();
  const toast = useToast();
  const [modal, setModal] = useState(null);
  const [busy, setBusy] = useState(false);
  const write = can('invoices.write');
  const manage = can('invoices.manage');
  const final = ['issued', 'partially_paid', 'paid'].includes(inv.status);
  const open = ['issued', 'partially_paid'].includes(inv.status);
  const cancellable = inv.status === 'draft' ? write : open && manage && Number(inv.amountPaid) === 0;
  const cur = inv.currency;
  const issue = async () => {
    setBusy(true);
    try { const r = await api.issue(workspace.id, inv.id); toast.success(`Invoice ${r.invoiceNumber} issued`); reload(); } catch (e) { toast.error(apiError(e).message); } finally { setBusy(false); }
  };
  const receipt = async (p) => { try { downloadBlob(await clientPayments.receiptBlob(workspace.id, p.clientPaymentId), `${p.receiptNumber}.pdf`); } catch (e) { toast.error(apiError(e).message); } };
  const useCredit = async () => {
    setBusy(true);
    try { await clientPayments.applyCredit(workspace.id, inv.id); toast.success('Client credit applied'); reload(); } catch (e) { toast.error(apiError(e).message); } finally { setBusy(false); }
  };
  const remind = async () => {
    setBusy(true);
    try {
      const r = await subscriptionReminders.sendNow(workspace.id, { template: inv.displayStatus === 'overdue' ? 'overdue' : 'payment_due', invoiceId: inv.id });
      toast.success(`Reminder queued for ${r.recipients.join(', ')}`);
      reload();
    } catch (e) { toast.error(apiError(e).message); } finally { setBusy(false); }
  };
  const proof = async (p) => { try { downloadBlob(await api.proofBlob(workspace.id, inv.id, p.id), `payment-${p.number}`); } catch (e) { toast.error(apiError(e).message); } };
  const cust = inv.customer ?? {};
  return (
    <>
      <PageHeader icon="invoice" title={invoiceTitle(inv)} subtitle={`${inv.clientName} · ${INVOICE_TYPES.find(([k]) => k === inv.invoiceType)?.[1] ?? ''}`} actions={(
        <>
          <InvoiceStatusBadge status={inv.displayStatus} />
          <Button variant="secondary" icon="pdf" onClick={() => setModal('preview')}>Preview PDF</Button>
          <Button variant="secondary" icon="download" onClick={() => downloadPdf(workspace.id, inv, toast)}>Download PDF</Button>
          {inv.status === 'draft' && write && <Link className="btn btn-secondary" to={`${IBASE}/${inv.id}/edit`}><Icon name="edit" />Edit draft</Link>}
          {inv.status === 'draft' && write && <Button icon="send" loading={busy} onClick={issue}>Issue invoice</Button>}
          {final && write && <Button variant="secondary" icon="email" onClick={() => setModal('send')}>{inv.emails.length ? 'Resend email' : 'Send invoice email'}</Button>}
          {open && write && Number(inv.clientCredit) > 0 && <Button variant="secondary" icon="payments" loading={busy} onClick={useCredit}>Use credit ({formatMoney(inv.clientCredit, cur)})</Button>}
          {open && write && !inv.renewalReference && <Button variant="secondary" icon="reminders" loading={busy} onClick={remind}>Send reminder</Button>}
          {open && write && <Button icon="payments" onClick={() => setModal('pay')}>Record payment</Button>}
          {cancellable && <Button variant="danger" icon="cancel" onClick={() => setModal('cancel')}>{inv.status === 'draft' ? 'Discard draft' : 'Cancel invoice'}</Button>}
        </>
      )} />
      {inv.status === 'draft' && <div className="banner banner-info"><span><Icon name="info" />This is a draft: review it, then issue it to give it a number. Drafts are never emailed or attached to reminders.</span></div>}
      {inv.status === 'cancelled' && <div className="banner banner-danger"><span><Icon name="warning" />Cancelled {formatDateTime(inv.cancelledAt)}: {inv.cancelReason}</span></div>}
      {inv.queuedEmails > 0 && <div className="banner banner-info"><span><Icon name="email" />{inv.queuedEmails} email{inv.queuedEmails === 1 ? '' : 's'} queued; they go out within a minute.</span></div>}
      <div className="grid grid-2">
        <Card icon="clients" title="Bill to">
          <dl className="kv">
            <dt>Client</dt><dd><ClientLink id={inv.clientId} name={cust.companyName ?? inv.clientName} /> <span className="muted">{cust.code}</span></dd>
            {cust.contactPerson && <><dt>Contact</dt><dd>{cust.contactPerson}</dd></>}
            {(cust.address || cust.city) && <><dt>Billing address</dt><dd>{[cust.address, cust.city, cust.state, cust.country].filter(Boolean).join(', ')}</dd></>}
            <dt>Email</dt><dd>{cust.email ?? '—'}</dd>
            <dt>Phone</dt><dd>{cust.phone ?? '—'}</dd>
            {cust.gstin && <><dt>GSTIN</dt><dd>{cust.gstin}</dd></>}
          </dl>
        </Card>
        <Card icon="invoice" title="Invoice">
          <dl className="kv">
            <dt>Invoice ID</dt><dd>{inv.number}</dd>
            <dt>Invoice number</dt><dd>{inv.invoiceNumber ?? <span className="muted">Assigned when issued</span>}</dd>
            <dt>Invoice date</dt><dd>{formatDate(inv.invoiceDate)}</dd>
            <dt>Due date</dt><dd>{formatDate(inv.dueDate)}</dd>
            <dt>Renewal reference</dt><dd>{inv.renewalReference ?? '—'}</dd>
            <dt>Currency</dt><dd>{cur}</dd>
            {inv.taxMode === 'gst' && <><dt>GST</dt><dd>{inv.supplyType === 'inter' ? 'Between states (IGST)' : 'Within the state (CGST + SGST)'}{inv.placeOfSupply ? ` · place of supply ${inv.placeOfSupply}` : ''}</dd></>}
            <dt>Created</dt><dd>{formatDateTime(inv.createdAt)}{inv.origin === 'auto' ? ' · automatically' : ''}</dd>
          </dl>
        </Card>
      </div>
      <Card icon="services" title="Items" pad={false}>
        <DataTable caption="Invoice items" rows={inv.items} showId={false} columns={[
          { key: 'd', header: 'Service', render: (i) => <><strong>{i.description}</strong><div className="muted">{[i.category, i.reference].filter(Boolean).join(' · ')}</div>{i.serviceId && <div className="muted"><Link to={`${BASE}/services/${i.serviceId}`}>{i.serviceCode}</Link>{i.termNo ? ` · term ${i.termNo}` : ''}</div>}</> },
          { key: 'p', header: 'Renewal period', render: (i) => (i.periodStart ? `${formatDate(i.periodStart)} – ${formatDate(i.periodEnd)}` : '—') },
          { key: 'r', header: 'Renewal date', render: (i) => formatDate(i.renewalDate) },
          { key: 'q', header: 'Qty', render: (i) => Number(i.quantity) },
          { key: 'u', header: 'Unit price', render: (i) => formatMoney(i.unitPrice, cur) },
          { key: 'disc', header: 'Discount', render: (i) => formatMoney(i.discount, cur) },
          { key: 'tr', header: 'Tax rate', render: (i) => `${Number(i.taxRate)}%` },
          { key: 'ta', header: 'Tax', render: (i) => formatMoney(i.taxAmount, cur) },
          { key: 't', header: 'Total', render: (i) => <strong>{formatMoney(i.total, cur)}</strong> },
        ]} />
        <div className="card-body">
          <dl className="kv" style={{ maxWidth: 420, marginLeft: 'auto' }}>
            <dt>Subtotal</dt><dd>{formatMoney(inv.subtotal, cur)}</dd>
            {Number(inv.discountTotal) > 0 && <><dt>Discount</dt><dd>-{formatMoney(inv.discountTotal, cur)}</dd></>}
            <dt>Taxable amount</dt><dd>{formatMoney(inv.taxableAmount, cur)}</dd>
            {inv.taxMode === 'gst' && inv.supplyType !== 'inter' && <><dt>CGST</dt><dd>{formatMoney(inv.cgstAmount, cur)}</dd><dt>SGST</dt><dd>{formatMoney(inv.sgstAmount, cur)}</dd></>}
            {inv.taxMode === 'gst' && inv.supplyType === 'inter' && <><dt>IGST</dt><dd>{formatMoney(inv.igstAmount, cur)}</dd></>}
            {inv.taxMode === 'simple' && <><dt>{inv.taxLabel}</dt><dd>{formatMoney(inv.taxTotal, cur)}</dd></>}
            <dt><strong>Grand total</strong></dt><dd><strong>{formatMoney(inv.grandTotal, cur)}</strong></dd>
            <dt>Amount paid</dt><dd>{formatMoney(inv.amountPaid, cur)}</dd>
            <dt><strong>Balance due</strong></dt><dd><strong>{formatMoney(inv.balanceDue, cur)}</strong></dd>
          </dl>
          <p className="muted" style={{ textAlign: 'right' }}>{inv.amountInWords}</p>
        </div>
      </Card>
      <Card icon="payments" title="Payment history" pad={false}>
        <DataTable caption="Payments" rows={inv.payments} empty={<EmptyState icon="payments" title="No payments recorded" text={open ? 'Record a payment when the client pays outside this system.' : undefined} />} columns={[
          { key: 'd', header: 'Payment date', render: (p) => formatDate(p.paymentDate) },
          { key: 'a', header: 'Amount', render: (p) => formatMoney(p.amount, p.currency) },
          { key: 'm', header: 'Method', render: (p) => INVOICE_METHODS.find(([k]) => k === p.method)?.[1] ?? p.method },
          { key: 'r', header: 'Reference', render: (p) => p.transactionRef ?? '—' },
          { key: 'n', header: 'Notes', render: (p) => p.notes ?? '—' },
          { key: 'by', header: 'Recorded by', render: (p) => <>{p.recordedByName ?? '—'}<div className="muted">{formatDateTime(p.createdAt)}</div></> },
          { key: 'rc', header: 'Receipt', render: (p) => (p.clientPaymentId ? <Button size="sm" variant="secondary" icon="pdf" onClick={() => receipt(p)}>{p.receiptNumber}</Button> : '—') },
          { key: 'f', header: 'Proof', render: (p) => (p.hasAttachment ? <Button size="sm" variant="secondary" icon="attach" onClick={() => proof(p)}>Download</Button> : '—') },
        ]} />
      </Card>
      <div className="grid grid-2">
        <Card icon="email" title="Emails" pad={false}>
          <DataTable caption="Invoice emails" rows={inv.emails} showId={false} empty={<EmptyState icon="email" title="Not emailed yet" text={final ? 'Send it from the button above. Renewal reminders also attach it.' : undefined} />} columns={[
            { key: 'w', header: 'When', render: (e) => formatDateTime(e.createdAt) },
            { key: 'to', header: 'To', render: (e) => <>{e.recipient}<div className="muted">{e.kind === 'reminder' ? 'Renewal reminder' : 'Invoice email'}</div></> },
            { key: 's', header: 'Status', render: (e) => <><Badge tone={NOTE_TONE[e.status]}>{e.status}</Badge>{e.error && <div className="muted">{e.error}</div>}</> },
          ]} />
        </Card>
        <Card icon="history" title="Audit history">
          {!inv.history.length ? <p className="muted">No history.</p> : (
            <ul className="list">{inv.history.map((h, i) => <li key={i}><span>{HISTORY_LABEL[h.action] ?? h.action}{h.metadata?.reason ? `: ${h.metadata.reason}` : ''}{h.metadata?.amount ? ` (${formatMoney(h.metadata.amount, cur)})` : ''}<div className="muted">{h.actorName ?? 'System'}</div></span><span className="muted">{formatDateTime(h.createdAt)}</span></li>)}</ul>
          )}
        </Card>
      </div>
      {(inv.paymentTerms || inv.notes || inv.termsConditions) && (
        <Card icon="legal" title="Wording on the invoice">
          <dl className="kv">
            {inv.paymentTerms && <><dt>Payment terms</dt><dd style={{ whiteSpace: 'pre-line' }}>{inv.paymentTerms}</dd></>}
            {inv.notes && <><dt>Notes</dt><dd style={{ whiteSpace: 'pre-line' }}>{inv.notes}</dd></>}
            {inv.termsConditions && <><dt>Terms</dt><dd style={{ whiteSpace: 'pre-line' }}>{inv.termsConditions}</dd></>}
          </dl>
        </Card>
      )}
      {modal === 'preview' && <PdfPreview inv={inv} onClose={() => setModal(null)} />}
      {modal === 'pay' && <PaymentModal inv={inv} onClose={() => setModal(null)} onDone={() => { setModal(null); reload(); }} />}
      {modal === 'send' && <SendModal inv={inv} onClose={() => setModal(null)} onDone={() => { setModal(null); reload(); }} />}
      {modal === 'cancel' && <CancelModal inv={inv} onClose={() => setModal(null)} onDone={() => { setModal(null); reload(); }} />}
    </>
  );
}

const HISTORY_LABEL = {
  'invoice.created': 'Draft created', 'invoice.draft_updated': 'Draft edited', 'invoice.issued': 'Issued', 'invoice.cancelled': 'Cancelled',
  'invoice.payment_recorded': 'Payment recorded', 'invoice.payment_attachment_added': 'Payment proof attached', 'invoice.email_queued': 'Email queued',
};

function PaymentModal({ inv, onClose, onDone }) {
  const { workspace } = useAuth();
  const toast = useToast();
  const [v, setV] = useState({ paymentDate: todayISO(workspace.timezone), amount: inv.balanceDue, method: 'bank_transfer', transactionRef: '', notes: '', sendReceipt: true });
  const [file, setFile] = useState(null);
  const [errors, setErrors] = useState({});
  const [serverError, setServerError] = useState('');
  const [busy, setBusy] = useState(false);
  const set = (p) => setV((s) => ({ ...s, ...p }));
  const submit = async (e) => {
    e.preventDefault();
    const err = {};
    if (!AMOUNT.test(v.amount) || cents(v.amount) === 0) err.amount = 'Enter the amount received';
    else if (cents(v.amount) > cents(inv.balanceDue)) err.amount = `At most ${formatMoney(inv.balanceDue, inv.currency)}`;
    if (!v.paymentDate) err.paymentDate = 'Choose the payment date';
    if (file && !['application/pdf', 'image/png', 'image/jpeg'].includes(file.type)) err.file = 'A PDF, PNG or JPEG file';
    setErrors(err);
    if (Object.keys(err).length) return;
    setBusy(true); setServerError('');
    try {
      const r = await api.pay(workspace.id, inv.id, { paymentDate: v.paymentDate, amount: v.amount, method: v.method, transactionRef: v.transactionRef || null, notes: v.notes || null, sendReceipt: v.sendReceipt });
      if (file) {
        try { await api.uploadProof(workspace.id, inv.id, r.payment.id, file); } catch (x) { toast.error(`Payment recorded, but the proof was not saved: ${apiError(x).message}`); }
      }
      toast.success(r.invoice.status === 'paid' ? 'Payment recorded. The invoice is paid in full.' : 'Part payment recorded');
      onDone();
    } catch (x) { const er = apiError(x); setServerError(er.message); setErrors(er.fields || {}); } finally { setBusy(false); }
  };
  return (
    <Modal wide title={`Record payment: ${invoiceTitle(inv)}`} onClose={onClose} footer={(
      <><Button variant="secondary" onClick={onClose}>Cancel</Button><Button type="submit" form="inv-pay" icon="save" loading={busy}>Record payment</Button></>
    )}>
      <form id="inv-pay" className="stack" onSubmit={submit} noValidate>
        {serverError && <div className="form-error" role="alert">{serverError}</div>}
        <p className="muted" style={{ margin: 0 }}>Total {formatMoney(inv.grandTotal, inv.currency)} · paid {formatMoney(inv.amountPaid, inv.currency)} · balance <strong>{formatMoney(inv.balanceDue, inv.currency)}</strong>. A smaller amount is recorded as a part payment.</p>
        <div className="form-grid">
          <Field label="Payment date" type="date" required value={v.paymentDate} error={errors.paymentDate} onChange={(e) => set({ paymentDate: e.target.value })} />
          <Field label={`Amount received (${inv.currency})`} inputMode="decimal" required value={v.amount} error={errors.amount} onChange={(e) => set({ amount: e.target.value })} />
          <Field label="Payment method" as="select" value={v.method} onChange={(e) => set({ method: e.target.value })}>{INVOICE_METHODS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</Field>
          <Field label="Transaction reference" value={v.transactionRef} onChange={(e) => set({ transactionRef: e.target.value })} />
          <Field className="span-2" label="Notes" as="textarea" value={v.notes} onChange={(e) => set({ notes: e.target.value })} />
          <Field className="span-2" label="Supporting attachment (optional)" type="file" accept="application/pdf,image/png,image/jpeg" error={errors.file} onChange={(e) => setFile(e.target.files?.[0] ?? null)} hint="Bank advice, receipt or screenshot: PDF, PNG or JPEG" />
        </div>
        <label className="checkbox"><input type="checkbox" checked={v.sendReceipt} onChange={(e) => set({ sendReceipt: e.target.checked })} />Email the receipt to the client</label>
        <p className="muted" style={{ margin: 0 }}>Only record payments already made elsewhere. Never enter card numbers or bank passwords.</p>
      </form>
    </Modal>
  );
}

function SendModal({ inv, onClose, onDone }) {
  const { workspace } = useAuth();
  const toast = useToast();
  const [mode, setMode] = useState('client');
  const [list, setList] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const go = async () => {
    const emails = list.split(/[,;\s]+/).filter(Boolean);
    if (mode === 'custom' && (!emails.length || emails.some((m) => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(m)))) { setError('Enter valid email addresses, separated by commas'); return; }
    setBusy(true); setError('');
    try {
      const r = await api.send(workspace.id, inv.id, mode === 'custom' ? emails : null);
      toast.success(`Queued to ${r.recipients.join(', ')}`);
      onDone();
    } catch (x) { setError(apiError(x).message); } finally { setBusy(false); }
  };
  return (
    <Modal title={`Email ${invoiceTitle(inv)}`} onClose={onClose} footer={(<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button icon="send" loading={busy} onClick={go}>Send</Button></>)}>
      <div className="stack">
        {error && <div className="form-error" role="alert">{error}</div>}
        <p style={{ margin: 0 }}>The invoice PDF is attached. The wording is the "Invoice email" set in System configuration.</p>
        <label className="checkbox"><input type="radio" name="to" checked={mode === 'client'} onChange={() => setMode('client')} />The client's usual recipients (primary email, contacts who receive renewal emails, and the service's extra addresses)</label>
        <label className="checkbox"><input type="radio" name="to" checked={mode === 'custom'} onChange={() => setMode('custom')} />These addresses</label>
        {mode === 'custom' && <Field label="Email addresses" placeholder="accounts@client.com, owner@client.com" value={list} onChange={(e) => setList(e.target.value)} />}
      </div>
    </Modal>
  );
}

function CancelModal({ inv, onClose, onDone }) {
  const { workspace } = useAuth();
  const toast = useToast();
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const go = async () => {
    if (reason.trim().length < 3) { setError('Give a short reason (kept in the audit history)'); return; }
    setBusy(true); setError('');
    try { await api.cancel(workspace.id, inv.id, reason.trim()); toast.success(inv.status === 'draft' ? 'Draft discarded' : 'Invoice cancelled'); onDone(); } catch (x) { setError(apiError(x).message); } finally { setBusy(false); }
  };
  return (
    <Modal title={inv.status === 'draft' ? 'Discard this draft?' : `Cancel ${invoiceTitle(inv)}?`} onClose={onClose} footer={(<><Button variant="secondary" onClick={onClose}>Keep it</Button><Button variant="danger" icon="warning" loading={busy} onClick={go}>{inv.status === 'draft' ? 'Discard draft' : 'Cancel invoice'}</Button></>)}>
      <div className="stack">
        {error && <div className="form-error" role="alert">{error}</div>}
        <p style={{ margin: 0 }}>{inv.status === 'draft' ? 'The draft is kept as cancelled and its renewals can be invoiced again.' : 'The invoice stays on record with its number, marked cancelled. Its renewals can be invoiced again. Emails not yet sent are withdrawn.'}</p>
        <Field label="Reason" as="textarea" required value={reason} onChange={(e) => setReason(e.target.value)} />
      </div>
    </Modal>
  );
}

// ------------------------------------------------------------------ settings
export function InvoiceSettingsPage() {
  const { workspace, can } = useAuth();
  const state = useAsync(() => api.settings(workspace.id), [workspace.id]);
  return (
    <>
      <PageHeader icon="settings" title="Invoice settings" subtitle="Your details on the invoice, numbering, tax, and automatic invoices for renewals" actions={<Link className="btn btn-secondary" to={IBASE}><Icon name="back" />Invoices</Link>} />
      <Async state={state}>{(s) => <SettingsForm initial={s} manage={can('invoices.manage')} onSaved={state.reload} />}</Async>
      {can('invoices.manage') && <OnlinePaymentCard />}
    </>
  );
}

const SETTING_TEXT = [
  ['companyName', 'Company name', 'Shown on the invoice. Empty = the workspace name'], ['address', 'Address'], ['city', 'City'], ['state', 'State', 'Decides CGST + SGST or IGST'],
  ['stateCode', 'State code', 'e.g. 33'], ['postalCode', 'Postal code'], ['country', 'Country'], ['phone', 'Phone'], ['email', 'Email'], ['website', 'Website'],
  ['gstin', 'GSTIN', '15 characters'], ['pan', 'PAN', 'e.g. ABCDE1234F'], ['signatoryName', 'Authorised signatory'], ['signatoryTitle', 'Signatory title'],
];

function SettingsForm({ initial, manage, onSaved }) {
  const { workspace } = useAuth();
  const toast = useToast();
  const [v, setV] = useState(() => Object.fromEntries(Object.entries(initial).map(([k, x]) => [k, x ?? ''])));
  const [errors, setErrors] = useState({});
  const [serverError, setServerError] = useState('');
  const [busy, setBusy] = useState(false);
  const [imgV, setImgV] = useState(String(Date.now()));
  useEffect(() => { setV(Object.fromEntries(Object.entries(initial).map(([k, x]) => [k, x ?? '']))); }, [initial]);
  const set = (p) => setV((s) => ({ ...s, ...p }));
  const submit = async (e) => {
    e.preventDefault();
    setBusy(true); setServerError(''); setErrors({});
    const body = {};
    for (const [k] of SETTING_TEXT) body[k] = v[k] || null;
    Object.assign(body, {
      numberPrefix: v.numberPrefix, numberPadding: Number(v.numberPadding), numberReset: v.numberReset, defaultDueDays: Number(v.defaultDueDays), taxMode: v.taxMode,
      taxLabel: v.taxLabel || 'Tax', defaultTaxRate: String(v.defaultTaxRate), paymentTerms: v.paymentTerms || null, bankDetails: v.bankDetails || null,
      termsConditions: v.termsConditions || null, footerNote: v.footerNote || null, autoInvoice: v.autoInvoice, autoInvoiceDays: Number(v.autoInvoiceDays), attachToReminders: !!v.attachToReminders,
    });
    try { await api.saveSettings(workspace.id, body); toast.success('Invoice settings saved'); onSaved(); } catch (x) { const er = apiError(x); setServerError(er.message); setErrors(er.fields || {}); } finally { setBusy(false); }
  };
  const upload = async (kind, file) => {
    if (!file) return;
    try { await api.uploadImage(workspace.id, kind, file); setImgV(String(Date.now())); toast.success(kind === 'logo' ? 'Logo saved' : 'Signature saved'); onSaved(); } catch (x) { toast.error(apiError(x).message); }
  };
  const remove = async (kind) => { try { await api.removeImage(workspace.id, kind); toast.success('Removed'); onSaved(); } catch (x) { toast.error(apiError(x).message); } };
  const year = todayISO(workspace.timezone).slice(0, 4);
  const sample = `${v.numberPrefix || 'INV'}${v.numberReset === 'yearly' ? `-${year}` : ''}-${'1'.padStart(Number(v.numberPadding) || 4, '0')}`;
  const image = (kind, label, has) => (
    <div className="stack">
      <strong>{label}</strong>
      {has ? <img src={api.imageUrl(workspace.id, kind, imgV)} alt={label} style={{ maxHeight: 64, maxWidth: 220, objectFit: 'contain', border: '1px solid var(--border)', borderRadius: 6, padding: 4, background: '#fff' }} /> : <span className="muted">None uploaded</span>}
      {manage && (
        <div className="row">
          <label className="btn btn-secondary btn-sm"><Icon name="upload" />{has ? 'Replace' : 'Upload'}<input type="file" accept="image/png,image/jpeg" hidden onChange={(e) => upload(kind, e.target.files?.[0])} /></label>
          {has && <Button size="sm" variant="secondary" icon="delete" onClick={() => remove(kind)}>Remove</Button>}
        </div>
      )}
      <small className="muted">PNG or JPEG, up to 512 KB</small>
    </div>
  );
  return (
    <form onSubmit={submit} noValidate>
      {serverError && <div className="form-error" role="alert" style={{ marginBottom: '1rem' }}>{serverError}</div>}
      {!manage && <div className="banner banner-info"><span><Icon name="info" />Only owners and admins can change invoice settings.</span></div>}
      <Card icon="company" title="Your company on the invoice">
        <div className="form-grid">
          {SETTING_TEXT.map(([k, label, hint]) => <Field key={k} label={label} hint={hint} disabled={!manage} value={v[k]} error={errors[k]} onChange={(e) => set({ [k]: e.target.value })} />)}
        </div>
        <div className="grid grid-2" style={{ marginTop: '1rem' }}>
          {image('logo', 'Logo', initial.hasLogo)}
          {image('signature', 'Signature image (optional)', initial.hasSignature)}
        </div>
      </Card>
      <div className="grid grid-2">
        <Card icon="invoice" title="Numbering and dates">
          <div className="form-grid">
            <Field label="Number prefix" disabled={!manage} value={v.numberPrefix} error={errors.numberPrefix} onChange={(e) => set({ numberPrefix: e.target.value })} />
            <Field label="Digits" as="select" disabled={!manage} value={v.numberPadding} onChange={(e) => set({ numberPadding: e.target.value })}>{[3, 4, 5, 6].map((n) => <option key={n} value={n}>{n}</option>)}</Field>
            <Field label="Numbering restarts" as="select" disabled={!manage} value={v.numberReset} onChange={(e) => set({ numberReset: e.target.value })}>
              <option value="yearly">Every calendar year</option><option value="never">Never</option>
            </Field>
            <Field label="Payment due after (days)" inputMode="numeric" disabled={!manage} value={v.defaultDueDays} error={errors.defaultDueDays} onChange={(e) => set({ defaultDueDays: e.target.value })} />
          </div>
          <p className="muted" style={{ marginBottom: 0 }}>Next numbers look like <strong>{sample}</strong>. Numbers are given when an invoice is issued, one after another with no gaps.</p>
        </Card>
        <Card icon="price" title="Tax">
          <div className="form-grid">
            <Field label="Tax rules" as="select" disabled={!manage} value={v.taxMode} onChange={(e) => set({ taxMode: e.target.value })}>
              <option value="gst">Indian GST (CGST + SGST, or IGST)</option><option value="simple">One tax (VAT, sales tax …)</option><option value="none">No tax</option>
            </Field>
            {v.taxMode === 'simple' && <Field label="Tax name" disabled={!manage} value={v.taxLabel} error={errors.taxLabel} onChange={(e) => set({ taxLabel: e.target.value })} />}
            {v.taxMode !== 'none' && <Field label="Default tax rate (%)" inputMode="decimal" disabled={!manage} value={v.defaultTaxRate} error={errors.defaultTaxRate} onChange={(e) => set({ defaultTaxRate: e.target.value })} hint="Used for new lines; each line can have its own rate" />}
          </div>
        </Card>
      </div>
      <Card icon="renew" title="Renewals and reminders">
        <div className="form-grid">
          <Field label="Automatic invoices" as="select" disabled={!manage} value={v.autoInvoice} onChange={(e) => set({ autoInvoice: e.target.value })}>
            <option value="off">Off: we create invoices ourselves</option>
            <option value="draft">Prepare a draft for us to review</option>
            <option value="issue">Issue the invoice automatically</option>
          </Field>
          <Field label="Prepare this many days before expiry" inputMode="numeric" disabled={!manage || v.autoInvoice === 'off'} value={v.autoInvoiceDays} error={errors.autoInvoiceDays} onChange={(e) => set({ autoInvoiceDays: e.target.value })} />
        </div>
        <label className="checkbox" style={{ marginTop: '.75rem' }}><input type="checkbox" disabled={!manage} checked={!!v.attachToReminders} onChange={(e) => set({ attachToReminders: e.target.checked })} />Attach the issued invoice PDF to the client's renewal reminders</label>
        <p className="muted" style={{ marginBottom: 0 }}>Each renewal period gets one invoice, reused by every reminder for that period. Drafts are never sent: until a draft is issued, reminders go out without an invoice.</p>
      </Card>
      <Card icon="legal" title="Wording">
        <div className="form-grid">
          <Field className="span-2" label="Payment terms" as="textarea" rows={2} disabled={!manage} value={v.paymentTerms} onChange={(e) => set({ paymentTerms: e.target.value })} />
          <Field className="span-2" label="Bank details" as="textarea" rows={3} disabled={!manage} value={v.bankDetails} onChange={(e) => set({ bankDetails: e.target.value })} hint="Printed on the invoice and included in invoice emails" />
          <Field className="span-2" label="Terms and conditions" as="textarea" rows={4} disabled={!manage} value={v.termsConditions} onChange={(e) => set({ termsConditions: e.target.value })} />
          <Field className="span-2" label="Footer note" disabled={!manage} value={v.footerNote} onChange={(e) => set({ footerNote: e.target.value })} />
        </div>
      </Card>
      {manage && <div className="row"><Button type="submit" icon="save" loading={busy}>Save invoice settings</Button></div>}
    </form>
  );
}
