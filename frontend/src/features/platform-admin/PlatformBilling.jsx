import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { billing, platformBilling as api } from '../../api/index.js';
import { apiError } from '../../api/client.js';
import { useAsync } from '../../hooks/useAsync.js';
import { useDebouncedValue, useListParams } from '../../hooks/useListParams.js';
import { Async, Badge, Button, Card, ConfirmDialog, EmptyState, Field, Modal, PageHeader, StatusTabs } from '../../components/common/ui.jsx';
import { DataTable } from '../../components/common/DataTable.jsx';
import { useToast } from '../../components/common/Toast.jsx';
import { Icon } from '../../components/common/Icon.jsx';
import { PlanCard } from '../../pages/pricing.jsx';
import { TrialAdminCard } from './PlatformTrials.jsx';
import { SUB_TONE, TX_TONE, downloadBlob, formatDate, formatDateTime, formatMinor, intervalAdj, statusText, toneIcon } from '../../utils/format.js';

const Money = ({ minor, currency, exponent }) => <>{formatMinor(minor, currency, exponent)} <span className="muted">{currency}</span></>;
const searchField = (search, setSearch, placeholder) => <Field label={<><Icon name="search" /> Search</>} type="search" placeholder={placeholder} value={search} onChange={(e) => setSearch(e.target.value)} />;
const listProps = (state, list) => ({ rows: state.data?.items, meta: state.data?.meta, loading: state.loading, error: state.error, onRetry: state.reload, onPage: list.setPage, onPageSize: list.setPageSize, sort: list.values.sort, order: list.values.order, onSort: list.setSort });

/** "149.00" -> 14900 using the currency's own decimals; null when the text is not a valid amount for it. */
export function toMinor(text, exponent) {
  const m = /^(\d{1,10})(?:\.(\d+))?$/.exec(String(text).trim());
  if (!m) return null;
  const frac = m[2] ?? '';
  if (frac.length > exponent) return null;
  const n = Number(m[1] + frac.padEnd(exponent, '0'));
  return n > 0 ? n : null;
}
const fromMinor = (minor, exponent) => (minor === undefined ? '' : (minor / 10 ** exponent).toFixed(exponent));

function useSave(onDone) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const run = async (fn, msg) => {
    setBusy(true);
    try { await fn(); toast.success(msg); onDone?.(); return true; } catch (e) { toast.error(apiError(e).message); return false; } finally { setBusy(false); }
  };
  return [run, busy];
}

// ============================================================================ overview
export function BillingOverview() {
  const state = useAsync(() => api.overview(), []);
  return (
    <>
      <PageHeader icon="card" title="Subscription overview" subtitle="Plans, payments and the payment provider at a glance." />
      <Async state={state}>{(o) => {
        const count = (pred) => o.subscriptions.filter(pred).reduce((t, r) => t + r.count, 0);
        return (
          <>
            <div className="stats">
              <div className="stat"><div className="stat-head"><Icon name="card" /><div className="label">Paying</div></div><div className="value">{count((r) => r.billingModel === 'fixed_term' && ['active', 'cancelled', 'past_due'].includes(r.status))}</div><small className="muted">fixed-term subscriptions</small></div>
              <div className="stat"><div className="stat-head"><Icon name="warning" /><div className="label">Ended</div></div><div className="value">{count((r) => r.status === 'expired')}</div><small className="muted">expired subscriptions</small></div>
              <div className="stat"><div className="stat-head"><Icon name="info" /><div className="label">Complimentary</div></div><div className="value">{count((r) => r.billingModel === 'complimentary')}</div><small className="muted">granted, not billed</small></div>
              <div className="stat"><div className="stat-head"><Icon name="invite" /><div className="label">Waiting for payment</div></div><div className="value">{(o.registrations.pending_payment ?? 0) + (o.registrations.payment_failed ?? 0)}</div><small className="muted">open registrations</small></div>
            </div>
            <div className="grid grid-2">
              <Card icon="price" title="Revenue by currency" pad={false}>
                {o.revenue.length === 0 ? <EmptyState icon="price" title="No payments yet" /> : (
                  <div className="table-wrap"><table className="table"><caption className="sr-only">Revenue by currency</caption>
                    <thead><tr><th scope="col">Currency</th><th scope="col">Last 30 days</th><th scope="col">Gross</th><th scope="col">Refunded</th><th scope="col">Net</th><th scope="col">Failed (30d)</th></tr></thead>
                    <tbody>{o.revenue.map((r) => (
                      <tr key={r.currency}><td data-label="Currency"><strong>{r.currency}</strong></td><td data-label="Last 30 days">{formatMinor(r.gross30Minor, r.currency, r.exponent)}</td><td data-label="Gross">{formatMinor(r.grossMinor, r.currency, r.exponent)}</td>
                        <td data-label="Refunded">{formatMinor(r.refundedMinor, r.currency, r.exponent)}</td><td data-label="Net">{formatMinor(r.netMinor, r.currency, r.exponent)}</td><td data-label="Failed (30d)">{r.failed30}</td></tr>
                    ))}</tbody></table></div>
                )}
                <p className="muted card-note">Currencies are never added together.</p>
              </Card>
              <Card icon="webhook" title="Payment provider">
                <dl className="kv">
                  <dt>Razorpay keys</dt><dd>{o.provider.razorpayConfigured ? <Badge tone="success" icon="success">Configured ({o.provider.mode ?? 'unknown'} mode)</Badge> : <Badge tone="danger" icon="error">Not configured</Badge>}</dd>
                  <dt>Webhook secret</dt><dd>{o.provider.webhookConfigured ? <Badge tone="success" icon="success">Configured</Badge> : <Badge tone="danger" icon="error">Not configured</Badge>}</dd>
                  <dt>Billing model</dt><dd>Fixed-term payments. Customers pay for a month or a year and pay again to renew. Nothing renews automatically.</dd>
                  <dt>Webhooks (7 days)</dt><dd>{o.webhooks7d.total} received, {o.webhooks7d.failed ? <Badge tone="danger">{o.webhooks7d.failed} failed</Badge> : '0 failed'}</dd>
                </dl>
              </Card>
            </div>
            <Card icon="plans" title="Plans" pad={false}>
              <div className="table-wrap"><table className="table"><caption className="sr-only">Subscribers per plan</caption>
                <thead><tr><th scope="col">Plan</th><th scope="col">Paying</th><th scope="col">All subscribers</th></tr></thead>
                <tbody>{o.plans.map((p) => <tr key={p.name}><td data-label="Plan">{p.name}</td><td data-label="Paying">{p.paying}</td><td data-label="All subscribers">{p.total}</td></tr>)}</tbody></table></div>
            </Card>
          </>
        );
      }}</Async>
    </>
  );
}

