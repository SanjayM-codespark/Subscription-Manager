import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addMonths, addDays, nextPeriod, diffDays, todayIn } from '../src/utils/dates.js';
import { expiryCondition, reminderDates } from '../src/utils/renewal-status.js';

test('month-end clamping', () => {
  assert.equal(addMonths('2025-01-31', 1), '2025-02-28');
  assert.equal(addMonths('2024-01-31', 1), '2024-02-29');
  assert.equal(addMonths('2025-03-31', -1), '2025-02-28');
  assert.equal(addMonths('2024-02-29', 12), '2025-02-28');
  assert.equal(addMonths('2025-11-15', 3), '2026-02-15');
});

test('addDays crosses month/year', () => {
  assert.equal(addDays('2025-12-31', 1), '2026-01-01');
  assert.equal(addDays('2024-03-01', -1), '2024-02-29');
});

test('nextPeriod yearly/monthly/one_time/custom', () => {
  assert.deepEqual(nextPeriod('2025-12-31', 'yearly'), { start: '2026-01-01', end: '2026-12-31' });
  assert.deepEqual(nextPeriod('2025-01-31', 'monthly'), { start: '2025-02-01', end: '2025-02-28' });
  assert.deepEqual(nextPeriod('2025-03-31', 'custom', 2), { start: '2025-04-01', end: '2025-05-31' });
  assert.equal(nextPeriod('2025-12-31', 'one_time'), null);
});

test('diffDays and todayIn honour timezone', () => {
  assert.equal(diffDays('2025-03-01', '2025-02-28'), 1);
  const instant = new Date('2025-06-01T20:00:00Z');
  assert.equal(todayIn('UTC', instant), '2025-06-01');
  assert.equal(todayIn('Asia/Kolkata', instant), '2025-06-02');
});

test('expiry condition', () => {
  const today = '2025-06-10';
  assert.equal(expiryCondition({ status: 'active', expiryDate: '2025-06-09', today }), 'expired');
  assert.equal(expiryCondition({ status: 'active', expiryDate: '2025-06-10', today }), 'due_today');
  assert.equal(expiryCondition({ status: 'active', expiryDate: '2025-06-11', today }), 'upcoming');
  assert.equal(expiryCondition({ status: 'cancelled', expiryDate: '2025-06-09', today }), null);
});

test('reminder dates', () => {
  const r = reminderDates('2025-06-30', [30, 7, 1, 0, 7], addDays);
  assert.deepEqual(r.map((x) => x.date), ['2025-05-31', '2025-06-23', '2025-06-29', '2025-06-30']);
});
