import { diffDays } from './dates.js';

/**
 * Date-derived condition, independent of the persisted lifecycle status.
 * `renewedThroughDate` is the end of the newest completed period, if any.
 */
export function expiryCondition({ status, expiryDate, today, hasCompletedCurrent = false }) {
  if (status !== 'active') return null;
  if (hasCompletedCurrent) return 'renewed';
  const days = diffDays(expiryDate, today);
  if (days < 0) return 'expired';
  if (days === 0) return 'due_today';
  return 'upcoming';
}

/** Reminder dates (date strings) for a period end, given rule offsets. */
export function reminderDates(expiryDate, daysBeforeList, addDaysFn) {
  return [...new Set(daysBeforeList)].sort((a, b) => b - a).map((d) => ({ days: d, date: addDaysFn(expiryDate, -d) }));
}
