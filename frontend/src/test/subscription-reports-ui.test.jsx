import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http } from '../api/client.js';

vi.mock('../features/auth/AuthContext.jsx', () => ({ useAuth: () => ({ workspace: { id: 'w1' }, can: () => true }) }));
vi.mock('../components/common/Toast.jsx', () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn() }) }));

const { SubscriptionReportsPage } = await import('../features/flowReports/SubscriptionReportsPage.jsx');

const catalog = [
  { key: 'aging', title: 'Aging', description: 'Overdue money by age', filters: ['clientId'] },
  { key: 'statement', title: 'Client statement', description: 'One client', filters: ['clientId', 'from', 'to'] },
];
const aging = { key: 'aging', title: 'Aging', currency: 'INR', generatedOn: '2026-12-05', note: 'Days since due.',
  columns: [{ key: 'client', label: 'Client', type: 'text' }, { key: 'total', label: 'Total overdue', type: 'money' }],
  rows: [['Ms. Priya', '300.00']], totals: ['Total', '300.00'] };
const reply = (data) => Promise.resolve({ data: { success: true, data, meta: { total: 0 } } });

describe('subscription reports', () => {
  it('shows a report with totals and asks for a client before a statement', async () => {
    const get = vi.spyOn(http, 'get').mockImplementation((url) => {
      if (url.endsWith('/subscription-reports')) return reply(catalog);
      if (url.endsWith('/aging')) return reply(aging);
      return reply([]);
    });
    render(<SubscriptionReportsPage />);
    expect(await screen.findByRole('cell', { name: 'Ms. Priya' })).toBeInTheDocument();
    expect(screen.getByRole('cell', { name: 'Total' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Excel' })).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText(/^report/i), 'statement');
    expect(await screen.findByText('A statement is for one client.')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Excel' })).not.toBeInTheDocument());
    expect(get.mock.calls.some(([url]) => url.endsWith('/statement'))).toBe(false);
  });
});
