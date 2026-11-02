import { query } from '../../config/db.js';
import { addDays, addMonths, todayIn } from '../../utils/dates.js';
import { badRequest } from '../../utils/errors.js';
import { BASIC_REPORTS } from '../../services/entitlements.js';

const n = (v) => Number(v);

/** [{currency, amount}] grouped rows; amounts are decimal strings and never summed across currencies. */
const money = (rows, key = 'amount') => rows.map((r) => ({ currency: r.currency, amount: r[key] }));

/**
 * Server-side dashboard aggregation, scoped to one workspace.
 * Definitions: "expected cost" = renewals.expected_cost of open periods; "recorded payments" = confirmed payments;
 * every monetary figure is grouped by currency.
 */
export async function dashboard(ws, userId) {
  const today = todayIn(ws.timezone);
  const monthStart = `${today.slice(0, 7)}-01`;
  const nextMonth = addMonths(monthStart, 1);
  const in7 = addDays(today, 7);
  const in30 = addDays(today, 30);
  const w = ws.id;
  // open = active renewal whose current period has started (i.e. not already renewed ahead)
  const OPEN = `FROM renewals r JOIN renewal_periods cp ON cp.renewal_id = r.id AND cp.status = 'current'
     WHERE r.workspace_id = $1 AND r.status = 'active' AND cp.period_start <= $2::date`;

  const [counts, upcomingCost, completedMonth, paymentsMonth] = await Promise.all([
    query(
      `SELECT (SELECT count(*) FROM renewals WHERE workspace_id = $1 AND status = 'active') AS active,
              count(*) FILTER (WHERE r.expiry_date >= $2 AND r.expiry_date <= $3) AS exp7,
              count(*) FILTER (WHERE r.expiry_date >= $2 AND r.expiry_date <= $4) AS exp30,
              count(*) FILTER (WHERE r.expiry_date < $2) AS expired
         ${OPEN}`,
      [w, today, in7, in30],
    ),
    query(`SELECT r.currency, SUM(r.expected_cost) AS amount ${OPEN} AND r.expiry_date >= $3 AND r.expiry_date <= $4 GROUP BY r.currency ORDER BY r.currency`, [w, today, today, in30]),
    query(
      `SELECT count(*) AS c FROM renewal_periods WHERE workspace_id = $1 AND status = 'completed'
          AND (completed_at AT TIME ZONE $2)::date >= $3 AND (completed_at AT TIME ZONE $2)::date < $4`,
      [w, ws.timezone, monthStart, nextMonth],
    ),
    query(
      `SELECT currency, SUM(amount) AS amount FROM payments WHERE workspace_id = $1 AND status = 'confirmed'
          AND payment_date >= $2 AND payment_date < $3 GROUP BY currency ORDER BY currency`,
      [w, monthStart, nextMonth],
    ),
  ]);

  const [byMonth, byCategory, paidByMonth, renewedByMonth, expiredByMonth] = await Promise.all([
    query(
      `SELECT to_char(r.expiry_date, 'YYYY-MM') AS month, count(*) AS count FROM renewals r
         JOIN renewal_periods cp ON cp.renewal_id = r.id AND cp.status = 'current'
        WHERE r.workspace_id = $1 AND r.status = 'active' AND r.expiry_date >= $2 AND r.expiry_date < $3 GROUP BY 1 ORDER BY 1`,
      [w, today, addMonths(monthStart, 12)],
    ),
    query(
      `SELECT COALESCE(c.name, 'Uncategorised') AS category, count(*) AS count FROM renewals r
         LEFT JOIN categories c ON c.id = r.category_id WHERE r.workspace_id = $1 AND r.status = 'active' GROUP BY 1 ORDER BY 2 DESC, 1`,
      [w],
    ),
    query(
      `SELECT to_char(payment_date, 'YYYY-MM') AS month, currency, SUM(amount) AS amount FROM payments
        WHERE workspace_id = $1 AND status = 'confirmed' AND payment_date >= $2 GROUP BY 1, 2 ORDER BY 1, 2`,
      [w, addMonths(monthStart, -11)],
    ),
    query(
      `SELECT to_char(completed_at AT TIME ZONE $2, 'YYYY-MM') AS month, count(*) AS count FROM renewal_periods
        WHERE workspace_id = $1 AND status = 'completed' AND (completed_at AT TIME ZONE $2)::date >= $3 GROUP BY 1 ORDER BY 1`,
      [w, ws.timezone, addMonths(monthStart, -5)],
    ),
    query(
      `SELECT to_char(r.expiry_date, 'YYYY-MM') AS month, count(*) AS count ${OPEN} AND r.expiry_date < $2 AND r.expiry_date >= $3 GROUP BY 1 ORDER BY 1`,
      [w, today, addMonths(monthStart, -5)],
    ),
  ]);

  const [upcoming, expired, completed, payments, notes] = await Promise.all([
    query(`SELECT r.id, r.name, r.vendor, r.expiry_date, r.expected_cost, r.currency ${OPEN} AND r.expiry_date >= $2 ORDER BY r.expiry_date, r.name LIMIT 5`, [w, today]),
    query(`SELECT r.id, r.name, r.vendor, r.expiry_date, r.expected_cost, r.currency ${OPEN} AND r.expiry_date < $2 ORDER BY r.expiry_date DESC LIMIT 5`, [w, today]),
    query(
      `SELECT p.id, p.renewal_id, r.name, p.period_start, p.period_end, p.completed_at, p.cost, p.currency FROM renewal_periods p
         JOIN renewals r ON r.id = p.renewal_id WHERE p.workspace_id = $1 AND p.status = 'completed' ORDER BY p.completed_at DESC LIMIT 5`,
      [w],
    ),
    query(
      `SELECT p.id, p.renewal_id, r.name, p.amount, p.currency, p.payment_date, p.method FROM payments p
         JOIN renewals r ON r.id = p.renewal_id WHERE p.workspace_id = $1 AND p.status = 'confirmed' ORDER BY p.payment_date DESC, p.created_at DESC LIMIT 5`,
      [w],
    ),
    query(
      `SELECT id, title, body, link, kind, scheduled_for, read_at FROM notifications
        WHERE workspace_id = $1 AND user_id = $2 AND channel = 'in_app' AND status IN ('pending','processing','sent') AND scheduled_for <= now()
        ORDER BY scheduled_for DESC LIMIT 5`,
      [w, userId],
    ),
  ]);

  const c = counts.rows[0];
  const months = {};
  for (const r of paidByMonth.rows) (months[r.month] ??= []).push({ currency: r.currency, amount: r.amount });
  return {
    asOf: today,
    timezone: ws.timezone,
    definitions: {
      upcomingCost: 'Expected cost of open periods expiring in the next 30 days',
      paymentsThisMonth: 'Confirmed payments recorded with a payment date in the current month',
      monthlyCost: 'Confirmed payments recorded, by payment month',
    },
    summary: {
      activeRenewals: n(c.active), expiring7: n(c.exp7), expiring30: n(c.exp30), expired: n(c.expired),
      completedThisMonth: n(completedMonth.rows[0].c),
      upcomingCost: money(upcomingCost.rows), paymentsThisMonth: money(paymentsMonth.rows),
    },
    charts: {
      upcomingByMonth: byMonth.rows.map((r) => ({ month: r.month, count: n(r.count) })),
      byCategory: byCategory.rows.map((r) => ({ category: r.category, count: n(r.count) })),
      monthlyCost: Object.entries(months).map(([month, amounts]) => ({ month, amounts })),
      renewedVsExpired: {
        renewed: renewedByMonth.rows.map((r) => ({ month: r.month, count: n(r.count) })),
        expired: expiredByMonth.rows.map((r) => ({ month: r.month, count: n(r.count) })),
      },
    },
    lists: {
      nextUpcoming: upcoming.rows, recentlyExpired: expired.rows, recentlyCompleted: completed.rows,
      recentPayments: payments.rows, recentNotifications: notes.rows,
    },
  };
}

