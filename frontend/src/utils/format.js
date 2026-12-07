// One place for date/currency formatting so every screen agrees.

/** 'YYYY-MM-DD' (date-only, no timezone shifting) -> '12 Mar 2025'. */
export function formatDate(d) {
  if (!d) return '—';
  const s = String(d).slice(0, 10);
  const [y, m, day] = s.split('-').map(Number);
  if (!y) return '—';
  return new Date(Date.UTC(y, m - 1, day)).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

/** A moment shown as a calendar day in the user's own timezone (the workspace setting), e.g. 15 December 2026. */
export function formatDayInZone(ts, timeZone) {
  if (!ts) return '—';
  const opts = { day: 'numeric', month: 'long', year: 'numeric' };
  try { return new Date(ts).toLocaleDateString('en-GB', { ...opts, timeZone: timeZone || undefined }); } catch { return new Date(ts).toLocaleDateString('en-GB', opts); }
}

export function formatDateTime(ts) {
  if (!ts) return '—';
  return new Date(ts).toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export function formatMoney(amount, currency) {
  if (amount === null || amount === undefined || amount === '') return '—';
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency: currency || 'USD' }).format(Number(amount));
  } catch {
    return `${amount} ${currency ?? ''}`.trim();
  }
}

export function formatMonth(ym) {
  const [y, m] = ym.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString(undefined, { month: 'short', year: '2-digit', timeZone: 'UTC' });
}

export const todayISO = (tz = 'UTC') => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

export const FREQUENCIES = [
  ['one_time', 'One-time'], ['monthly', 'Monthly'], ['quarterly', 'Quarterly'],
  ['semi_annual', 'Every 6 months'], ['yearly', 'Yearly'], ['custom', 'Custom interval'],
];
export const frequencyLabel = (f) => FREQUENCIES.find(([k]) => k === f)?.[1] ?? f;

export const METHODS = [
  ['bank_transfer', 'Bank transfer'], ['card', 'Credit / debit card'], ['cash', 'Cash'], ['upi', 'UPI'], ['other', 'Other'],
];
export const methodLabel = (m) => METHODS.find(([k]) => k === m)?.[1] ?? m;

// 'member' is the old role: it cannot be given to anyone, but people who still have it keep their access and its name.
export const ROLES = ['admin', 'manager', 'staff', 'accounts', 'technician', 'viewer'];
export const ROLE_RANK = { owner: 4, admin: 3, manager: 2, staff: 1, accounts: 1, technician: 1, viewer: 1, member: 1 };
export const roleLabel = (r) => ({ owner: 'Owner', admin: 'Admin', manager: 'Manager', staff: 'Staff', accounts: 'Accounts', technician: 'Technician', viewer: 'Viewer', member: 'Member (old role)' }[r] ?? r);

export const CONDITION = {
  upcoming: { label: 'Upcoming', tone: 'info', icon: 'deadline' },
  due_today: { label: 'Due today', tone: 'warn', icon: 'warning' },
  expired: { label: 'Expired', tone: 'danger', icon: 'error' },
  renewed: { label: 'Renewed', tone: 'success', icon: 'success' },
};
export const STATUS_TONE = { active: 'success', cancelled: 'neutral', archived: 'neutral', sent: 'success', failed: 'danger', pending: 'info', processing: 'info', skipped: 'neutral', cancelled_: 'neutral', completed: 'success', current: 'info', lapsed: 'danger', confirmed: 'success', voided: 'neutral', suspended: 'danger', deactivated: 'neutral' };

/** Icon concept for a status badge tone, so the same state looks the same on every page. */
export const toneIcon = (tone) => ({ success: 'success', danger: 'error', warn: 'warning', info: 'info' }[tone]);

export function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Dedupes a { currency, amount } list into display chunks, one per currency. */
export const moneyList = (list) => (list?.length ? list.map((m) => formatMoney(m.amount, m.currency)).join(' · ') : '—');

/** An amount held as integer minor units (paise, cents ...) shown with its currency, e.g. 39900 INR -> "₹399.00". */
export function formatMinor(minor, currency, exponent = 2) {
  if (minor === null || minor === undefined) return '—';
  try {
    return new Intl.NumberFormat('en', { style: 'currency', currency, minimumFractionDigits: exponent, maximumFractionDigits: exponent }).format(Number(minor) / 10 ** exponent);
  } catch {
    return `${(Number(minor) / 10 ** exponent).toFixed(exponent)} ${currency ?? ''}`.trim();
  }
}