// ============================================================================ plans (one page per plan, prices included)
function PricePreview() {
  const markets = useAsync(() => billing.markets(), []);
  const [country, setCountry] = useState('');
  const [interval, setInterval_] = useState('year');
  const pricing = useAsync(() => billing.pricing(country || undefined), [country]);
  return (
    <Card icon="view" title="Landing page preview">
      <div className="pricing-controls">
        <Field label="Country" as="select" value={country || pricing.data?.market?.countryCode || ''} onChange={(e) => setCountry(e.target.value)}>
          {(markets.data?.markets ?? []).map((m) => <option key={m.countryCode} value={m.countryCode}>{m.name} ({m.currency})</option>)}
        </Field>
        <div className="seg" role="group" aria-label="Billing period">{['month', 'year'].map((i) => <button key={i} type="button" aria-pressed={interval === i} className={interval === i ? 'is-active' : ''} onClick={() => setInterval_(i)}>{intervalAdj(i)}</button>)}</div>
      </div>
      <Async state={pricing}>{(p) => (
        <div className="plans">{p.plans.map((pl) => <PlanCard key={pl.code} plan={pl} interval={interval} market={p.market} action={() => <Button variant="secondary" disabled>Choose {pl.name}</Button>} />)}{p.plans.length === 0 && <p className="muted">No published plans.</p>}</div>
      )}</Async>
      <small className="muted">Only published plans appear to visitors. This is the same data the landing page uses.</small>
    </Card>
  );
}

const priceSummary = (r) => [r.monthMinor !== null && `${formatMinor(r.monthMinor, r.currency, r.exponent)} / month`, r.yearMinor !== null && `${formatMinor(r.yearMinor, r.currency, r.exponent)} / year`].filter(Boolean).join(' · ');

export function BillingPlans() {
  const list = useListParams({ defaults: { sort: 'order', order: 'asc' } });
  const [search, setSearch] = useDebouncedValue(list.values.q, (q) => list.set({ q }));
  const state = useAsync(() => api.plans(list.query), [list.key]);
  const [del, setDel] = useState(null);
  const [preview, setPreview] = useState(false);
  const [run, busy] = useSave(() => { setDel(null); state.reload(); });
  return (
    <>
      <PageHeader icon="plans" title="Plans" subtitle="Each plan has its limits, features and its price in every country, all on one page."
        actions={<><Button variant="secondary" icon="view" onClick={() => setPreview((v) => !v)}>{preview ? 'Hide preview' : 'Preview landing page'}</Button><Link className="btn btn-primary" to="/platform/billing/plans/new"><Icon name="add" />New plan</Link></>} />
      {preview && <PricePreview />}
      <Card pad={false}>
        <div className="filters">{searchField(search, setSearch, 'Name or code')}</div>
        <DataTable caption="Plans" {...listProps(state, list)} filtered={!!list.values.q}
          columns={[
            { key: 'n', header: 'Plan', sortKey: 'name', render: (p) => <><strong>{p.name}</strong> {p.isRecommended && <Badge tone="info" icon="star">Recommended</Badge>}<br /><small className="muted">{p.code} · {p.audience}</small></> },
            { key: 'i', header: 'Billing', render: (p) => p.billingIntervals.map(intervalAdj).join(', ') },
            { key: 'pr', header: 'Prices by country', render: (p) => (p.priceRows.length ? <div className="price-lines">{p.priceRows.map((r) => <small key={r.countryCode}><strong>{r.countryCode}</strong> {priceSummary(r)}</small>)}</div> : <span className="muted">No prices yet</span>) },
            { key: 'tr', header: 'Free trial', render: (p) => (p.trialEnabled ? <Badge tone="success" icon="trial">{p.trialDays} days</Badge> : <span className="muted">Off</span>) },
            { key: 'su', header: 'Subscribers', render: (p) => p.subscribers },
            { key: 'p', header: 'Published', render: (p) => <Badge tone={p.isPublished ? 'success' : 'neutral'} icon={p.isPublished ? 'success' : undefined}>{p.isPublished ? 'Published' : 'Hidden'}</Badge> },
            { key: 'o', header: 'Order', sortKey: 'order', render: (p) => p.sortOrder },
            { key: 'a', header: '', render: (p) => (
              <div className="row">
                <Link className="btn btn-secondary btn-sm" to={`/platform/billing/plans/${p.id}`} aria-label={`Edit ${p.name}`}><Icon name="edit" />Edit</Link>
                <Button size="sm" variant="secondary" icon={p.isPublished ? 'hide' : 'view'} onClick={() => run(() => api.updatePlan(p.id, { isPublished: !p.isPublished }), p.isPublished ? 'Plan hidden' : 'Plan published').then(state.reload)}>{p.isPublished ? 'Unpublish' : 'Publish'}</Button>
                <Button size="sm" variant="secondary" icon="delete" onClick={() => setDel(p)} aria-label={`Delete ${p.name}`} />
              </div>
            ) },
          ]} />
      </Card>
      {del && <ConfirmDialog title={`Delete ${del.name}?`} danger loading={busy} confirmLabel="Delete" onClose={() => setDel(null)} message="Only a plan with no prices, subscribers or payments can be deleted. Otherwise unpublish it." onConfirm={() => run(() => api.deletePlan(del.id), 'Plan deleted')} />}
    </>
  );
}

let rowSeq = 0;
const newRow = (over = {}) => ({ key: ++rowSeq, countryCode: '', month: '', year: '', taxInclusive: true, ...over });

/** Everything about a plan on one page: details, limits, features, visibility and the price in each country. */
export function PlanEditor() {
  const { id } = useParams();
  const navigate = useNavigate();
  const boot = useAsync(() => Promise.all([api.catalog(), api.countries(), id ? api.plan(id) : Promise.resolve(null)]), [id]);
  return (
    <>
      <PageHeader icon="plans" title={id ? 'Edit plan' : 'New plan'} actions={<Link className="btn btn-secondary" to="/platform/billing/plans"><Icon name="back" />Back to plans</Link>} />
      <Async state={boot}>{([catalog, countries, plan]) => <PlanForm key={plan?.id ?? 'new'} catalog={catalog} countries={countries} plan={plan} onDone={() => navigate('/platform/billing/plans')} />}</Async>
    </>
  );
}

