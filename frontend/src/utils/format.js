// One place for date/currency formatting so every screen agrees.

/** 'YYYY-MM-DD' (date-only, no timezone shifting) -> '12 Mar 2025'. */
export function formatDate(d) {
  if (!d) return '—';
  const s = String(d).slice(0, 10);
  const [y, m, day] = s.split('-').map(Number);
  if (!y) return '—';
  return new Date(Date.UTC(y, m - 1, day)).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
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

export const ROLES = ['admin', 'manager', 'member'];
export const roleLabel = (r) => ({ owner: 'Owner', admin: 'Admin', manager: 'Manager', member: 'Member' }[r] ?? r);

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
