import { useState } from 'react';
import { Link } from 'react-router-dom';
import { billing, platformBilling as api } from '../../api/index.js';
import { apiError } from '../../api/client.js';
import { useAsync } from '../../hooks/useAsync.js';
import { useDebouncedValue, useListParams } from '../../hooks/useListParams.js';
import { Async, Badge, Button, Card, EmptyState, Field, Modal, PageHeader } from '../../components/common/ui.jsx';
import { DataTable } from '../../components/common/DataTable.jsx';
import { useToast } from '../../components/common/Toast.jsx';
import { Icon } from '../../components/common/Icon.jsx';
import { NOTE_TONE, SUB_TONE, formatDate, formatDateTime, offsetLabel, statusText, toneIcon } from '../../utils/format.js';

const STATUSES = ['pending', 'trialing', 'grace_period', 'expired', 'suspended', 'cancelled', 'converted'];
const tone = (s) => SUB_TONE[s] ?? 'neutral';
const StatusBadge = ({ status }) => <Badge tone={tone(status)} icon={toneIcon(tone(status))}>{statusText(status)}</Badge>;

function Tile({ icon, label, value, hint }) {
  return <div className="stat"><div className="stat-head"><Icon name={icon} /><div className="label">{label}</div></div><div className="value">{value}</div>{hint && <small className="muted">{hint}</small>}</div>;
}