// --------------------------------------------------------------------- reports
export const REPORTS = {
  upcoming: {
    title: 'Upcoming renewals',
    columns: ['Name', 'Vendor', 'Category', 'Assigned to', 'Expiry date', 'Days left', 'Expected cost', 'Currency', 'Auto-renew'],
    build: (f, today) => ({
      sql: `SELECT r.name, r.vendor, c.name AS category, u.full_name AS assigned, r.expiry_date, (r.expiry_date - $2::date) AS days_left,
                   r.expected_cost, r.currency, r.auto_renew
              FROM renewals r JOIN renewal_periods cp ON cp.renewal_id = r.id AND cp.status = 'current'
              LEFT JOIN categories c ON c.id = r.category_id LEFT JOIN users u ON u.id = r.assigned_user_id
             WHERE r.workspace_id = $1 AND r.status = 'active' AND r.expiry_date >= $2 AND cp.period_start <= $2::date`,
      params: [f.workspaceId, today], dateCol: 'r.expiry_date', cat: 'r.category_id', assigned: 'r.assigned_user_id', cur: 'r.currency', status: null,
      order: 'r.expiry_date, r.name',
    }),
  },
  expired: {
    title: 'Expired renewals',
    columns: ['Name', 'Vendor', 'Category', 'Assigned to', 'Expiry date', 'Days overdue', 'Expected cost', 'Currency'],
    build: (f, today) => ({
      sql: `SELECT r.name, r.vendor, c.name AS category, u.full_name AS assigned, r.expiry_date, ($2::date - r.expiry_date) AS days_overdue,
                   r.expected_cost, r.currency
              FROM renewals r JOIN renewal_periods cp ON cp.renewal_id = r.id AND cp.status = 'current'
              LEFT JOIN categories c ON c.id = r.category_id LEFT JOIN users u ON u.id = r.assigned_user_id
             WHERE r.workspace_id = $1 AND r.status = 'active' AND r.expiry_date < $2 AND cp.period_start <= $2::date`,
      params: [f.workspaceId, today], dateCol: 'r.expiry_date', cat: 'r.category_id', assigned: 'r.assigned_user_id', cur: 'r.currency', status: null,
      order: 'r.expiry_date DESC',
    }),
  },
  history: {
    title: 'Renewal history',
    statuses: ['current', 'completed', 'lapsed', 'cancelled'], // period status
    columns: ['Renewal', 'Category', 'Period start', 'Period end', 'Period status', 'Cost', 'Currency', 'Paid', 'Completed at'],
    build: (f) => ({
      sql: `SELECT r.name, c.name AS category, p.period_start, p.period_end, p.status, p.cost, p.currency,
                   COALESCE((SELECT SUM(pay.amount) FROM payments pay WHERE pay.renewal_period_id = p.id AND pay.status = 'confirmed'), 0) AS paid,
                   p.completed_at
              FROM renewal_periods p JOIN renewals r ON r.id = p.renewal_id LEFT JOIN categories c ON c.id = r.category_id
             WHERE p.workspace_id = $1`,
      params: [f.workspaceId], dateCol: 'p.period_end', cat: 'r.category_id', assigned: 'r.assigned_user_id', cur: 'p.currency', status: 'p.status',
      order: 'p.period_end DESC, r.name',
    }),
  },
  'payments-monthly': {
    title: 'Monthly payments',
    columns: ['Month', 'Currency', 'Payments', 'Total'],
    build: (f) => ({
      sql: `SELECT to_char(p.payment_date, 'YYYY-MM') AS month, p.currency, count(*) AS payments, SUM(p.amount) AS total
              FROM payments p JOIN renewals r ON r.id = p.renewal_id WHERE p.workspace_id = $1 AND p.status = 'confirmed'`,
      params: [f.workspaceId], dateCol: 'p.payment_date', cat: 'r.category_id', assigned: 'r.assigned_user_id', cur: 'p.currency', status: null,
      group: 'GROUP BY 1, 2', order: '1 DESC, 2',
    }),
  },
  'cost-by-category': {
    title: 'Cost by category',
    statuses: ['active', 'cancelled', 'archived'], // renewal status
    columns: ['Category', 'Currency', 'Renewals', 'Expected cost', 'Paid'],
    build: (f) => ({
      sql: `SELECT COALESCE(c.name, 'Uncategorised') AS category, r.currency, count(*) AS renewals, SUM(r.expected_cost) AS expected,
                   COALESCE(SUM((SELECT SUM(pay.amount) FROM payments pay WHERE pay.renewal_id = r.id AND pay.status = 'confirmed')), 0) AS paid
              FROM renewals r LEFT JOIN categories c ON c.id = r.category_id WHERE r.workspace_id = $1`,
      params: [f.workspaceId], dateCol: 'r.expiry_date', cat: 'r.category_id', assigned: 'r.assigned_user_id', cur: 'r.currency', status: 'r.status',
      group: 'GROUP BY 1, 2', order: '1, 2',
    }),
  },
  completions: {
    title: 'Renewal completions',
    columns: ['Renewal', 'Category', 'Period end', 'Completed at', 'Cost', 'Currency', 'Completed on time'],
    build: (f, today, tz) => ({
      sql: `SELECT r.name, c.name AS category, p.period_end, p.completed_at, p.cost, p.currency,
                   ((p.completed_at AT TIME ZONE '${tz.replace(/'/g, '')}')::date <= p.period_end) AS on_time
              FROM renewal_periods p JOIN renewals r ON r.id = p.renewal_id LEFT JOIN categories c ON c.id = r.category_id
             WHERE p.workspace_id = $1 AND p.status = 'completed'`,
      params: [f.workspaceId], dateCol: 'p.period_end', cat: 'r.category_id', assigned: 'r.assigned_user_id', cur: 'p.currency', status: null,
      order: 'p.completed_at DESC',
    }),
  },
  'employee-assignments': {
    title: 'Employee assignments',
    columns: ['Employee', 'Email', 'Active renewals', 'Expired', 'Expiring in 30 days'],
    companyOnly: true,
    noDateRange: true,
    build: (f, today) => ({
      sql: `SELECT COALESCE(u.full_name, 'Unassigned') AS employee, u.email,
                   count(*) AS renewals,
                   count(*) FILTER (WHERE r.expiry_date < $2) AS expired,
                   count(*) FILTER (WHERE r.expiry_date >= $2 AND r.expiry_date <= $2::date + 30) AS soon
              FROM renewals r LEFT JOIN users u ON u.id = r.assigned_user_id WHERE r.workspace_id = $1 AND r.status = 'active'`,
      params: [f.workspaceId, today], dateCol: null, cat: 'r.category_id', assigned: 'r.assigned_user_id', cur: 'r.currency', status: null,
      group: 'GROUP BY 1, 2', order: '1',
    }),
  },
};

