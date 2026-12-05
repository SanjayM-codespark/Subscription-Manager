import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { http } from '../api/client.js';

vi.mock('../features/auth/AuthContext.jsx', () => ({ useAuth: () => ({ workspace: { id: 'w1', timezone: 'Asia/Kolkata' }, can: () => true }) }));
vi.mock('../components/common/Toast.jsx', () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn() }) }));

const { RenewalActions } = await import('../features/subscriptions/RenewalActions.jsx');
const reply = (data) => Promise.resolve({ data: { success: true, data } });
const sub = { id: 's1', status: 'active', expiryDate: '2027-12-31', termMonths: 12, unitPrice: '1000.00', currency: 'INR' };
const show = (s) => render(<MemoryRouter><RenewalActions subscription={s} reload={vi.fn()} /></MemoryRouter>);

describe('renew, suspend, resume', () => {
  it('renews from the day after expiry with invoice and confirmation ticked', async () => {
    const post = vi.spyOn(http, 'post').mockImplementation(() => reply({ subscription: { id: 's2' }, warnings: [] }));
    show(sub);
    await userEvent.click(screen.getByRole('button', { name: 'Renew' }));
    expect(screen.getByLabelText(/new start date/i)).toHaveValue('2028-01-01');
    await userEvent.click(screen.getByRole('button', { name: 'Renew now' }));
    await waitFor(() => expect(post).toHaveBeenCalled());
    expect(post.mock.calls[0]).toEqual(['/workspaces/w1/client-subscriptions/s1/renew',
      { startDate: '2028-01-01', termMonths: 12, unitPrice: '1000.00', createInvoice: true, sendConfirmation: true }]);
  });

  it('offers only what fits the status', async () => {
    const post = vi.spyOn(http, 'post').mockImplementation(() => reply({}));
    post.mockClear();
    show({ ...sub, status: 'suspended', suspendedFrom: '2026-12-01' });
    expect(screen.queryByRole('button', { name: 'Renew' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Resume' }));
    await userEvent.click(screen.getByRole('checkbox', { name: /extend by the suspended days/i }));
    await userEvent.click(screen.getByRole('button', { name: 'Resume now' }));
    await waitFor(() => expect(post).toHaveBeenCalledWith('/workspaces/w1/client-subscriptions/s1/resume', { extend: true }));
  });
});