export const intervalLabel = (i) => ({ month: 'per month', year: 'per year' }[i] ?? i);
export const intervalAdj = (i) => ({ month: 'Monthly', year: 'Yearly' }[i] ?? i);

export const SUB_TONE = { active: 'success', cancelled: 'warn', past_due: 'warn', grace_period: 'warn', expired: 'danger', suspended: 'danger', pending: 'info', payment_failed: 'danger', trialing: 'info', converted: 'success', none: 'neutral' };
export const TX_TONE = { paid: 'success', failed: 'danger', created: 'info', pending: 'info', authorized: 'info', cancelled: 'neutral', refunded: 'warn', partially_refunded: 'warn' };
export const statusText = (s) => String(s ?? '').replaceAll('_', ' ');

// ---- client-based renewals
export const SERVICE_STATUS = {
  active: { label: 'Active', tone: 'success', icon: 'success' },
  expiring_soon: { label: 'Expiring soon', tone: 'warn', icon: 'warning' },
  expired: { label: 'Expired', tone: 'danger', icon: 'error' },
  renewal_pending: { label: 'Renewal pending', tone: 'info', icon: 'deadline' },
  renewed: { label: 'Renewed', tone: 'success', icon: 'renew' },
  cancelled: { label: 'Cancelled', tone: 'neutral', icon: 'cancel' },
};
export const PERIODS = [['monthly', 'Monthly'], ['quarterly', 'Quarterly'], ['half_yearly', 'Half-yearly'], ['yearly', 'Yearly'], ['custom', 'Custom']];
export const periodLabel = (p) => PERIODS.find(([k]) => k === p)?.[1] ?? p;
export const CLIENT_METHODS = [['bank_transfer', 'Bank transfer'], ['upi', 'UPI'], ['cash', 'Cash'], ['cheque', 'Cheque'], ['other', 'Other']];
export const clientMethodLabel = (m) => CLIENT_METHODS.find(([k]) => k === m)?.[1] ?? m;
export const PAYMENT_STATUS = {
  paid: { label: 'Paid', tone: 'success' }, partially_paid: { label: 'Partially paid', tone: 'warn' }, pending: { label: 'Pending', tone: 'info' },
  failed: { label: 'Failed', tone: 'danger' }, refunded: { label: 'Refunded', tone: 'neutral' },
};
export const TERM_STATUS = { current: { label: 'Current', tone: 'info' }, renewed: { label: 'Renewed', tone: 'success' }, cancelled: { label: 'Cancelled', tone: 'neutral' } };
export const INVOICE_STATUS = {
  draft: { label: 'Draft', tone: 'neutral', icon: 'edit' }, issued: { label: 'Issued', tone: 'info', icon: 'send' },
  partially_paid: { label: 'Partially paid', tone: 'warn', icon: 'payments' }, paid: { label: 'Paid', tone: 'success', icon: 'success' },
  overdue: { label: 'Overdue', tone: 'danger', icon: 'error' }, cancelled: { label: 'Cancelled', tone: 'neutral', icon: 'cancel' },
};
export const INVOICE_TYPES = [['tax_invoice', 'Tax invoice'], ['invoice', 'Invoice'], ['proforma', 'Proforma invoice']];
export const INVOICE_METHODS = [['bank_transfer', 'Bank transfer'], ['duitnow', 'DuitNow'], ['fpx', 'FPX'], ['upi', 'UPI'], ['cash', 'Cash'], ['cheque', 'Cheque'], ['card', 'Card (outside this system)'], ['other', 'Other']];
export const NOTE_TONE = { sent: 'success', failed: 'danger', pending: 'info', processing: 'info', skipped: 'neutral', cancelled: 'neutral' };
/** "30 days before expiry" for a reminder offset (negative = after expiry). */
export const offsetLabel = (d) => (d === 0 ? 'On the expiry date' : d > 0 ? `${d} day${d === 1 ? '' : 's'} before expiry` : `${-d} day${d === -1 ? '' : 's'} after expiry`);