export function PlatformTrials() {
  const list = useListParams({ filters: ['status', 'planId', 'country', 'registeredFrom', 'registeredTo', 'expiresFrom', 'expiresTo'], defaults: { sort: 'registered', order: 'desc' } });
  const [search, setSearch] = useDebouncedValue(list.values.q, (q) => list.set({ q }));
  const summary = useAsync(() => api.trialSummary(), []);
  const state = useAsync(() => api.trials(list.query), [list.key]);
  const plans = useAsync(() => api.plans({ page: 1, pageSize: 100 }), []);
  const markets = useAsync(() => billing.markets(), []);
  const v = list.values;
  const filtered = !!(v.q || v.status || v.planId || v.country || v.registeredFrom || v.registeredTo || v.expiresFrom || v.expiresTo);
  return (
    <>
      <PageHeader icon="trial" title="Free trials" subtitle="Trials started without payment details. A trial ends unless the customer upgrades; nothing is charged automatically." />
      <Async state={summary}>{(s) => (
        <div className="stats">
          <Tile icon="trial" label="Total trial accounts" value={s.total} hint="trials started" />
          <Tile icon="success" label="Currently active" value={s.active} hint={s.grace ? `${s.grace} in grace period` : 'running now'} />
          <Tile icon="warning" label="Expiring soon" value={s.expiringSoon} hint={`within ${s.expiringWithinDays} days`} />
          <Tile icon="card" label="Converted" value={s.converted} hint="upgraded to a paid plan" />
          <Tile icon="error" label="Expired" value={s.expired} hint="ended without payment" />
          <Tile icon="reports" label="Conversion rate" value={s.conversionRatePercent == null ? '—' : `${s.conversionRatePercent}%`} hint="of trials that reached an outcome" />
        </div>
      )}</Async>
      <Card pad={false}>
        <div className="filters">
          <Field label={<><Icon name="search" /> Search</>} type="search" placeholder="Customer name or email" value={search} onChange={(e) => setSearch(e.target.value)} />
          <Field label="Trial status" as="select" value={v.status} onChange={(e) => list.set({ status: e.target.value })}><option value="">Any</option>{STATUSES.map((s) => <option key={s} value={s}>{statusText(s)}</option>)}</Field>
          <Field label="Plan" as="select" value={v.planId} onChange={(e) => list.set({ planId: e.target.value })}><option value="">All plans</option>{(plans.data?.items ?? []).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</Field>
          <Field label="Country" as="select" value={v.country} onChange={(e) => list.set({ country: e.target.value })}><option value="">All countries</option>{(markets.data?.markets ?? []).map((m) => <option key={m.countryCode} value={m.countryCode}>{m.name}</option>)}</Field>
          <Field label="Registered from" type="date" value={v.registeredFrom} onChange={(e) => list.set({ registeredFrom: e.target.value })} />
          <Field label="Registered to" type="date" value={v.registeredTo} onChange={(e) => list.set({ registeredTo: e.target.value })} />
          <Field label="Expires from" type="date" value={v.expiresFrom} onChange={(e) => list.set({ expiresFrom: e.target.value })} />
          <Field label="Expires to" type="date" value={v.expiresTo} onChange={(e) => list.set({ expiresTo: e.target.value })} />
        </div>
        <DataTable caption="Free trials" rows={state.data?.items} meta={state.data?.meta} loading={state.loading} error={state.error} onRetry={state.reload}
          onPage={list.setPage} onPageSize={list.setPageSize} sort={v.sort} order={v.order} onSort={list.setSort} filtered={filtered}
          empty={<EmptyState icon="trial" title="No trials found" text={filtered ? 'No trial matches these filters.' : 'Trials appear here once customers start one.'} />}
          columns={[
            { key: 'c', header: 'Customer', sortKey: 'customer', render: (t) => <><strong>{t.fullName}</strong><br /><small className="muted">{t.email}</small></> },
            { key: 'p', header: 'Trial plan', sortKey: 'plan', render: (t) => <>{t.trialPlan}{t.currentPlan !== t.trialPlan && <><br /><small className="muted">now {t.currentPlan}</small></>}</> },
            { key: 'co', header: 'Country', render: (t) => t.country ?? '—' },
            { key: 's', header: 'Status', sortKey: 'status', render: (t) => <StatusBadge status={t.status} /> },
            { key: 'st', header: 'Started', sortKey: 'started', render: (t) => (t.startedAt ? formatDate(t.startedAt) : '—') },
            { key: 'e', header: 'Expires', sortKey: 'ends', render: (t) => (t.endsAt ? <>{formatDate(t.endsAt)}{t.status === 'trialing' && <><br /><small className="muted">{t.remainingDays} day{t.remainingDays === 1 ? '' : 's'} left</small></>}</> : '—') },
            { key: 'd', header: 'Length', render: (t) => (t.trialDays ? `${t.trialDays} days${t.extendedDays ? ` (+${t.extendedDays})` : ''}` : '—') },
            { key: 'r', header: 'Registered', sortKey: 'registered', render: (t) => formatDate(t.registeredAt) },
            { key: 'a', header: '', render: (t) => <Link className="btn btn-secondary btn-sm" to={`/platform/billing/subscriptions/${t.id}`}><Icon name="view" />Open</Link> },
          ]} />
      </Card>
    </>
  );
}

// ============================================================================ one trial, on the subscription page
const ACTIONS = {
  extend: { title: 'Extend trial', label: 'Extend trial', icon: 'add', text: 'Adds days to the trial. An ended trial restarts from today and regains access. The reason is saved in the audit log.' },
  suspend: { title: 'Suspend trial', label: 'Suspend trial', icon: 'lock', danger: true, text: 'Stops access and reminders now. The customer cannot lift a suspension by paying. The reason is saved in the audit log.' },
  cancel: { title: 'Cancel trial', label: 'Cancel trial', icon: 'cancel', danger: true, text: 'Ends the trial. The customer cannot upgrade by paying unless you later allow it. Their data is kept. The reason is saved in the audit log.' },
  allow_upgrade: { title: 'Allow upgrade', label: 'Allow upgrade', icon: 'card', text: 'Lets this customer pay for a plan again. The free trial does not restart, and access returns only after payment. The reason is saved in the audit log.' },
  resume: { title: 'Resume trial', label: 'Resume trial', icon: 'retry', text: 'Lifts the suspension. The trial continues if time remains. The reason is saved in the audit log.' },
};

function ActionDialog({ kind, id, onClose, onDone }) {
  const toast = useToast();
  const meta = ACTIONS[kind];
  const [days, setDays] = useState('7');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const daysOk = kind !== 'extend' || (Number.isInteger(Number(days)) && Number(days) >= 1 && Number(days) <= 90);
  const ok = reason.trim().length >= 5 && daysOk;
  const submit = async (e) => {
    e.preventDefault();
    if (!ok) return;
    setBusy(true);
    try {
      if (kind === 'extend') await api.extendTrial(id, { days: Number(days), reason: reason.trim() });
      else await api.holdTrial(id, { action: kind, reason: reason.trim() });
      toast.success(`${meta.title}: done`);
      onDone();
    } catch (err) { toast.error(apiError(err).message); } finally { setBusy(false); }
  };
  return (
    <Modal title={meta.title} onClose={onClose}>
      <form className="stack" onSubmit={submit} noValidate>
        <p className="muted">{meta.text}</p>
        {kind === 'extend' && <Field label="Days to add" type="number" min="1" max="90" value={days} onChange={(e) => setDays(e.target.value)} error={daysOk ? '' : 'Use a whole number from 1 to 90'} />}
        <Field label="Reason (required)" as="textarea" rows={3} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} hint="At least 5 characters. Visible to other operators." />
        <div className="row form-actions">
          <Button type="submit" variant={meta.danger ? 'danger' : 'primary'} icon={meta.icon} loading={busy} disabled={!ok}>{meta.label}</Button>
          <Button type="button" variant="secondary" onClick={onClose}>Cancel</Button>
        </div>
      </form>
    </Modal>
  );
}

