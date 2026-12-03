import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

let unread = 0;
const list = vi.fn();
const read = vi.fn();
const readAll = vi.fn();
vi.mock('../api/index.js', () => ({
  notifications: {
    list: (...a) => list(...a), read: (...a) => read(...a), readAll: (...a) => readAll(...a),
  },
}));
vi.mock('../components/common/Toast.jsx', () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn() }) }));

const { Bell } = await import('../layouts/Bell.jsx');
const { NotificationsPage } = await import('../features/notifications/NotificationsPage.jsx');
const { notifyNotificationsChanged } = await import('../utils/notificationEvents.js');

const item = (id, readAt = null) => ({ id, number: id, title: `Notice ${id}`, body: 'body', link: null, readAt, scheduledFor: '2026-10-28T06:30:00Z' });
let rows;
const meta = (n) => ({ page: 1, pageSize: 10, total: n, totalPages: 1, hasNextPage: false, hasPreviousPage: false });
const label = () => screen.getByRole('link', { name: /^notifications/i }).getAttribute('aria-label');

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  unread = 0; rows = [];
  list.mockImplementation(async (p) => ({ items: p?.pageSize === 1 ? [] : rows, unreadCount: unread, meta: meta(rows.length) }));
  read.mockImplementation(async (id) => { const r = rows.find((x) => x.id === id); if (r) { r.readAt = 'now'; unread = rows.filter((x) => !x.readAt).length; } return { read: true }; });
  readAll.mockImplementation(async () => { rows.forEach((r) => { r.readAt = 'now'; }); unread = 0; return { done: true }; });
});
afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });

describe('the notification badge keeps itself up to date', () => {
  it('picks up new notifications on its own every 20 seconds, without a page change', async () => {
    render(<MemoryRouter><Bell /></MemoryRouter>);
    await waitFor(() => expect(list).toHaveBeenCalledTimes(1));
    expect(label()).toBe('Notifications');
    unread = 2; // something arrives on the server
    await act(async () => { await vi.advanceTimersByTimeAsync(20500); });
    await waitFor(() => expect(label()).toBe('Notifications, 2 unread'));
    expect(screen.getByText('2')).toBeInTheDocument();
  });

  it('updates at once when a browser alert arrives or something is marked read (the app-wide signal)', async () => {
    unread = 1;
    render(<MemoryRouter><Bell /></MemoryRouter>);
    await waitFor(() => expect(label()).toBe('Notifications, 1 unread'));
    unread = 4;
    await act(async () => { notifyNotificationsChanged(); });
    await waitFor(() => expect(label()).toBe('Notifications, 4 unread'));
    unread = 0;
    await act(async () => { notifyNotificationsChanged(); });
    await waitFor(() => expect(label()).toBe('Notifications'));
  });

  it('recounts when the tab comes back into view', async () => {
    render(<MemoryRouter><Bell /></MemoryRouter>);
    await waitFor(() => expect(list).toHaveBeenCalled());
    unread = 3;
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(label()).toBe('Notifications, 3 unread'));
  });

  it('marking one as read, or all as read, on the Notifications page lowers the badge without a refresh', async () => {
    rows = [item(1), item(2), item(3)]; unread = 3;
    render(<MemoryRouter><Bell /><NotificationsPage /></MemoryRouter>);
    await waitFor(() => expect(label()).toBe('Notifications, 3 unread'));
    await userEvent.click((await screen.findAllByRole('button', { name: /^mark read$/i }))[0]);
    await waitFor(() => expect(label()).toBe('Notifications, 2 unread'));
    expect(await screen.findAllByRole('button', { name: /^mark read$/i })).toHaveLength(2); // the list updated as well
    await userEvent.click(screen.getByRole('button', { name: /mark all read/i }));
    await waitFor(() => expect(label()).toBe('Notifications'));
    await waitFor(() => expect(screen.queryAllByRole('button', { name: /^mark read$/i })).toHaveLength(0));
  });

  it('a new notification appears in the open Notifications list by itself', async () => {
    rows = [item(1)]; unread = 1;
    render(<MemoryRouter><Bell /><NotificationsPage /></MemoryRouter>);
    expect(await screen.findByText('Notice 1')).toBeInTheDocument();
    rows = [item(2), item(1)]; unread = 2;
    await act(async () => { await vi.advanceTimersByTimeAsync(20500); });
    expect(await screen.findByText('Notice 2')).toBeInTheDocument();
    await waitFor(() => expect(label()).toBe('Notifications, 2 unread'));
  });
});
