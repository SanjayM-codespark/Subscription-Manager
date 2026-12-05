import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const { receive } = vi.hoisted(() => ({ receive: vi.fn(() => Promise.resolve({ id: 'p1', receiptNumber: 'RCP-2026-0001' })) }));

vi.mock('../api/index.js', () => ({
  clientPayments: {
    receive,
    open: async () => ({ credit: [], invoices: [
      { id: 'a', invoiceNumber: 'INV-1', dueDate: '2026-10-01', currency: 'MYR', balance: '1000.00' },
      { id: 'b', invoiceNumber: 'INV-2', dueDate: '2026-11-01', currency: 'MYR', balance: '1000.00' },
    ] }),
  },
  business: {}, categories: {}, workspaces: {},
}));
vi.mock('../features/auth/AuthContext.jsx', () => ({ useAuth: () => ({ workspace: { id: 'w1', timezone: 'UTC', defaultCurrency: 'MYR' }, can: () => true }) }));
vi.mock('../components/common/Toast.jsx', () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn() }) }));

const { ReceiveModal, autoAllocate } = await import('../features/clientPayments/ClientPaymentsPage.jsx');

describe('receive payment', () => {
  it('fills the oldest invoice first', () => {
    expect(autoAllocate('1500', [{ id: 'a', balance: '1000.00' }, { id: 'b', balance: '1000.00' }])).toEqual({ a: '1000.00', b: '500.00' });
  });

  it('shows what becomes credit and sends the allocations', async () => {
    render(<ReceiveModal clients={[{ id: 'c1', name: 'Mr. Kumar' }]} onClose={() => {}} onDone={() => {}} />);
    await userEvent.selectOptions(screen.getByLabelText(/^client/i), 'c1');
    await screen.findByLabelText(/INV-1/);
    expect(screen.getByLabelText(/amount received \(MYR\)/i)).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText(/amount received/i), '2300');
    expect(screen.getByText(/kept as client credit/i)).toHaveTextContent('300');
    await userEvent.click(screen.getByRole('button', { name: /record payment/i }));
    await waitFor(() => expect(receive).toHaveBeenCalled());
    expect(receive.mock.calls[0][1]).toMatchObject({
      clientId: 'c1', amount: '2300', sendReceipt: true,
      allocations: [{ invoiceId: 'a', amount: '1000.00' }, { invoiceId: 'b', amount: '1000.00' }],
    });
  });
});
