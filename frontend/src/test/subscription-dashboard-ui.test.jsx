import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { http } from '../api/client.js';

vi.mock('../features/auth/AuthContext.jsx', () => ({ useAuth: () => ({ workspace: { id: 'w1' }, can: () => true }) }));

const { SubscriptionDashboardPage } = await import('../features/insights/SubscriptionDashboardPage.jsx');
const none = { count: 0, items: [] };
const data = {
  today: '2026-12-05', currency: 'INR', otherCurrencies: [],
  figures: { activeSubscriptions: 3, startingLater: 1, expiringSoon: 0, receivableThisMonth: { due: '600.00', collected: '300.00', outstanding: '300.00' },
    collectedThisMonth: '1500.00', overdue: { count: 1, amount: '300.00' }, dueNotInvoiced: { count: 0, amount: '0.00' }, mrr: '1300.00', arr: '15600.00' },
  forecast: [{ month: '2026-12', amount: '300.00' }], collections: [{ month: '2026-12', amount: '1500.00' }], renewalWeeks: [{ from: '2026-12-05', to: '2026-12-11', count: 0 }],
  expiringSoon: none, recentlyExpired: none, emailsToday: none, failedEmails: none,
  overdueInvoices: { count: 1, items: [{ id: 'i1', number: 'INV-2026-0003', clientName: 'Ms. Priya', dueDate: '2026-12-01', daysOverdue: 4, balance: '300.00' }] },
};

describe('subscription dashboard', () => {
  it('shows figures, lists and a table view of a chart', async () => {
    const get = vi.spyOn(http, 'get').mockImplementation(() => Promise.resolve({ data: { success: true, data } }));
    render(<MemoryRouter><SubscriptionDashboardPage /></MemoryRouter>);
    expect(await screen.findByText('Monthly recurring revenue')).toBeInTheDocument();
    expect(get.mock.calls[0][0]).toBe('/workspaces/w1/subscription-dashboard');
    expect(screen.getByRole('link', { name: 'INV-2026-0003' })).toHaveAttribute('href', '/app/business/invoices/i1');
    expect(screen.getByText('4 days overdue')).toBeInTheDocument();
    expect(screen.getByText('Nothing expires in the next 8 weeks')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /table view of collections/i }));
    expect(screen.getByRole('table')).toHaveTextContent('1,500');
  });
});
