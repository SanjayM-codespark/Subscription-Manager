import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Bar, BarChart, CartesianGrid, Cell, Legend, Line, LineChart, Pie, PieChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { reports, subscription as subscriptionApi } from '../../api/index.js';
import { TrialCard } from '../billing/TrialCard.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { Async, Badge, Card, EmptyState, Field, PageHeader } from '../../components/common/ui.jsx';
import { Icon } from '../../components/common/Icon.jsx';
import { formatDate, formatMoney, formatMonth, moneyList } from '../../utils/format.js';

const COLORS = ['#D71920', '#f59e0b', '#16a34a', '#7c3aed', '#0891b2', '#475569', '#65a30d', '#db2777'];

function Stat({ label, value, small, to, icon }) {
  const body = <><div className="stat-head">{icon && <Icon name={icon} />}<div className="label">{label}</div></div><div className={small ? 'value-sm' : 'value'}>{value}</div></>;
  return to ? <Link to={to} className="stat" style={{ color: 'inherit', textDecoration: 'none' }}>{body}</Link> : <div className="stat">{body}</div>;
}

function mergeMonths(a, b, keyA, keyB) {
  const m = new Map();
  for (const r of a) m.set(r.month, { month: r.month, [keyA]: r.count, [keyB]: 0 });
  for (const r of b) m.set(r.month, { ...(m.get(r.month) ?? { month: r.month, [keyA]: 0 }), [keyB]: r.count });
  return [...m.values()].sort((x, y) => x.month.localeCompare(y.month));
}

export function DashboardPage() {
  const { workspace } = useAuth();
  const state = useAsync(() => reports.dashboard(workspace.id), [workspace.id]);
  const sub = useAsync(() => subscriptionApi.me(), []);
  return (
    <>
      <PageHeader icon="dashboard" title="Dashboard" subtitle={workspace.type === 'personal' ? 'Your personal renewals' : workspace.name}
        actions={<Link to="/app/renewals/new" className="btn btn-primary"><Icon name="add" />Add renewal</Link>} />
      {sub.data?.subscription?.trial && <TrialCard subscription={sub.data.subscription} notices={sub.data.notices} onChanged={() => { sub.reload(); state.reload(); }} />}
      <Async state={state}>{(d) => <DashboardBody d={d} />}</Async>
    </>
  );
}

