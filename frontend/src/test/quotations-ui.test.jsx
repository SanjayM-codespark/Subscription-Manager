import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http } from '../api/client.js';

vi.mock('../features/auth/AuthContext.jsx', () => ({ useAuth: () => ({ workspace: { id: 'w1' }, can: () => true }) }));
vi.mock('../components/common/Toast.jsx', () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn() }) }));

const { QuotationsPanel } = await import('../features/quotations/QuotationsPanel.jsx');
const subscription = { id: 's1', status: 'active', expiryDate: '2027-01-31', unitPrice: '1000.00', termMonths: 12, currency: 'INR', autoRenew: true };

describe('renewal quotations', () => {
  it('warns about auto-renew and makes a quotation without sending it', async () => {
    vi.spyOn(http, 'get').mockResolvedValue({ data: { success: true, data: [] } });
    const post = vi.spyOn(http, 'post').mockResolvedValue({ data: { success: true, data: [] } });
    render(<QuotationsPanel subscription={subscription} />);
    expect(screen.getByText(/Auto-renew is on/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'New quotation' }));
    await userEvent.click(screen.getByRole('button', { name: 'Make quotation' }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0][0]).toContain('/client-subscriptions/s1/quotations');
    expect(post.mock.calls[0][1]).toMatchObject({ unitPrice: '1000.00', termMonths: 12, validDays: 14 });
  });
});
