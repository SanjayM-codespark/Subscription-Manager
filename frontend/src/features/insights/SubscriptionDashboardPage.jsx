import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { subscriptionDashboard } from '../../api/index.js';
import { useAsync } from '../../hooks/useAsync.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { Async, Badge, Button, Card, EmptyState, PageHeader } from '../../components/common/ui.jsx';
import { Icon } from '../../components/common/Icon.jsx';
import { formatDate, formatMoney, formatMonth } from '../../utils/format.js';

const MAIL = { pending: ['Waiting', 'info'], processing: ['Sending', 'info'], sent: ['Sent', 'success'], failed: ['Failed', 'danger'] };
const compact = (v) => new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 }).format(v);

function Figure({ label, value, note, icon, to }) {
  const body = (
    <>
      <div className="stat-head"><Icon name={icon} /><div className="label">{label}</div></div>
      <div className="value">{value}</div>
      {note && <div className="muted">{note}</div>}
    </>
  );
  return to ? <Link to={to} className="stat" style={{ color: 'inherit', textDecoration: 'none' }}>{body}</Link> : <div className="stat">{body}</div>;
}

/** One series, one colour, with the same numbers available as a table. */
export function BarCard({ title, icon, rows, name, format, tick, empty, note }) {
  const [table, setTable] = useState(false);
  const any = rows.some((r) => r.value > 0);
  return (
    <Card icon={icon} title={title} actions={any && <Button size="sm" variant="secondary" onClick={() => setTable(!table)} aria-label={`${table ? 'Chart' : 'Table'} view of ${title}`}>{table ? 'Chart' : 'Table'}</Button>}>
      {!any && <EmptyState icon={icon} title={empty} />}
      {any && table && (
        <table className="table">
          <caption className="sr-only">{title}</caption>
          <thead><tr><th>Period</th><th className="num">{name}</th></tr></thead>
          <tbody>{rows.map((r) => <tr key={r.label}><td>{r.label}</td><td className="num">{format(r.value)}</td></tr>)}</tbody>
        </table>
      )}
      {any && !table && (
        <div className="chart-box"><ResponsiveContainer><BarChart data={rows} barCategoryGap="30%">
          <CartesianGrid vertical={false} stroke="var(--border)" />
          <XAxis dataKey="label" tickLine={false} stroke="var(--muted)" fontSize={12} />
          <YAxis allowDecimals={false} tickFormatter={tick} tickLine={false} axisLine={false} stroke="var(--muted)" fontSize={12} width={48} />
          <Tooltip formatter={(v) => format(v)} cursor={{ fill: 'var(--border)', opacity: 0.35 }} contentStyle={{ background: 'var(--surface)', border: '1px solid var(--border)', color: 'var(--text)' }} itemStyle={{ color: 'var(--text)' }} />
          <Bar dataKey="value" name={name} fill="var(--chart-1)" maxBarSize={24} radius={[4, 4, 0, 0]} />
        </BarChart></ResponsiveContainer></div>
      )}
      {note && <p className="legend-note">{note}</p>}
    </Card>
  );
}

function ListCard({ title, icon, data, empty, children }) {
  return (
    <Card icon={icon} title={`${title} (${data.count})`}>
      {data.count === 0 ? <p className="muted">{empty}</p> : <ul className="list">{data.items.map(children)}</ul>}
      {data.count > data.items.length && <p className="legend-note">Showing {data.items.length} of {data.count}.</p>}
    </Card>
  );
}

export function SubscriptionDashboardPage() {
  const { workspace } = useAuth();
  const state = useAsync(() => subscriptionDashboard.get(workspace.id), [workspace.id]);
  return (
    <>
      <PageHeader icon="dashboard" title="Subscription Dashboard" subtitle="Renewals, money due and money received" />
      <Async state={state}>{(d) => <Body d={d} />}</Async>
    </>
  );
}