/** What the UI may offer for each report, so it never shows a filter that would do nothing. */
export function reportCatalog(ws) {
  return Object.entries(REPORTS)
    .filter(([, d]) => !d.companyOnly || ws.type === 'company')
    .map(([type, d]) => ({
      type, title: d.title,
      locked: !BASIC_REPORTS.has(type) && !ws.entitlements.features.advancedReports,
      filters: { dateRange: !d.noDateRange, category: true, currency: true, assignee: ws.type === 'company', status: d.statuses ?? null },
    }));
}

/** Currencies actually used in the workspace (renewals and payments), for the currency filter. */
async function workspaceCurrencies(workspaceId) {
  const { rows } = await query(
    `SELECT currency FROM renewals WHERE workspace_id = $1 UNION SELECT currency FROM payments WHERE workspace_id = $1 ORDER BY 1`,
    [workspaceId],
  );
  return rows.map((r) => r.currency);
}

export async function runReport(ws, type, f) {
  const def = REPORTS[type];
  if (!def) throw badRequest('Unknown report');
  if (def.companyOnly && ws.type !== 'company') throw badRequest('This report is only available in company workspaces');
  // refuse filters that this report cannot honour instead of quietly ignoring them
  if (f.status && !def.statuses) throw badRequest(`The "${def.title}" report cannot be filtered by status`);
  if (f.status && !def.statuses.includes(f.status)) throw badRequest(`Status for "${def.title}" must be one of: ${def.statuses.join(', ')}`);
  if ((f.from || f.to) && def.noDateRange) throw badRequest(`The "${def.title}" report cannot be filtered by date`);
  if (f.from && f.to && f.from > f.to) throw badRequest('"From" date must not be after "To" date');
  const today = todayIn(ws.timezone);
  const b = def.build({ workspaceId: ws.id }, today, ws.timezone);
  const params = [...b.params];
  const add = (sql, v) => { params.push(v); return ` AND ${sql.replace('?', `$${params.length}`)}`; };
  let sql = b.sql;
  if (b.dateCol && f.from) sql += add(`${b.dateCol} >= ?`, f.from);
  if (b.dateCol && f.to) sql += add(`${b.dateCol} <= ?`, f.to);
  if (f.categoryId) sql += add(`${b.cat} = ?`, f.categoryId);
  if (f.assignedUserId) sql += add(`${b.assigned} = ?`, f.assignedUserId);
  if (f.currency) sql += add(`${b.cur} = ?`, f.currency);
  if (f.status && b.status) sql += add(`${b.status} = ?`, f.status);
  sql += ` ${b.group ?? ''} ORDER BY ${b.order} LIMIT 10000`;
  const { rows, fields } = await query({ text: sql, rowMode: 'array' }, params);
  void fields;
  return { type, title: def.title, columns: def.columns, rows, currencies: await workspaceCurrencies(ws.id), generatedAt: new Date().toISOString() };
}

/** Neutralises spreadsheet formulas: cells starting with = + - @ tab or CR are prefixed with a quote. */
export function csvCell(v) {
  if (v === null || v === undefined) return '';
  let s = v instanceof Date ? v.toISOString() : typeof v === 'boolean' ? (v ? 'yes' : 'no') : String(v);
  if (/^[=+\-@\t\r]/.test(s) && !(typeof v === 'number') && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv({ columns, rows }) {
  return `﻿${[columns.map(csvCell).join(','), ...rows.map((r) => r.map(csvCell).join(','))].join('\r\n')}\r\n`;
}