function PlanForm({ plan, catalog, countries, onDone }) {
  const editing = !!plan;
  const [run, busy] = useSave(onDone);
  const exp = (code) => countries.find((c) => c.code === code)?.exponent ?? 2;
  const [f, setF] = useState(() => ({
    code: plan?.code ?? '', name: plan?.name ?? '', description: plan?.description ?? '', audience: plan?.audience ?? 'personal',
    intervals: plan?.billingIntervals ?? ['month', 'year'], isPublished: plan?.isPublished ?? false, isRecommended: plan?.isRecommended ?? false, sortOrder: plan?.sortOrder ?? 100,
    trialEnabled: plan?.trialEnabled ?? false, trialDays: String(plan?.trialDays ?? 7), trialAll: !plan?.trialCountries, trialCountries: plan?.trialCountries ?? [],
    limits: Object.fromEntries(catalog.limits.map((l) => [l.key, plan?.limits[l.key] === undefined ? '' : String(plan.limits[l.key])])),
    features: Object.fromEntries(catalog.features.map((x) => [x.key, !!plan?.features[x.key]])),
    rows: (plan?.priceRows ?? []).map((r) => newRow({ countryCode: r.countryCode, month: fromMinor(r.monthMinor ?? undefined, r.exponent), year: fromMinor(r.yearMinor ?? undefined, r.exponent), taxInclusive: r.taxInclusive })),
  }));
  const set = (patch) => setF((s) => ({ ...s, ...patch }));
  const setRow = (key, patch) => setF((s) => ({ ...s, rows: s.rows.map((r) => (r.key === key ? { ...r, ...patch } : r)) }));
  const toggleInterval = (i) => set({ intervals: f.intervals.includes(i) ? f.intervals.filter((x) => x !== i) : [...f.intervals, i] });

  // each row's amounts are checked against its own currency's decimals
  const parsed = f.rows.map((r) => {
    const e = exp(r.countryCode);
    const m = f.intervals.includes('month') && r.month !== '' ? toMinor(r.month, e) : null;
    const y = f.intervals.includes('year') && r.year !== '' ? toMinor(r.year, e) : null;
    const badM = f.intervals.includes('month') && r.month !== '' && m === null;
    const badY = f.intervals.includes('year') && r.year !== '' && y === null;
    return { m, y, badM, badY, empty: m === null && y === null && !badM && !badY };
  });
  const rowsOk = f.rows.every((r, i) => r.countryCode && !parsed[i].badM && !parsed[i].badY && !parsed[i].empty);
  const trialDaysOk = !f.trialEnabled || (Number.isInteger(Number(f.trialDays)) && Number(f.trialDays) >= 1 && Number(f.trialDays) <= 365);
  const trialCountriesOk = !f.trialEnabled || f.trialAll || f.trialCountries.length > 0;
  const canSave = f.name.trim() && f.intervals.length && (editing || f.code) && rowsOk && trialDaysOk && trialCountriesOk;

  const submit = (e) => {
    e.preventDefault();
    if (!canSave) return;
    const body = {
      name: f.name, description: f.description, audience: f.audience, billingIntervals: f.intervals, isPublished: f.isPublished, isRecommended: f.isRecommended, sortOrder: Number(f.sortOrder) || 0,
      trialEnabled: f.trialEnabled, trialDays: Number(f.trialDays) || 7, trialCountries: f.trialAll ? null : f.trialCountries,
      limits: Object.fromEntries(Object.entries(f.limits).map(([k, v]) => [k, v === '' ? null : Number(v)])), features: f.features,
      prices: f.rows.map((r, i) => ({ countryCode: r.countryCode, monthMinor: parsed[i].m, yearMinor: parsed[i].y, taxInclusive: r.taxInclusive })),
    };
    run(() => (editing ? api.updatePlan(plan.id, body) : api.createPlan({ ...body, code: f.code })), editing ? 'Plan saved' : 'Plan created');
  };
  const taken = new Set(f.rows.map((r) => r.countryCode));

  return (
    <form className="stack" onSubmit={submit} noValidate>
      <Card icon="plans" title="Plan details">
        <div className="form-grid">
          {!editing && <Field label="Code" hint="Lowercase letters, numbers, - or _. Cannot be changed later." value={f.code} onChange={(e) => set({ code: e.target.value.toLowerCase() })} />}
          <Field label="Name" value={f.name} onChange={(e) => set({ name: e.target.value })} />
          <Field label="Audience" as="select" value={f.audience} onChange={(e) => set({ audience: e.target.value })}><option value="personal">Personal</option><option value="business">Business</option></Field>
          <Field label="Display order" type="number" min="0" value={f.sortOrder} onChange={(e) => set({ sortOrder: e.target.value })} />
          <Field className="span-2" label="Short description" value={f.description} onChange={(e) => set({ description: e.target.value })} />
        </div>
        <fieldset className="fieldset"><legend>Billing periods offered</legend>
          {['month', 'year'].map((i) => <label key={i} className="checkbox"><input type="checkbox" checked={f.intervals.includes(i)} onChange={() => toggleInterval(i)} /> {intervalAdj(i)}</label>)}
        </fieldset>
      </Card>

      <Card icon="price" title="Prices by country">
        <p className="muted">Choose a country; its currency is shown in brackets. Enter the price for each billing period you offer. Prices are never converted between currencies.</p>
        {f.rows.length > 0 && (
          <div className="price-rows" role="group" aria-label="Prices by country">
            <div className="price-row price-head" aria-hidden>
              <span>Country (currency)</span>{f.intervals.includes('month') && <span>Monthly price</span>}{f.intervals.includes('year') && <span>Yearly price</span>}<span>Tax</span><span />
            </div>
            {f.rows.map((r, i) => {
              const c = countries.find((x) => x.code === r.countryCode);
              const p = parsed[i];
              return (
                <div className="price-row" key={r.key}>
                  <Field aria-label={`Country, row ${i + 1}`} as="select" value={r.countryCode} onChange={(e) => setRow(r.key, { countryCode: e.target.value })}>
                    <option value="">Select a country</option>
                    {countries.filter((x) => x.code === r.countryCode || !taken.has(x.code)).map((x) => <option key={x.code} value={x.code}>{x.name} ({x.currency})</option>)}
                  </Field>
                  {f.intervals.includes('month') && <Field aria-label={`Monthly price in ${c?.currency ?? 'currency'}, row ${i + 1}`} inputMode="decimal" placeholder={c ? `e.g. ${(399).toFixed(c.exponent)}` : 'Price'} disabled={!c} value={r.month} onChange={(e) => setRow(r.key, { month: e.target.value })} error={p.badM ? `At most ${exp(r.countryCode)} decimals` : ''} />}
                  {f.intervals.includes('year') && <Field aria-label={`Yearly price in ${c?.currency ?? 'currency'}, row ${i + 1}`} inputMode="decimal" placeholder={c ? `e.g. ${(3999).toFixed(c.exponent)}` : 'Price'} disabled={!c} value={r.year} onChange={(e) => setRow(r.key, { year: e.target.value })} error={p.badY ? `At most ${exp(r.countryCode)} decimals` : ''} />}
                  <label className="checkbox price-tax"><input type="checkbox" checked={r.taxInclusive} onChange={(e) => setRow(r.key, { taxInclusive: e.target.checked })} /> Tax included</label>
                  <Button type="button" variant="secondary" size="sm" icon="delete" aria-label={`Remove row ${i + 1}`} title="Remove" onClick={() => setF((s) => ({ ...s, rows: s.rows.filter((x) => x.key !== r.key) }))} />
                </div>
              );
            })}
          </div>
        )}
        {f.rows.some((r, i) => r.countryCode && parsed[i].empty) && <p className="error-text" role="alert">Enter at least one price for each country, or remove the row.</p>}
        <div><Button type="button" variant="secondary" icon="add" onClick={() => set({ rows: [...f.rows, newRow()] })}>Add country</Button></div>
        <small className="muted">Razorpay must have each currency enabled (international payments need approval). A country with no price here cannot buy this plan. The first plan you price in a country adds that country automatically.</small>
      </Card>

      <Card icon="trial" title="Free trial" actions={<Badge tone={f.trialEnabled ? 'success' : 'neutral'}>{f.trialEnabled ? 'Trial enabled' : 'Trial off'}</Badge>}>
        <div className="stack">
          <label className="checkbox"><input type="checkbox" checked={f.trialEnabled} onChange={(e) => set({ trialEnabled: e.target.checked })} /> Offer a free trial on this plan (no payment details needed)</label>
          {f.trialEnabled && (
            <>
              <div className="form-grid">
                <Field label="Trial duration (days)" type="number" min="1" max="365" value={f.trialDays} onChange={(e) => set({ trialDays: e.target.value })} error={trialDaysOk ? '' : 'Use a whole number from 1 to 365'} />
              </div>
              <fieldset className="fieldset"><legend>Where the trial is offered</legend>
                <label className="checkbox"><input type="checkbox" checked={f.trialAll} onChange={(e) => set({ trialAll: e.target.checked })} /> Every country this plan has a price in</label>
                {!f.trialAll && (
                  f.rows.filter((r) => r.countryCode).length === 0
                    ? <small className="muted">Add a country price above first.</small>
                    : f.rows.filter((r) => r.countryCode).map((r) => {
                      const c = countries.find((x) => x.code === r.countryCode);
                      return <label key={r.key} className="checkbox"><input type="checkbox" checked={f.trialCountries.includes(r.countryCode)} onChange={(e) => set({ trialCountries: e.target.checked ? [...f.trialCountries, r.countryCode] : f.trialCountries.filter((x) => x !== r.countryCode) })} /> {c?.name ?? r.countryCode}</label>;
                    })
                )}
                {!trialCountriesOk && <small className="error-text" role="alert">Choose at least one country, or offer the trial everywhere.</small>}
              </fieldset>
            </>
          )}
          <small className="muted">Trial customers get this plan's limits and features exactly as they are when they sign up. Changing the duration or the plan later never changes a trial that has already started. When the trial is off, customers follow the normal paid sign-up.</small>
        </div>
      </Card>

      <Card icon="dashboard" title="Limits">
        <p className="muted">Leave a box empty for unlimited, or enter 0 for none.</p>
        <div className="form-grid">{catalog.limits.map((l) => <Field key={l.key} label={l.label} type="number" min="0" value={f.limits[l.key]} onChange={(e) => set({ limits: { ...f.limits, [l.key]: e.target.value } })} />)}</div>
      </Card>

      <Card icon="success" title="Included features">
        <div className="stack">{catalog.features.map((x) => <label key={x.key} className="checkbox"><input type="checkbox" checked={f.features[x.key]} onChange={(e) => set({ features: { ...f.features, [x.key]: e.target.checked } })} /> {x.label}</label>)}</div>
      </Card>

      <Card icon="view" title="Visibility">
        <div className="stack">
          <label className="checkbox"><input type="checkbox" checked={f.isPublished} onChange={(e) => set({ isPublished: e.target.checked })} /> Published on the landing page</label>
          <label className="checkbox"><input type="checkbox" checked={f.isRecommended} onChange={(e) => set({ isRecommended: e.target.checked })} /> Mark as the recommended (best value) plan</label>
          <small className="muted">The feature list customers see is built from the limits and features above, so the page can never promise more than the plan delivers. Changes apply to existing subscribers at once. Payments already made keep the amount that was charged.</small>
        </div>
      </Card>

      <div className="row form-actions">
        <Button type="submit" icon="save" loading={busy} disabled={!canSave}>Save plan</Button>
        <Link className="btn btn-secondary" to="/platform/billing/plans">Cancel</Link>
      </div>
    </form>
  );
}

