import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

const run = vi.fn();
const catalog = [
  { type: 'upcoming', title: 'Upcoming renewals', filters: { dateRange: true, category: true, currency: true, assignee: true, status: null } },
  { type: 'history', title: 'Renewal history', filters: { dateRange: true, category: true, currency: true, assignee: true, status: ['current', 'completed', 'lapsed', 'cancelled'] } },
  { type: 'employee-assignments', title: 'Employee assignments', filters: { dateRange: false, category: true, currency: true, assignee: true, status: null } },
];
vi.mock('../features/auth/AuthContext.jsx', () => ({ useAuth: () => ({ workspace: { id: 'w1', type: 'company', role: 'owner' } }) }));
vi.mock('../components/common/Toast.jsx', () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn() }) }));
vi.mock('../api/index.js', () => ({
  reports: { catalog: () => Promise.resolve(catalog), run: (...a) => run(...a), csv: vi.fn() },
  categories: { list: () => Promise.resolve([{ id: 'c1', name: 'Domains' }, { id: 'c2', name: 'Hosting' }]) },
  workspaces: { members: () => Promise.resolve([{ userId: 'u1', fullName: 'Mike Member' }]) },
}));

const { ReportsPage } = await import('../features/reports/ReportsPage.jsx');
const result = (rows = [['Alpha']]) => ({ title: 'T', columns: ['Name'], rows, currencies: ['EUR', 'INR', 'USD'], generatedAt: '2026-01-01T00:00:00Z' });
const lastArgs = () => run.mock.calls.at(-1);
const sel = (label) => screen.getByLabelText(label);

beforeEach(() => { vi.clearAllMocks(); run.mockResolvedValue(result()); });
const open = async () => { render(<MemoryRouter initialEntries={['/app/reports']}><ReportsPage /></MemoryRouter>); await screen.findByLabelText('Report'); await waitFor(() => expect(run).toHaveBeenCalled()); };

describe('reports filters', () => {
  it('category and currency apply as soon as they change, with no Apply button', async () => {
    await open();
    expect(screen.queryByRole('button', { name: /apply/i })).toBeNull();
    expect(lastArgs()[2]).toEqual({});
    await userEvent.selectOptions(sel('Category'), 'Domains');
    await waitFor(() => expect(lastArgs()[2]).toEqual({ categoryId: 'c1' }));
    await userEvent.selectOptions(sel('Currency'), 'INR');
    await waitFor(() => expect(lastArgs()[2]).toEqual({ categoryId: 'c1', currency: 'INR' }));
    await userEvent.selectOptions(sel('Assigned to'), 'Mike Member');
    await waitFor(() => expect(lastArgs()[2]).toEqual({ categoryId: 'c1', currency: 'INR', assignedUserId: 'u1' }));
  });

  it('the currency list holds the workspace currencies, not free text', async () => {
    await open();
    const options = [...sel('Currency').options].map((o) => o.textContent);
    expect(options).toEqual(['All currencies', 'EUR', 'INR', 'USD']);
    expect(sel('Currency').tagName).toBe('SELECT');
  });

  it('Clear filters really removes every filter and reloads the unfiltered report', async () => {
    await open();
    await userEvent.selectOptions(sel('Category'), 'Hosting');
    await userEvent.selectOptions(sel('Currency'), 'EUR');
    await waitFor(() => expect(lastArgs()[2]).toEqual({ categoryId: 'c2', currency: 'EUR' }));
    await userEvent.click(screen.getByRole('button', { name: /clear filters \(2\)/i }));
    await waitFor(() => expect(lastArgs()[2]).toEqual({}));
    expect(sel('Category')).toHaveValue('');
    expect(sel('Currency')).toHaveValue('');
    expect(screen.getByRole('button', { name: /clear filters/i })).toBeDisabled();
  });

  it('only offers the filters a report supports, with that report\'s own status values', async () => {
    await open();
    expect(screen.queryByLabelText('Status')).toBeNull(); // upcoming has none
    await userEvent.selectOptions(sel('Report'), 'Renewal history');
    expect([...(await screen.findByLabelText('Status')).options].map((o) => o.textContent)).toEqual(['Any status', 'Current', 'Completed', 'Lapsed', 'Cancelled']);
    await userEvent.selectOptions(sel('Status'), 'Cancelled');
    await waitFor(() => expect(lastArgs()).toEqual(['w1', 'history', { status: 'cancelled' }]));
    await userEvent.selectOptions(sel('Report'), 'Employee assignments');
    await waitFor(() => expect(lastArgs()[1]).toBe('employee-assignments'));
    expect(screen.queryByLabelText('From')).toBeNull();
    expect(screen.queryByLabelText('Status')).toBeNull();
    expect(lastArgs()[2]).toEqual({}); // the status filter did not leak into a report that cannot use it
  });

  it('switching reports keeps shared filters and drops the rest', async () => {
    await open();
    await userEvent.selectOptions(sel('Category'), 'Domains');
    await userEvent.selectOptions(sel('Report'), 'Employee assignments');
    await waitFor(() => expect(lastArgs()).toEqual(['w1', 'employee-assignments', { categoryId: 'c1' }]));
  });

  it('a From date after the To date shows a message and does not call the API', async () => {
    await open();
    run.mockClear();
    const from = sel('From'); const to = sel('To');
    await userEvent.type(to, '2026-01-10');
    await waitFor(() => expect(lastArgs()[2]).toEqual({ to: '2026-01-10' }));
    run.mockClear();
    await userEvent.type(from, '2026-02-01');
    expect(await screen.findByText(/must not be after/i)).toBeInTheDocument();
    expect(run).not.toHaveBeenCalledWith('w1', 'upcoming', expect.objectContaining({ from: '2026-02-01', to: '2026-01-10' }));
  });

  it('an empty result says so and offers to clear the filters', async () => {
    await open();
    run.mockResolvedValue(result([]));
    await userEvent.selectOptions(sel('Category'), 'Hosting');
    expect(await screen.findByText('No data for these filters')).toBeInTheDocument();
    await userEvent.click(screen.getAllByRole('button', { name: /clear filters/i })[1]);
    await waitFor(() => expect(lastArgs()[2]).toEqual({}));
  });
});