function DashboardBody({ d }) {
  const s = d.summary;
  const currencies = [...new Set(d.charts.monthlyCost.flatMap((m) => m.amounts.map((a) => a.currency)))];
  const [cur, setCur] = useState(currencies[0]);
  const active = currencies.includes(cur) ? cur : currencies[0];
  const costData = d.charts.monthlyCost.map((m) => ({ month: m.month, amount: Number(m.amounts.find((a) => a.currency === active)?.amount ?? 0) }));
  const rve = mergeMonths(d.charts.renewedVsExpired.renewed, d.charts.renewedVsExpired.expired, 'renewed', 'expired');

  return (
    <>
      <div className="stats">
        <Stat icon="renewals" label="Active renewals" value={s.activeRenewals} to="/app/renewals?status=active" />
        <Stat icon="deadline" label="Expiring in 7 days" value={s.expiring7} />
        <Stat icon="calendar" label="Expiring in 30 days" value={s.expiring30} />
        <Stat icon="warning" label="Expired" value={s.expired} to="/app/renewals?condition=expired" />
        <Stat icon="complete" label="Completed this month" value={s.completedThisMonth} />
        <Stat icon="payments" label="Upcoming cost (30 days, expected)" value={moneyList(s.upcomingCost)} small />
        <Stat icon="receipt" label="Payments recorded this month" value={moneyList(s.paymentsThisMonth)} small />
      </div>

      <div className="grid grid-2">
        <Card icon="calendar" title="Upcoming renewals by month">
          {d.charts.upcomingByMonth.length ? (
            <div className="chart-box"><ResponsiveContainer><BarChart data={d.charts.upcomingByMonth.map((r) => ({ ...r, label: formatMonth(r.month) }))}>
              <CartesianGrid strokeDasharray="3 3" vertical={false} /><XAxis dataKey="label" /><YAxis allowDecimals={false} /><Tooltip />
              <Bar dataKey="count" name="Renewals" fill={COLORS[0]} radius={[4, 4, 0, 0]} />
            </BarChart></ResponsiveContainer></div>
          ) : <EmptyState icon="calendar" title="Nothing upcoming" text="No active renewals expire in the next 12 months." />}
        </Card>
        <Card icon="categories" title="Renewals by category">
          {d.charts.byCategory.length ? (
            <div className="chart-box"><ResponsiveContainer><PieChart>
              <Pie data={d.charts.byCategory} dataKey="count" nameKey="category" innerRadius={50} outerRadius={85} paddingAngle={2}>
                {d.charts.byCategory.map((_, i) => <Cell key={i} fill={COLORS[i % COLORS.length]} />)}
              </Pie><Tooltip /><Legend />
            </PieChart></ResponsiveContainer></div>
          ) : <EmptyState icon="renewals" title="No renewals yet" />}
        </Card>
        <Card icon="payments" title="Monthly cost" actions={currencies.length > 1 && (
          <Field as="select" aria-label="Currency" value={active} onChange={(e) => setCur(e.target.value)}>{currencies.map((c) => <option key={c}>{c}</option>)}</Field>
        )}>
          {costData.length ? (
            <>
              <div className="chart-box"><ResponsiveContainer><LineChart data={costData.map((r) => ({ ...r, label: formatMonth(r.month) }))}>
                <CartesianGrid strokeDasharray="3 3" vertical={false} /><XAxis dataKey="label" /><YAxis /><Tooltip formatter={(v) => formatMoney(v, active)} />
                <Line type="monotone" dataKey="amount" name={`Recorded payments (${active})`} stroke={COLORS[2]} strokeWidth={2} dot />
              </LineChart></ResponsiveContainer></div>
              <p className="legend-note">{d.definitions.monthlyCost}. Shown in {active} only; currencies are never combined.</p>
            </>
          ) : <EmptyState icon="payments" title="No payments recorded" text="Recorded payments appear here by month." />}
        </Card>
        <Card icon="reports" title="Renewed vs expired (last 6 months)">
          {rve.length ? (
            <div className="chart-box"><ResponsiveContainer><BarChart data={rve.map((r) => ({ ...r, label: formatMonth(r.month) }))}>
              <CartesianGrid strokeDasharray="3 3" vertical={false} /><XAxis dataKey="label" /><YAxis allowDecimals={false} /><Tooltip /><Legend />
              <Bar dataKey="renewed" name="Renewed" fill={COLORS[2]} radius={[4, 4, 0, 0]} />
              <Bar dataKey="expired" name="Still expired" fill={COLORS[5]} radius={[4, 4, 0, 0]} />
            </BarChart></ResponsiveContainer></div>
          ) : <EmptyState icon="history" title="No history yet" />}
        </Card>
      </div>

      <div className="grid grid-2">
        <Card icon="deadline" title="Next upcoming">
          {d.lists.nextUpcoming.length ? <ul className="list">{d.lists.nextUpcoming.map((r) => (
            <li key={r.id}><Link to={`/app/renewals/${r.id}`}>{r.name}</Link><span className="muted">{formatDate(r.expiry_date)} · {formatMoney(r.expected_cost, r.currency)}</span></li>
          ))}</ul> : <p className="muted">Nothing upcoming.</p>}
        </Card>
        <Card icon="warning" title="Recently expired">
          {d.lists.recentlyExpired.length ? <ul className="list">{d.lists.recentlyExpired.map((r) => (
            <li key={r.id}><Link to={`/app/renewals/${r.id}`}>{r.name}</Link><Badge tone="danger">{formatDate(r.expiry_date)}</Badge></li>
          ))}</ul> : <p className="muted">No expired items.</p>}
        </Card>
        <Card icon="complete" title="Recently completed">
          {d.lists.recentlyCompleted.length ? <ul className="list">{d.lists.recentlyCompleted.map((r) => (
            <li key={r.id}><Link to={`/app/renewals/${r.renewal_id}`}>{r.name}</Link><span className="muted">ended {formatDate(r.period_end)}</span></li>
          ))}</ul> : <p className="muted">No completed renewals yet.</p>}
        </Card>
        <Card icon="receipt" title="Recent payments" actions={<Link to="/app/payments">All payments <Icon name="forward" /></Link>}>
          {d.lists.recentPayments.length ? <ul className="list">{d.lists.recentPayments.map((p) => (
            <li key={p.id}><Link to={`/app/renewals/${p.renewal_id}`}>{p.name}</Link><span className="muted">{formatMoney(p.amount, p.currency)} · {formatDate(p.payment_date)}</span></li>
          ))}</ul> : <p className="muted">No payments recorded.</p>}
        </Card>
        <Card icon="notifications" title="Recent notifications" className="span-all" actions={<Link to="/app/notifications">View all <Icon name="forward" /></Link>}>
          {d.lists.recentNotifications.length ? <ul className="list">{d.lists.recentNotifications.map((n) => (
            <li key={n.id}><span>{n.link ? <Link to={`/app${n.link}`}>{n.title}</Link> : n.title}</span><span className="muted">{formatDate(n.scheduled_for)}</span></li>
          ))}</ul> : <p className="muted">You're all caught up.</p>}
        </Card>
      </div>
    </>
  );
}
