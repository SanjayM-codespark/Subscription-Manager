import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { http } from '../api/client.js';

vi.mock('../features/auth/AuthContext.jsx', () => ({ useAuth: () => ({ workspace: { id: 'w1', timezone: 'Asia/Kolkata', defaultCurrency: 'INR' }, can: () => true }) }));
vi.mock('../components/common/Toast.jsx', () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn() }) }));

const { ClientMoney } = await import('../features/clientMoney/ClientMoney.jsx');
const deposit = { id: 'd1', number: 'DEP-0001', receivedOn: '2026-12-01', amount: '2000.00', held: '1700.00', currency: 'INR', movements: [], subscriptionNumber: null };

describe('client statement and deposits', () => {
  it('shows what is still held and sends a refund', async () => {
    vi.spyOn(http, 'get').mockImplementation(() => Promise.resolve({ data: { success: true, data: [deposit] } }));
    const post = vi.spyOn(http, 'post').mockResolvedValue({ data: { success: true, data: [deposit] } });
    render(<MemoryRouter><ClientMoney clientId="c1" /></MemoryRouter>);
    await userEvent.click(await screen.findByRole('button', { name: 'Refund or deduct DEP-0001' }));
    await userEvent.type(screen.getByLabelText(/reason/i), 'Moved out');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(post).toHaveBeenCalled());
    expect(post.mock.calls[0][0]).toContain('/client-deposits/d1/movements');
    expect(post.mock.calls[0][1]).toMatchObject({ kind: 'refund', amount: '1700.00', reason: 'Moved out' });
  });
});
