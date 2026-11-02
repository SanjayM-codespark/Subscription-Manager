import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

const saveRules = vi.fn();
const sendTest = vi.fn();
vi.mock('../features/auth/AuthContext.jsx', () => ({ useAuth: () => ({ workspace: { id: 'w1', type: 'company', role: 'owner' }, can: () => true }) }));
vi.mock('../components/common/Toast.jsx', () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn() }) }));
vi.mock('../api/index.js', () => ({
  reminders: {
    rules: () => Promise.resolve({ days: [30, 7, 1, 0], customised: false, channels: { email: true, push: true }, time: '09:00', timezone: 'Asia/Kolkata' }),
    prefs: () => Promise.resolve({ emailEnabled: true, pushEnabled: true, workspaceAllows: { email: true, push: true } }),
    deliveries: () => Promise.resolve({ items: [], meta: { page: 1, pageSize: 10, total: 0, totalPages: 0, hasNextPage: false, hasPreviousPage: false } }),
    saveRules: (...a) => saveRules(...a), savePrefs: vi.fn(), test: (...a) => sendTest(...a),
  },
  renewals: { list: () => Promise.resolve({ items: [{ id: 'r1', name: 'Netflix - monthly', expiryDate: '2026-10-28' }], meta: {} }) },
}));

const { RemindersPage } = await import('../features/reminders/RemindersPage.jsx');
beforeEach(() => { vi.clearAllMocks(); saveRules.mockResolvedValue({}); sendTest.mockResolvedValue({ queued: true }); });

describe('reminder schedule: time of day', () => {
  it('shows the current time and its timezone, and saves the chosen time with the days', async () => {
    render(<MemoryRouter><RemindersPage /></MemoryRouter>);
    const time = await screen.findByLabelText(/time of day/i);
    expect(time).toHaveValue('09:00');
    expect(screen.getByText(/workspace timezone \(Asia\/Kolkata\)/i)).toBeInTheDocument();
    await userEvent.clear(time);
    await userEvent.type(time, '17:30');
    await userEvent.click(screen.getByRole('button', { name: /save schedule/i }));
    await waitFor(() => expect(saveRules).toHaveBeenCalledWith('w1', { days: [30, 7, 1, 0], channels: { email: true, push: true }, time: '17:30' }));
  });

  it('calls push reminders what they are: browser alerts', async () => {
    render(<MemoryRouter><RemindersPage /></MemoryRouter>);
    expect((await screen.findAllByText(/browser alerts/i)).length).toBeGreaterThan(1); // preference box and the schedule
    expect(screen.queryByText(/mobile push/i)).toBeNull();
  });

  it('says that changing the time does not resend a reminder that already went out', async () => {
    render(<MemoryRouter><RemindersPage /></MemoryRouter>);
    expect(await screen.findByText(/one already sent today is not sent again/i)).toBeInTheDocument();
  });

  it('can send a test worded like a real reminder for a chosen renewal, as often as wanted', async () => {
    render(<MemoryRouter><RemindersPage /></MemoryRouter>);
    await screen.findByLabelText(/time of day/i);
    await userEvent.click(screen.getByRole('button', { name: /^send test$/i }));
    await waitFor(() => expect(sendTest).toHaveBeenLastCalledWith('w1', ''));
    await userEvent.selectOptions(screen.getByLabelText('Message'), 'r1');
    await userEvent.click(screen.getByRole('button', { name: /^send test$/i }));
    await waitFor(() => expect(sendTest).toHaveBeenLastCalledWith('w1', 'r1'));
    expect(sendTest).toHaveBeenCalledTimes(2);
  });
});