function Body({ d }) {
  const f = d.figures;
  const money = (v) => formatMoney(v, d.currency);
  const month = (rows) => rows.map((r) => ({ label: formatMonth(r.month), value: Number(r.amount) }));
  const subscriptionLine = (s) => (
    <li key={s.id}>
      <span><Link to={`/app/business/subscriptions/${s.id}`}>{s.clientName}</Link><div className="muted">{s.serviceName} · {formatDate(s.expiryDate)}</div></span>
      <span>{s.autoRenew && <Badge tone="info">Auto-renew</Badge>} {formatMoney(s.amount, s.currency)}</span>
    </li>
  );
  const mailLine = (m) => (
    <li key={m.id}>
      <span>{m.subject}<div className="muted">{m.clientName} · {m.recipient}</div>{m.status === 'failed' && m.error && <div className="muted">{m.error}</div>}</span>
      <Badge tone={MAIL[m.status]?.[1] ?? 'neutral'}>{MAIL[m.status]?.[0] ?? m.status}</Badge>
    </li>
  );
  return (
    <>
      {d.otherCurrencies.length > 0 && <p className="muted">Money is shown in {d.currency} only. Amounts in {d.otherCurrencies.join(', ')} are not included.</p>}
      <div className="stats">
        <Figure icon="renew" label="Active subscriptions" value={f.activeSubscriptions} note={f.startingLater > 0 ? `${f.startingLater} more start later` : null} to="/app/business/subscriptions" />
        <Figure icon="deadline" label="Expiring in 30 days" value={f.expiringSoon} note="Not yet renewed" />
        <Figure icon="calendar" label="Receivable this month" value={money(f.receivableThisMonth.outstanding)} note={`Due ${money(f.receivableThisMonth.due)}, paid ${money(f.receivableThisMonth.collected)}`} />
        <Figure icon="receipt" label="Collected this month" value={money(f.collectedThisMonth)} note="Money received" to="/app/business/client-payments" />
        <Figure icon="warning" label="Overdue" value={money(f.overdue.amount)} note={`${f.overdue.count} invoice${f.overdue.count === 1 ? '' : 's'}`} to="/app/business/invoices" />
        <Figure icon="invoice" label="Due but not invoiced" value={money(f.dueNotInvoiced.amount)} note={`${f.dueNotInvoiced.count} billing period${f.dueNotInvoiced.count === 1 ? '' : 's'}`} />
        <Figure icon="repeat" label="Monthly recurring revenue" value={money(f.mrr)} note={`${money(f.arr)} a year, without tax`} />
      </div>

      <div className="grid grid-2">
        <BarCard icon="calendar" title="Receivable forecast, next 12 months" rows={month(d.forecast)} name={`Still to receive (${d.currency})`} format={money} tick={compact}
          empty="Nothing to receive" note="Unpaid billing periods by due month. Renewals not made yet are not included." />
        <BarCard icon="receipt" title="Collections, last 12 months" rows={month(d.collections)} name={`Received (${d.currency})`} format={money} tick={compact} empty="No payments yet" />
        <BarCard icon="renew" title="Renewals due, next 8 weeks" name="Subscriptions expiring" format={(v) => String(v)} tick={(v) => v} empty="Nothing expires in the next 8 weeks"
          rows={d.renewalWeeks.map((w) => ({ label: formatDate(w.from).replace(/,? \d{4}$/, ''), value: w.count }))} note="Each bar is seven days, starting on the date shown." />
        <ListCard icon="warning" title="Overdue invoices" data={d.overdueInvoices} empty="No overdue invoices.">
          {(i) => (
            <li key={i.id}>
              <span><Link to={`/app/business/invoices/${i.id}`}>{i.number}</Link> {i.clientName}<div className="muted">{i.daysOverdue} day{i.daysOverdue === 1 ? '' : 's'} overdue</div></span>
              <strong>{money(i.balance)}</strong>
            </li>
          )}
        </ListCard>
        <ListCard icon="deadline" title="Expiring in 30 days" data={d.expiringSoon} empty="Nothing is expiring.">{subscriptionLine}</ListCard>
        <ListCard icon="warning" title="Recently expired" data={d.recentlyExpired} empty="Nothing expired in the last 30 days.">{subscriptionLine}</ListCard>
        <ListCard icon="email" title="Emails today" data={d.emailsToday} empty="No emails waiting or sent today.">{mailLine}</ListCard>
        <ListCard icon="warning" title="Failed emails, last 30 days" data={d.failedEmails} empty="No failed emails.">{mailLine}</ListCard>
      </div>
    </>
  );
}
