import { describe, it, expect, vi } from 'vitest';
import { clientPayments, subscriptionReminders } from '../api/index.js';
import { http } from '../api/client.js';

// these two routes send the rows in `data` and the paging in `meta`
const response = { data: { success: true, data: [{ id: 'p1' }], meta: { page: 1, total: 1 } } };

describe('list calls give the table its rows', () => {
  it.each([['client payments', () => clientPayments.list('w1', {})], ['reminder log', () => subscriptionReminders.log('w1', {})]])('%s', async (_, call) => {
    const get = vi.spyOn(http, 'get').mockResolvedValue(response);
    await expect(call()).resolves.toEqual({ items: [{ id: 'p1' }], meta: { page: 1, total: 1 } });
    get.mockRestore();
  });
});