// ============================================================================ subscriptions
export function BillingSubscriptions() {
  const list = useListParams({ filters: ['status', 'planId', 'model', 'country'], defaults: { sort: 'started', order: 'desc' } });
  const [search, setSearch] = useDebouncedValue(list.values.q, (q) => list.set({ q }));
  const state = useAsync(() => api.subscriptions(list.query), [list.key]);
  const plans = useAsync(() => api.plans({ page: 1, pageSize: 100 }), []);
  return (
    <>
      <PageHeader icon="plans" title="Subscriptions" subtitle="Who holds which plan. Fixed-term subscriptions end unless the customer pays again." />
      <Card pad={false}>
        <div className="filters">
          {searchField(search, setSearch, 'Customer name or email')}
          <Field label="Status" as="select" value={list.values.status} onChange={(e) => list.set({ status: e.target.value })}><option value="">Any</option>{['active', 'trialing', 'grace_period', 'cancelled', 'past_due', 'expired', 'suspended', 'pending', 'payment_failed'].map((s) => <option key={s} value={s}>{statusText(s)}</option>)}</Field>
          <Field label="Plan" as="select" value={list.values.planId} onChange={(e) => list.set({ planId: e.target.value })}><option value="">All plans</option>{(plans.data?.items ?? []).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</Field>
          <Field label="Type" as="select" value={list.values.model} onChange={(e) => list.set({ model: e.target.value })}><option value="">Any</option><option value="fixed_term">Fixed-term (paid)</option><option value="recurring">Recurring</option><option value="complimentary">Complimentary</option><option value="trial">Free trial</option></Field>
        </div>
        <DataTable caption="Subscriptions" {...listProps(state, list)} filtered={!!(list.values.q || list.values.status || list.values.planId || list.values.model)}
          columns={[
            { key: 'c', header: 'Customer', sortKey: 'customer', render: (s) => <><strong>{s.fullName}</strong><br /><small className="muted">{s.email}</small></> },
            { key: 'p', header: 'Plan', sortKey: 'plan', render: (s) => s.plan },
            { key: 'm', header: 'Type', render: (s) => ({ fixed_term: 'Fixed-term', recurring: 'Recurring', complimentary: 'Complimentary', trial: 'Free trial' }[s.billingModel]) },
            { key: 'b', header: 'Billing', render: (s) => (s.interval ? `${intervalAdj(s.interval)} · ${formatMinor(s.totalMinor, s.currency, s.exponent)} ${s.currency}` : '—') },
            { key: 's', header: 'Status', sortKey: 'status', render: (s) => <Badge tone={SUB_TONE[s.status]} icon={toneIcon(SUB_TONE[s.status])}>{statusText(s.status)}</Badge> },
            { key: 'e', header: 'Ends', sortKey: 'end', render: (s) => (s.periodEnd ? formatDate(s.periodEnd) : 'No end') },
            { key: 'a', header: '', render: (s) => <Link className="btn btn-secondary btn-sm" to={`/platform/billing/subscriptions/${s.id}`}><Icon name="view" />Open</Link> },
          ]} />
      </Card>
    </>
  );
}

export function SubscriptionDetail() {
  const { id } = useParams();
  const state = useAsync(() => api.subscription(id), [id]);
  return (
    <>
      <PageHeader icon="plans" title="Subscription" actions={<Link className="btn btn-secondary" to="/platform/billing/subscriptions"><Icon name="back" />Back to subscriptions</Link>} />
      <Async state={state}>{({ subscription: s, user, events, transactions, trial }) => (
        <>
          <div className="grid grid-2">
            <Card icon="user" title="Customer"><dl className="kv"><dt>Name</dt><dd>{user.fullName}</dd><dt>Email</dt><dd>{user.email}</dd><dt>Phone</dt><dd>{user.phone ?? '—'}</dd><dt>User ID</dt><dd><code>{user.id}</code></dd><dt>Account</dt><dd>{user.status}</dd></dl></Card>
            <Card icon="plans" title={s.plan.name}>
              <dl className="kv">
                <dt>Subscription ID</dt><dd><code>{s.id}</code></dd><dt>Status</dt><dd><Badge tone={SUB_TONE[s.status]}>{statusText(s.status)}</Badge></dd>
                <dt>Type</dt><dd>{s.billingModel === 'fixed_term' ? 'Fixed-term (not auto-renewing)' : s.billingModel === 'complimentary' ? 'Complimentary' : s.billingModel === 'trial' ? 'Free trial (no payment taken)' : 'Recurring'}</dd>
                <dt>Billing</dt><dd>{s.billingInterval ? `${intervalAdj(s.billingInterval)} · ${formatMinor(s.totalMinor, s.currency, s.exponent)} ${s.currency} · ${s.country}` : '—'}</dd>
                <dt>Term</dt><dd>{s.currentPeriodEnd ? `${formatDate(s.currentPeriodStart)} to ${formatDate(s.currentPeriodEnd)}` : 'No end date'}</dd>
                <dt>Cancelled</dt><dd>{s.cancelAtPeriodEnd ? `Yes, access ends ${formatDate(s.currentPeriodEnd)}` : 'No'}</dd>
              </dl>
            </Card>
          </div>
          <TrialAdminCard id={s.id} trial={trial} onChanged={state.reload} />
          <Card icon="history" title="History" pad={false}>
            <DataTable caption="Subscription history" showId={false} rows={events} rowKey="id" columns={[
              { key: 'w', header: 'When', render: (e) => formatDateTime(e.createdAt) }, { key: 't', header: 'Event', render: (e) => statusText(e.type) },
              { key: 'p', header: 'Plan', render: (e) => e.plan ?? '—' }, { key: 's', header: 'Status', render: (e) => (e.toStatus ? `${e.fromStatus ? `${statusText(e.fromStatus)} to ` : ''}${statusText(e.toStatus)}` : '—') },
              { key: 'e', header: 'Term ends', render: (e) => (e.periodEnd ? formatDate(e.periodEnd) : '—') },
            ]} />
          </Card>
          <Card icon="receipt" title="Payments" pad={false}>
            <DataTable caption="Payments" rows={transactions} columns={[
              { key: 'd', header: 'Date', render: (t) => formatDateTime(t.paidAt ?? t.createdAt) }, { key: 'a', header: 'Amount', render: (t) => <Money minor={t.totalMinor} currency={t.currency} exponent={t.exponent} /> },
              { key: 's', header: 'Status', render: (t) => <Badge tone={TX_TONE[t.status]}>{statusText(t.status)}</Badge> },
              { key: 'o', header: '', render: (t) => <Link to={`/platform/billing/transactions/${t.id}`}>Open</Link> },
            ]} />
          </Card>
        </>
      )}</Async>
    </>
  );
}

// ============================================================================ transactions
const TX_STATUSES = ['paid', 'failed', 'pending', 'authorized', 'created', 'cancelled', 'partially_refunded', 'refunded'];

export function BillingTransactions() {
  const toast = useToast();
  const list = useListParams({ filters: ['status', 'planId', 'country', 'currency', 'type', 'from', 'to', 'userId'], defaults: { sort: 'created', order: 'desc' } });
  const [search, setSearch] = useDebouncedValue(list.values.q, (q) => list.set({ q }));
  const state = useAsync(() => api.transactions(list.query), [list.key]);
  const plans = useAsync(() => api.plans({ page: 1, pageSize: 100 }), []);
  const countries = useAsync(() => api.countries(), []);
  const [exporting, setExporting] = useState(false);
  const v = list.values;
  const filtered = !!(v.q || v.status || v.planId || v.country || v.currency || v.type || v.from || v.to || v.userId);
  const counts = state.data?.meta.counts ?? {};
  const exportCsv = async () => {
    setExporting(true);
    try { const { page, pageSize, ...f } = list.query; downloadBlob(await api.exportTransactions(f), `transactions-${new Date().toISOString().slice(0, 10)}.csv`); } catch (e) { toast.error(apiError(e).message); } finally { setExporting(false); }
  };
  const dateBad = v.from && v.to && v.from > v.to;
  return (
    <>
      <PageHeader icon="receipt" title="Transactions" subtitle="Every payment attempt. Totals are per currency and never added across currencies." actions={<Button variant="secondary" icon="csv" loading={exporting} onClick={exportCsv}>Export CSV</Button>} />
      {state.data?.meta.totals?.length > 0 && (
        <div className="stats">
          {state.data.meta.totals.map((t) => (
            <div className="stat" key={t.currency}>
              <div className="stat-head"><Icon name="price" /><div className="label">{t.currency} · {t.paidCount} paid</div></div>
              <div className="value">{formatMinor(t.netMinor, t.currency, t.exponent)}</div>
              <small className="muted">Gross {formatMinor(t.grossMinor, t.currency, t.exponent)} · Refunded {formatMinor(t.refundedMinor, t.currency, t.exponent)}{t.taxMinor ? ` · Tax ${formatMinor(t.taxMinor, t.currency, t.exponent)}` : ''}</small>
            </div>
          ))}
        </div>
      )}
      <Card pad={false}>
        <StatusTabs label="Payment status" value={v.status} onChange={(status) => list.set({ status })}
          tabs={[{ value: '', label: 'All', count: counts.all }, ...TX_STATUSES.filter((s) => counts[s] || v.status === s).map((s) => ({ value: s, label: statusText(s), count: counts[s] }))]} />
        <div className="filters">
          {searchField(search, setSearch, 'Email, name, order or payment ID')}
          <Field label="Plan" as="select" value={v.planId} onChange={(e) => list.set({ planId: e.target.value })}><option value="">All plans</option>{(plans.data?.items ?? []).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</Field>
          <Field label="Country" as="select" value={v.country} onChange={(e) => list.set({ country: e.target.value })}><option value="">All countries</option>{(countries.data ?? []).map((c) => <option key={c.code} value={c.code}>{c.name}</option>)}</Field>
          <Field label="Currency" as="select" value={v.currency} onChange={(e) => list.set({ currency: e.target.value })}><option value="">All currencies</option>{[...new Set((countries.data ?? []).map((c) => c.currency))].sort().map((c) => <option key={c} value={c}>{c}</option>)}</Field>
          <Field label="Type" as="select" value={v.type} onChange={(e) => list.set({ type: e.target.value })}><option value="">Any</option><option value="initial">First payment</option><option value="renewal">Renewal</option><option value="plan_change">Plan change</option></Field>
          <Field label="From" type="date" value={v.from} max={v.to || undefined} onChange={(e) => list.set({ from: e.target.value })} />
          <Field label="To" type="date" value={v.to} min={v.from || undefined} error={dateBad ? '"From" must not be after "To"' : ''} onChange={(e) => list.set({ to: e.target.value })} />
          <div className="filter-actions"><Button variant="secondary" icon="close" disabled={!filtered} onClick={() => list.set({ q: '', status: '', planId: '', country: '', currency: '', type: '', from: '', to: '', userId: '' })}>Clear filters</Button></div>
        </div>
        {v.userId && <p className="form-notice" role="status"><Icon name="filter" />Showing one customer's payments only.</p>}
        <DataTable caption="Transactions" {...listProps(state, list)} filtered={filtered}
          empty={<EmptyState icon="receipt" title="No transactions" text={filtered ? 'No payments match these filters.' : 'Payments will appear here once customers check out.'} />}
          columns={[
            { key: 'd', header: 'Created', sortKey: 'created', render: (t) => formatDateTime(t.createdAt) },
            { key: 'c', header: 'Customer', sortKey: 'customer', render: (t) => <><strong>{t.userName}</strong><br /><small className="muted">{t.email}</small></> },
            { key: 'p', header: 'Plan', sortKey: 'plan', render: (t) => <>{t.plan}<br /><small className="muted">{intervalAdj(t.billingInterval)} · {{ initial: 'first payment', renewal: 'renewal', plan_change: 'plan change' }[t.type]}</small></> },
            { key: 'co', header: 'Country', render: (t) => t.country },
            { key: 'a', header: 'Total charged', sortKey: 'amount', render: (t) => <><Money minor={t.totalMinor} currency={t.currency} exponent={t.exponent} />{t.taxMinor > 0 && <><br /><small className="muted">tax {formatMinor(t.taxMinor, t.currency, t.exponent)}</small></>}{t.refundedMinor > 0 && <><br /><small className="muted">refunded {formatMinor(t.refundedMinor, t.currency, t.exponent)}</small></>}</> },
            { key: 's', header: 'Status', sortKey: 'status', render: (t) => <Badge tone={TX_TONE[t.status]} icon={toneIcon(TX_TONE[t.status])}>{statusText(t.status)}</Badge> },
            { key: 'pay', header: 'Razorpay payment', render: (t) => (t.paymentId ? <code>{t.paymentId}</code> : <span className="muted">—</span>) },
            { key: 'o', header: '', render: (t) => <Link className="btn btn-secondary btn-sm" to={`/platform/billing/transactions/${t.id}`}><Icon name="view" />Open</Link> },
          ]} />
      </Card>
    </>
  );
}

export function TransactionDetail() {
  const { id } = useParams();
  const state = useAsync(() => api.transaction(id), [id]);
  const navigate = useNavigate();
  return (
    <>
      <PageHeader icon="receipt" title="Transaction" actions={<Button variant="secondary" icon="back" onClick={() => navigate(-1)}>Back</Button>} />
      <Async state={state}>{(t) => (
        <>
          <div className="grid grid-2">
            <Card icon="price" title="Payment">
              <dl className="kv">
                <dt>Transaction ID</dt><dd><code>{t.id}</code></dd><dt>Number</dt><dd>{t.number}</dd>
                <dt>Status</dt><dd><Badge tone={TX_TONE[t.status]} icon={toneIcon(TX_TONE[t.status])}>{statusText(t.status)}</Badge></dd>
                <dt>Type</dt><dd>{{ initial: 'First payment', renewal: 'Renewal', plan_change: 'Plan change' }[t.type]}</dd>
                <dt>Amount</dt><dd><Money minor={t.amountMinor} currency={t.currency} exponent={t.exponent} /></dd>
                <dt>Tax</dt><dd>{formatMinor(t.taxMinor, t.currency, t.exponent)} ({t.taxInclusive ? 'included in the amount' : 'added to the amount'})</dd>
                <dt>Total charged</dt><dd><strong><Money minor={t.totalMinor} currency={t.currency} exponent={t.exponent} /></strong></dd>
                <dt>Refunded</dt><dd>{formatMinor(t.refundedMinor, t.currency, t.exponent)}</dd>
                <dt>Country</dt><dd>{t.country}</dd><dt>Billing</dt><dd>{intervalAdj(t.billingInterval)}</dd>
                <dt>Term bought</dt><dd>{t.periodEnd ? `${formatDate(t.periodStart)} to ${formatDate(t.periodEnd)}` : '—'}</dd>
                <dt>Created</dt><dd>{formatDateTime(t.createdAt)}</dd><dt>Paid</dt><dd>{t.paidAt ? formatDateTime(t.paidAt) : '—'}</dd>
                {t.failureReason && <><dt>Failure</dt><dd>{t.failureReason}{t.failureCode ? ` (${t.failureCode})` : ''}</dd></>}
              </dl>
            </Card>
            <Card icon="user" title="Customer and provider">
              <dl className="kv">
                <dt>Name</dt><dd>{t.userName}</dd><dt>Email</dt><dd>{t.email}</dd>
                <dt>User ID</dt><dd>{t.userId ? <><code>{t.userId}</code> <Link to={`/platform/billing/transactions?userId=${t.userId}`}>All payments</Link></> : '— (not activated)'}</dd>
                <dt>Subscription ID</dt><dd>{t.subscriptionId ? <Link to={`/platform/billing/subscriptions/${t.subscriptionId}`}><code>{t.subscriptionId}</code></Link> : '—'}</dd>
                <dt>Plan</dt><dd>{t.planSnapshot?.name} <small className="muted">(as bought)</small></dd>
                <dt>Provider</dt><dd>{t.provider} · {t.billingModel === 'fixed_term' ? 'fixed-term order' : t.billingModel}</dd>
                <dt>Razorpay order</dt><dd><code>{t.orderId ?? '—'}</code></dd><dt>Razorpay payment</dt><dd><code>{t.paymentId ?? '—'}</code></dd>
                {t.providerSubscriptionId && <><dt>Razorpay subscription</dt><dd><code>{t.providerSubscriptionId}</code></dd></>}
                <dt>Payment method</dt><dd>{t.paymentMethod ? [t.paymentMethod.method, t.paymentMethod.network, t.paymentMethod.last4 && `•••• ${t.paymentMethod.last4}`, t.paymentMethod.bank, t.paymentMethod.wallet, t.paymentMethod.upi].filter(Boolean).join(' · ') : '—'}</dd>
                <dt>Receipt emailed</dt><dd>{t.receiptSentAt ? formatDateTime(t.receiptSentAt) : 'No'}</dd>
              </dl>
              <small className="muted">Card numbers and CVVs are never stored. Only the safe details Razorpay returns are shown.</small>
            </Card>
          </div>
          <Card icon="retry" title="Refunds" pad={false}>
            <DataTable caption="Refunds" showId={false} rows={t.refunds} columns={[
              { key: 'r', header: 'Refund reference', render: (r) => <code>{r.providerRefundId}</code> }, { key: 'a', header: 'Amount', render: (r) => <Money minor={r.amountMinor} currency={t.currency} exponent={t.exponent} /> },
              { key: 's', header: 'Status', render: (r) => r.status }, { key: 'd', header: 'Date', render: (r) => formatDateTime(r.createdAt) },
            ]} empty={<EmptyState icon="info" title="No refunds" text="Refunds made in the Razorpay dashboard appear here after Razorpay notifies us." />} />
          </Card>
          <Card icon="webhook" title="Provider events" pad={false}>
            <DataTable caption="Webhook events" showId={false} rows={t.webhookEvents} columns={[
              { key: 'e', header: 'Event', render: (e) => e.type }, { key: 's', header: 'Result', render: (e) => e.status }, { key: 'd', header: 'Received', render: (e) => formatDateTime(e.receivedAt) },
            ]} empty={<EmptyState icon="info" title="No webhook events yet" />} />
          </Card>
        </>
      )}</Async>
    </>
  );
}

// ============================================================================ webhooks
export function BillingWebhooks() {
  const list = useListParams({ filters: ['status'], defaults: { sort: 'received', order: 'desc' } });
  const [search, setSearch] = useDebouncedValue(list.values.q, (q) => list.set({ q }));
  const state = useAsync(() => api.webhooks(list.query), [list.key]);
  const [open, setOpen] = useState(null);
  const detail = useAsync(() => (open ? api.webhook(open) : Promise.resolve(null)), [open]);
  const c = state.data?.meta.counts ?? {};
  const tone = { processed: 'success', ignored: 'neutral', failed: 'danger', received: 'info' };
  return (
    <>
      <PageHeader icon="webhook" title="Payment webhooks" subtitle="Authentic events from Razorpay. Events with a bad signature are rejected and never listed." />
      <Card pad={false}>
        <StatusTabs label="Webhook status" value={list.values.status} onChange={(status) => list.set({ status })}
          tabs={[{ value: '', label: 'All', count: c.all }, ...['processed', 'ignored', 'failed', 'received'].map((s) => ({ value: s, label: s[0].toUpperCase() + s.slice(1), count: c[s] }))]} />
        <div className="filters">{searchField(search, setSearch, 'Event type or event ID')}</div>
        <DataTable caption="Webhook events" {...listProps(state, list)} filtered={!!(list.values.q || list.values.status)}
          columns={[
            { key: 't', header: 'Event', sortKey: 'type', render: (e) => e.type },
            { key: 'i', header: 'Event ID', render: (e) => <code>{e.eventId}</code> },
            { key: 's', header: 'Status', sortKey: 'status', render: (e) => <Badge tone={tone[e.status]} icon={toneIcon(tone[e.status])}>{e.status}</Badge> },
            { key: 'at', header: 'Tries', render: (e) => e.attempts },
            { key: 'r', header: 'Received', sortKey: 'received', render: (e) => formatDateTime(e.receivedAt) },
            { key: 'er', header: 'Error', render: (e) => e.error ?? '—' },
            { key: 'o', header: '', render: (e) => <Button size="sm" variant="secondary" icon="view" onClick={() => setOpen(e.id)}>Payload</Button> },
          ]} />
      </Card>
      {open && (
        <Modal title="Webhook payload" onClose={() => setOpen(null)} wide>
          <Async state={detail}>{(d) => d && <pre className="code-block">{JSON.stringify(d.payload, null, 2)}</pre>}</Async>
        </Modal>
      )}
    </>
  );
}

// ============================================================================ settings
export function BillingSettings() {
  const state = useAsync(() => api.settings(), []);
  return (
    <>
      <PageHeader icon="config" title="Subscription settings" subtitle="Access after a term ends, reminder timing and how unsupported countries are handled." />
      <Async state={state}>{({ settings }) => <SettingsForm initial={settings} onSaved={state.reload} />}</Async>
    </>
  );
}

function SettingsForm({ initial, onSaved }) {
  const [run, busy] = useSave(onSaved);
  const [f, setF] = useState({ graceDays: String(initial.graceDays), reminders: initial.expiryReminderDays.join(', '), hours: String(initial.pendingRegistrationHours), behavior: initial.unsupportedCountryBehavior,
    trialGrace: String(initial.trialGraceDays), trialAfter: initial.trialAfterGrace, trialBefore: initial.trialReminderDays.join(', '), trialPost: initial.trialPostExpiryDays.join(', ') });
  const list = (text) => text.split(',').map((x) => x.trim()).filter(Boolean).map(Number);
  const listOk = (arr, max) => arr.every((n) => Number.isInteger(n) && n >= 1 && n <= 60) && arr.length <= max;
  const days = f.reminders.split(',').map((x) => x.trim()).filter(Boolean).map(Number);
  const trialBefore = list(f.trialBefore);
  const trialPost = list(f.trialPost);
  const trialGraceOk = Number.isInteger(Number(f.trialGrace)) && Number(f.trialGrace) >= 0 && Number(f.trialGrace) <= 30;
  const valid = days.every((n) => Number.isInteger(n) && n >= 1 && n <= 60) && days.length <= 5 && Number.isInteger(Number(f.graceDays)) && Number(f.hours) >= 1 && listOk(trialBefore, 5) && listOk(trialPost, 3) && trialGraceOk;
  return (
    <Card icon="config" title="Policy">
      <form className="stack" onSubmit={(e) => { e.preventDefault(); if (valid) run(() => api.saveSettings({ graceDays: Number(f.graceDays), expiryReminderDays: days, pendingRegistrationHours: Number(f.hours), unsupportedCountryBehavior: f.behavior, trialGraceDays: Number(f.trialGrace), trialAfterGrace: f.trialAfter, trialReminderDays: trialBefore, trialPostExpiryDays: trialPost }), 'Settings saved'); }}>
        <Field label="Grace period after a paid term ends (days)" type="number" min="0" max="30" hint="Full access continues this long. After it, the workspace becomes read-only: nothing is deleted. A cancelled subscription has no grace period." value={f.graceDays} onChange={(e) => setF({ ...f, graceDays: e.target.value })} />
        <Field label="Expiry reminder emails (days before the term ends)" hint="Comma separated, up to 5, for example 7, 1. Each is sent once." value={f.reminders} onChange={(e) => setF({ ...f, reminders: e.target.value })} error={f.reminders && !days.every((n) => Number.isInteger(n) && n >= 1 && n <= 60) ? 'Use whole numbers from 1 to 60' : ''} />
        <Field label="Keep an unpaid registration for (hours)" type="number" min="1" max="168" hint="After this the registration expires and its stored password is erased. A repeat sign-up with the same email refreshes it." value={f.hours} onChange={(e) => setF({ ...f, hours: e.target.value })} />
        <Field label="Visitors from a country with no market" as="select" value={f.behavior} onChange={(e) => setF({ ...f, behavior: e.target.value })}>
          <option value="fallback">Show the default market's prices, clearly labelled</option>
          <option value="unavailable">Say that plans are not available there</option>
        </Field>
        <fieldset className="fieldset"><legend>Free trials</legend>
          <div className="stack">
            <Field label="Grace period after a trial ends (days)" type="number" min="0" max="30" hint="Full access continues this long after the trial ends. 0 means access stops at the end of the trial." value={f.trialGrace} onChange={(e) => setF({ ...f, trialGrace: e.target.value })} error={trialGraceOk ? '' : 'Use a whole number from 0 to 30'} />
            <Field label="Status when the trial and its grace period are over" as="select" value={f.trialAfter} onChange={(e) => setF({ ...f, trialAfter: e.target.value })}>
              <option value="expired">Expired</option><option value="suspended">Suspended</option>
            </Field>
            <Field label="Trial reminders before the trial ends (days)" hint="Comma separated, up to 5, for example 7, 3, 1. A reminder is skipped when the trial is shorter than it. A reminder on the end date is always planned." value={f.trialBefore} onChange={(e) => setF({ ...f, trialBefore: e.target.value })} error={listOk(trialBefore, 5) ? '' : 'Use whole numbers from 1 to 60'} />
            <Field label="Reminders after an unpaid trial ended (days)" hint="Comma separated, up to 3, for example 3. Leave empty for none." value={f.trialPost} onChange={(e) => setF({ ...f, trialPost: e.target.value })} error={listOk(trialPost, 3) ? '' : 'Use whole numbers from 1 to 60'} />
            <small className="muted">Applies to reminders planned from now on. Nothing is charged automatically when a trial ends. Whatever the status, the customer's data is kept and they can still sign in and upgrade.</small>
          </div>
        </fieldset>
        <div><Button type="submit" icon="save" loading={busy} disabled={!valid}>Save settings</Button></div>
      </form>
    </Card>
  );
}