export function TrialAdminCard({ id, trial: t, onChanged }) {
  const toast = useToast();
  const [dialog, setDialog] = useState('');
  const [busy, setBusy] = useState(false);
  if (!t) return null;
  const canExtend = t.isTrial && t.storedStatus !== 'pending' && t.storedStatus !== 'cancelled' && !(t.storedStatus === 'suspended' && t.onHold);
  const retry = async () => {
    setBusy(true);
    try { const r = await api.retryTrialNotifications(id); toast.success(`${r.retried} reminder${r.retried === 1 ? '' : 's'} queued again`); onChanged(); } catch (e) { toast.error(apiError(e).message); } finally { setBusy(false); }
  };
  const failed = t.notifications.some((n) => n.status === 'failed');
  return (
    <>
      <Card icon="trial" title="Free trial" actions={t.isTrial ? <StatusBadge status={t.status} /> : <Badge tone="success" icon="success">Converted</Badge>}>
        <div className="stack">
          <dl className="kv">
            <dt>Length promised</dt><dd>{t.daysSnapshot} days{t.daysExtended ? ` (+${t.daysExtended} added by an operator)` : ''}</dd>
            <dt>Started</dt><dd>{t.startedAt ? formatDateTime(t.startedAt) : 'Not started (waiting for email verification)'}</dd>
            <dt>Ends</dt><dd>{t.endsAt ? formatDateTime(t.endsAt) : '—'}{t.isTrial && t.status === 'trialing' ? ` · ${t.remainingDays} day${t.remainingDays === 1 ? '' : 's'} left` : ''}</dd>
            <dt>Converted</dt><dd>{t.convertedAt ? `${formatDateTime(t.convertedAt)} · paid term ${formatDate(t.paidStartedAt)} to ${formatDate(t.paidEndsAt)}` : 'No'}</dd>
            {t.onHold && <><dt>On hold</dt><dd>{t.holdReason ?? 'Yes'}</dd></>}
            <dt>Plan limits at sign-up</dt><dd><small className="muted">{t.entitlements ? JSON.stringify(t.entitlements.limits) : '—'}</small></dd>
          </dl>
          {t.isTrial && (
            <div className="row">
              {canExtend && <Button variant="secondary" icon="add" onClick={() => setDialog('extend')}>Extend trial</Button>}
              {t.storedStatus === 'suspended' && t.onHold && <Button variant="secondary" icon="retry" onClick={() => setDialog('resume')}>Resume trial</Button>}
              {['trialing', 'grace_period', 'expired'].includes(t.storedStatus) && <Button variant="secondary" icon="lock" onClick={() => setDialog('suspend')}>Suspend</Button>}
              {t.storedStatus === 'cancelled' && t.onHold && <Button variant="secondary" icon="card" onClick={() => setDialog('allow_upgrade')}>Allow upgrade</Button>}
              {t.storedStatus !== 'cancelled' && <Button variant="secondary" icon="cancel" onClick={() => setDialog('cancel')}>Cancel trial</Button>}
            </div>
          )}
        </div>
      </Card>
      <Card icon="history" title="Extensions" pad={false}>
        <DataTable caption="Trial extensions" showId={false} rows={t.extensions} rowKey="id" empty={<EmptyState icon="history" title="No extensions" />} columns={[
          { key: 'w', header: 'When', render: (e) => formatDateTime(e.createdAt) }, { key: 'o', header: 'Operator', render: (e) => e.operator },
          { key: 'd', header: 'Days', render: (e) => `+${e.days}` }, { key: 'n', header: 'New end', render: (e) => formatDate(e.newEnd) }, { key: 'r', header: 'Reason', render: (e) => e.reason },
        ]} />
      </Card>
      <Card icon="notifications" title="Reminder history" actions={failed ? <Button size="sm" variant="secondary" icon="retry" loading={busy} onClick={retry}>Retry failed</Button> : null} pad={false}>
        <DataTable caption="Trial reminders" showId={false} rows={t.notifications} rowKey="id" empty={<EmptyState icon="notifications" title="No reminders planned" />} columns={[
          { key: 'k', header: 'Reminder', render: (n) => (n.kind === 'converted' ? 'Upgrade confirmation' : n.kind === 'on_expiry' ? 'On the expiry date' : offsetLabel(n.kind === 'after_expiry' ? -n.daysOffset : n.daysOffset)) },
          { key: 'c', header: 'Channel', render: (n) => ({ email: 'Email', in_app: 'In-app', push: 'Browser alert' }[n.channel]) }, { key: 'r', header: 'Recipient', render: (n) => n.recipient },
          { key: 'sc', header: 'Scheduled', render: (n) => formatDateTime(n.scheduledFor) }, { key: 'se', header: 'Sent', render: (n) => (n.sentAt ? formatDateTime(n.sentAt) : '—') },
          { key: 's', header: 'Status', render: (n) => <Badge tone={NOTE_TONE[n.status]}>{statusText(n.status)}</Badge> },
          { key: 'e', header: 'Note', render: (n) => (n.error ? <small className="muted">{n.error}</small> : '—') },
        ]} />
      </Card>
      {dialog && <ActionDialog kind={dialog} id={id} onClose={() => setDialog('')} onDone={() => { setDialog(''); onChanged(); }} />}
    </>
  );
}
