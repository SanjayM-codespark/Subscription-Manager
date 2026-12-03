import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

// Operator identity is separate from the customer AuthContext: a customer session must never open the console.
const customer = { loading: false, user: { id: 'c1', fullName: 'Customer' }, login: vi.fn(), logout: vi.fn() };
vi.mock('../features/auth/AuthContext.jsx', () => ({ useAuth: () => customer }));
vi.mock('../api/index.js', () => ({ auth: {}, workspaces: {} }));

const op = { loading: false, operator: null, login: vi.fn(), logout: vi.fn(), changePassword: vi.fn() };
vi.mock('../features/platform-admin/OperatorContext.jsx', () => ({ useOperator: () => op }));

const { OperatorLoginPage } = await import('../features/platform-admin/OperatorLoginPage.jsx');
const { RequireOperator } = await import('../routes/guards.jsx');

const renderAt = (path) => render(
  <MemoryRouter initialEntries={[path]}>
    <Routes>
      <Route path="/platform/login" element={<OperatorLoginPage />} />
      <Route path="/platform" element={<RequireOperator><p>Operator console</p></RequireOperator>} />
      <Route path="/login" element={<p>Customer login</p>} />
    </Routes>
  </MemoryRouter>,
);

const fill = async (email, password) => {
  await userEvent.type(screen.getByLabelText('Operator email'), email);
  await userEvent.type(screen.getByLabelText('Password'), password);
  await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
};

beforeEach(() => { vi.clearAllMocks(); op.loading = false; op.operator = null; });

describe('operator sign-in', () => {
  it('sends signed-out visitors of /platform to the operator login, not the customer login', () => {
    renderAt('/platform');
    expect(screen.getByRole('heading', { name: 'Operator sign in' })).toBeInTheDocument();
    expect(screen.queryByText('Customer login')).not.toBeInTheDocument();
  });

  it('does not treat a signed-in customer as an operator', () => {
    renderAt('/platform');
    expect(screen.queryByText('Operator console')).not.toBeInTheDocument();
  });

  it('shows the server error for wrong credentials', async () => {
    op.login.mockRejectedValue({ response: { status: 401, data: { error: { message: 'Invalid email or password' } } } });
    renderAt('/platform/login');
    await fill('ops@example.com', 'wrong-password');
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Invalid email or password'));
  });

  it('opens the console after a successful operator sign-in', async () => {
    op.login.mockImplementation(async () => { op.operator = { id: 'o1', email: 'ops@example.com', mustChangePassword: false }; return op.operator; });
    renderAt('/platform/login');
    await fill('ops@example.com', 'a-long-password');
    await waitFor(() => expect(screen.getByText('Operator console')).toBeInTheDocument());
  });

  it('forces a new password while the temporary one is still active', async () => {
    op.operator = { id: 'o1', email: 'ops@example.com', mustChangePassword: true };
    renderAt('/platform');
    // the guard sends them to the sign-in route, which shows the change-password step instead of the console
    expect(screen.getByRole('heading', { name: 'Choose a new password' })).toBeInTheDocument();
    expect(screen.queryByText('Operator console')).not.toBeInTheDocument();

    op.changePassword.mockImplementation(async () => { op.operator = { ...op.operator, mustChangePassword: false }; });
    await userEvent.type(screen.getByLabelText('Temporary password'), 'temporary-pass-1234');
    await userEvent.type(screen.getByLabelText('New password'), 'a-new-strong-pass-1');
    await userEvent.type(screen.getByLabelText('Confirm new password'), 'a-new-strong-pass-1');
    await userEvent.click(screen.getByRole('button', { name: 'Save and continue' }));
    await waitFor(() => expect(op.changePassword).toHaveBeenCalledWith({ currentPassword: 'temporary-pass-1234', newPassword: 'a-new-strong-pass-1' }));
    await waitFor(() => expect(screen.getByText('Operator console')).toBeInTheDocument());
  });

  it('rejects a new password that is too short or does not match', async () => {
    op.operator = { id: 'o1', email: 'ops@example.com', mustChangePassword: true };
    renderAt('/platform/login');
    await userEvent.type(screen.getByLabelText('Temporary password'), 'temporary-pass-1234');
    await userEvent.type(screen.getByLabelText('New password'), 'short');
    await userEvent.type(screen.getByLabelText('Confirm new password'), 'different');
    await userEvent.click(screen.getByRole('button', { name: 'Save and continue' }));
    expect(await screen.findByText('Use at least 12 characters')).toBeInTheDocument();
    expect(op.changePassword).not.toHaveBeenCalled();
  });
});
