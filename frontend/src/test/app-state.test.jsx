import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { can as realCan } from '../utils/permissions.js';

const state = { role: 'owner', userId: 'me', type: 'company' };
const selectWorkspace = vi.fn();
const workspaces = [
  { id: 'p1', type: 'personal', name: 'Personal', role: 'owner' },
  { id: 'c1', type: 'company', name: 'Acme', role: 'owner' },
  { id: 'c2', type: 'company', name: 'Globex', role: 'member' },
];

vi.mock('../features/auth/AuthContext.jsx', () => ({
  useAuth: () => ({
    loading: false, user: { id: state.userId, fullName: 'Me', emailVerified: true },
    workspaces, selectWorkspace, loadWorkspaces: vi.fn(),
    workspace: { id: 'c1', type: state.type, role: state.role, timezone: 'UTC', defaultCurrency: 'USD', name: 'Acme' },
    can: (p, o) => realCan(state.role, p, { ...o, userId: state.userId }),
  }),
}));

const listFn = vi.fn();
const getFn = vi.fn();
vi.mock('../api/index.js', () => ({
  categories: { list: () => Promise.resolve([]) },
  workspaces: { members: () => Promise.resolve([]) },
  renewals: {
    list: (...a) => listFn(...a), get: (...a) => getFn(...a),
    periods: () => Promise.resolve([]), payments: () => Promise.resolve({ items: [], totals: [] }),
  },
  notifications: { list: () => Promise.resolve({ unreadCount: 0 }) },
  auth: {},
}));
vi.mock('../components/common/Toast.jsx', () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn() }) }));

const { RenewalListPage } = await import('../features/renewals/RenewalListPage.jsx');
const { RenewalDetailPage } = await import('../features/renewals/RenewalDetailPage.jsx');
const { Sidebar } = await import('../layouts/AppLayout.jsx');
const { Async } = await import('../components/common/ui.jsx');

const renewal = (over = {}) => ({
  id: 'r1', name: 'Domain', status: 'active', condition: 'upcoming', expiryDate: '2030-01-01', startDate: '2029-01-01', frequency: 'yearly',
  expectedCost: '10.00', currency: 'USD', currentPeriodId: 'p1', assignedUserId: null, ...over,
});

beforeEach(() => { vi.clearAllMocks(); state.role = 'owner'; state.userId = 'me'; state.type = 'company'; });

describe('async states', () => {
  it('renders loading, error (with retry) and empty states', async () => {
    const retry = vi.fn();
    const { rerender } = render(<Async state={{ loading: true }}>{() => <p>data</p>}</Async>);
    expect(screen.getByRole('status')).toBeInTheDocument();
    rerender(<Async state={{ loading: false, error: 'boom', reload: retry }}>{() => <p>data</p>}</Async>);
    expect(screen.getByRole('alert')).toHaveTextContent('boom');
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(retry).toHaveBeenCalled();
    rerender(<Async state={{ loading: false, data: [] }} empty={<p>Nothing here</p>}>{() => <p>data</p>}</Async>);
    expect(screen.getByText('Nothing here')).toBeInTheDocument();
    rerender(<Async state={{ loading: false, data: [1] }}>{() => <p>data</p>}</Async>);
    expect(screen.getByText('data')).toBeInTheDocument();
  });
});

describe('workspace switching', () => {
  it('lists every workspace and switches on selection', async () => {
    render(<MemoryRouter><Sidebar open onNavigate={() => {}} /></MemoryRouter>);
    const select = screen.getByLabelText('Workspace');
    expect(screen.queryByRole('option', { name: /Personal/ })).not.toBeInTheDocument();
    expect(screen.getByRole('option', { name: /Globex/ })).toBeInTheDocument();
    await userEvent.selectOptions(select, 'c2');
    expect(selectWorkspace).toHaveBeenCalledWith('c2');
  });

  it('shows company-only navigation only for company workspaces and by role', () => {
    const { unmount } = render(<MemoryRouter><Sidebar open onNavigate={() => {}} /></MemoryRouter>);
    expect(screen.getByRole('link', { name: 'Team' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Audit history' })).toBeInTheDocument();
    unmount();
    state.role = 'member';
    render(<MemoryRouter><Sidebar open onNavigate={() => {}} /></MemoryRouter>);
    expect(screen.getByRole('link', { name: 'Team' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Audit history' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Workspace' })).not.toBeInTheDocument();
  });

  it('hides company navigation in the personal workspace', () => {
    state.type = 'personal';
    render(<MemoryRouter><Sidebar open onNavigate={() => {}} /></MemoryRouter>);
    expect(screen.queryByRole('link', { name: 'Team' })).not.toBeInTheDocument();
  });
});

describe('role-dependent actions', () => {
  const meta = { page: 1, pageSize: 15, total: 1, totalPages: 1 };

  it('owner sees Add renewal; member does not', async () => {
    listFn.mockResolvedValue({ items: [renewal()], meta });
    const { unmount } = render(<MemoryRouter><RenewalListPage /></MemoryRouter>);
    expect(await screen.findByRole('link', { name: 'Add renewal' })).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: /Select Domain/ })).toBeInTheDocument();
    unmount();
    state.role = 'member';
    render(<MemoryRouter><RenewalListPage /></MemoryRouter>);
    await screen.findByText('Domain');
    expect(screen.queryByRole('link', { name: 'Add renewal' })).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: /Select Domain/ })).not.toBeInTheDocument();
  });

  it('shows the empty state when there are no renewals', async () => {
    listFn.mockResolvedValue({ items: [], meta: { ...meta, total: 0, totalPages: 0 } });
    render(<MemoryRouter><RenewalListPage /></MemoryRouter>);
    expect(await screen.findByText('No renewals found')).toBeInTheDocument();
  });

  it('shows an error state with retry when loading fails', async () => {
    listFn.mockRejectedValue({ response: { status: 500, data: { error: { message: 'Something went wrong' } } } });
    render(<MemoryRouter><RenewalListPage /></MemoryRouter>);
    expect(await screen.findByRole('alert')).toHaveTextContent('Something went wrong');
  });

  const detail = () => render(
    <MemoryRouter initialEntries={['/app/renewals/r1']}>
      <Routes><Route path="/app/renewals/:renewalId" element={<RenewalDetailPage />} /></Routes>
    </MemoryRouter>,
  );

  it('owner can complete, edit and cancel', async () => {
    getFn.mockResolvedValue(renewal());
    detail();
    expect(await screen.findByRole('button', { name: 'Complete renewal' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Record payment' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Edit' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
  });

  it('a member sees no actions on a renewal assigned to someone else', async () => {
    state.role = 'member';
    getFn.mockResolvedValue(renewal({ assignedUserId: 'someone-else' }));
    detail();
    await screen.findByRole('heading', { name: 'Domain' });
    expect(screen.queryByRole('button', { name: 'Complete renewal' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Record payment' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Edit' })).not.toBeInTheDocument();
  });

  it('a member may complete and pay their own assigned renewal, but not edit it', async () => {
    state.role = 'member';
    getFn.mockResolvedValue(renewal({ assignedUserId: 'me' }));
    detail();
    expect(await screen.findByRole('button', { name: 'Complete renewal' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Record payment' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Edit' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Archive' })).not.toBeInTheDocument();
  });

  it('cancelled renewals offer no completion', async () => {
    getFn.mockResolvedValue(renewal({ status: 'cancelled', condition: null }));
    detail();
    await screen.findByRole('heading', { name: 'Domain' });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Complete renewal' })).not.toBeInTheDocument());
  });
});
