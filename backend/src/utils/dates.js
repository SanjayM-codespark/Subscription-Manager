// Date-only arithmetic on 'YYYY-MM-DD' strings. Never uses millisecond offsets for months/years.

const parse = (s) => { const [y, m, d] = s.split('-').map(Number); return { y, m, d }; };
const pad = (n, w = 2) => String(n).padStart(w, '0');
const fmt = (y, m, d) => `${pad(y, 4)}-${pad(m)}-${pad(d)}`;
const daysInMonth = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();

/**
 * Month-end policy: adding N months keeps the day-of-month when possible,
 * otherwise clamps to the last day of the target month (Jan 31 + 1 month = Feb 28/29).
 */
export function addMonths(dateStr, months) {
  const { y, m, d } = parse(dateStr);
  const total = y * 12 + (m - 1) + months;
  const ny = Math.floor(total / 12);
  const nm = (total % 12) + 1;
  return fmt(ny, nm, Math.min(d, daysInMonth(ny, nm)));
}

export function addDays(dateStr, days) {
  const { y, m, d } = parse(dateStr);
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return fmt(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
}

export function diffDays(a, b) {
  const pa = parse(a), pb = parse(b);
  return Math.round((Date.UTC(pa.y, pa.m - 1, pa.d) - Date.UTC(pb.y, pb.m - 1, pb.d)) / 86400000);
}

/** Today's calendar date in an IANA timezone. */
export function todayIn(timezone, now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  return parts; // en-CA yields YYYY-MM-DD
}

export const isValidTimezone = (tz) => { try { new Intl.DateTimeFormat('en', { timeZone: tz }); return true; } catch { return false; } };

const FREQ_MONTHS = { monthly: 1, quarterly: 3, semi_annual: 6, yearly: 12 };

/** Months per period, or null for one-time items. */
export function intervalMonths(frequency, customMonths) {
  if (frequency === 'one_time') return null;
  if (frequency === 'custom') return customMonths;
  return FREQ_MONTHS[frequency];
}

/**
 * Next period after one ending on `prevEnd`: starts the day after, and ends the day before
 * the same anchor advanced by the interval. Returns null for one-time renewals.
 */
export function nextPeriod(prevEnd, frequency, customMonths) {
  const n = intervalMonths(frequency, customMonths);
  if (!n) return null;
  const start = addDays(prevEnd, 1);
  return { start, end: addDays(addMonths(start, n), -1) };
}
