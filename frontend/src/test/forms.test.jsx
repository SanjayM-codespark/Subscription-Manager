import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

const login = vi.fn();
const register = vi.fn();
const resend = vi.fn();
const create = vi.fn();

vi.mock('../features/auth/AuthContext.jsx', () => ({
  useAuth: () => ({
    loading: false, user: null, login,
    workspace: { id: 'w1', type: 'company', role: 'owner', timezone: 'UTC', defaultCurrency: 'USD', name: 'Acme' },
  }),
}));
vi.mock('../api/index.js', () => ({
  auth: { register: (...a) => register(...a), resendVerificationByEmail: (...a) => resend(...a) },
  categories: { list: () => Promise.resolve([{ id: 'c1', name: 'Domains', isSystem: true }]) },
  workspaces: { members: () => Promise.resolve([{ userId: 'u1', fullName: 'Ann Lee', role: 'member' }]) },
  renewals: { create: (...a) => create(...a), update: vi.fn() },
}));
vi.mock('../components/common/Toast.jsx', () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn() }) }));

const { LoginPage, InviteRegisterPage } = await import('../features/auth/pages.jsx');
const { RenewalForm } = await import('../features/renewals/RenewalFormPage.jsx');
const { PaymentForm } = await import('../features/payments/PaymentForm.jsx');

const wrap = (ui) => render(<MemoryRouter>{ui}</MemoryRouter>);
beforeEach(() => vi.clearAllMocks());

describe('password fields', () => {
  it('every password input has a show/hide toggle that reveals and re-hides the text', async () => {
    wrap(<InviteRegisterPage />);
    const inputs = screen.getAllByLabelText(/password/i).filter((el) => el.tagName === 'INPUT');
    expect(inputs).toHaveLength(2);
    const toggles = screen.getAllByRole('button', { name: 'Show password' });
    expect(toggles).toHaveLength(2);
    await userEvent.type(screen.getByLabelText('Password'), 'secret-value');
    expect(screen.getByLabelText('Password')).toHaveAttribute('type', 'password');
    await userEvent.click(toggles[0]);
    expect(screen.getByLabelText('Password')).toHaveAttribute('type', 'text');
    expect(screen.getByLabelText('Password')).toHaveValue('secret-value');
    expect(screen.getByLabelText('Confirm password')).toHaveAttribute('type', 'password'); // independent per field
    const hide = screen.getByRole('button', { name: 'Hide password' });
    expect(hide).toHaveAttribute('aria-pressed', 'true');
    await userEvent.click(hide);
    expect(screen.getByLabelText('Password')).toHaveAttribute('type', 'password');
  });
});

describe('login form', () => {
  it('an unverified account is told to verify, can resend the link, and is not signed in', async () => {
    login.mockRejectedValueOnce({ response: { status: 403, data: { error: { code: 'EMAIL_NOT_VERIFIED', message: 'Please verify your email address before signing in.' } } } });
    resend.mockResolvedValueOnce({});
    wrap(<LoginPage />);
    await userEvent.type(screen.getByLabelText('Email'), 'New@X.co');
    await userEvent.type(screen.getByLabelText('Password'), 'secret-pass');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByRole('heading', { name: 'Verify your email' })).toBeInTheDocument();
    expect(screen.getByText('new@x.co')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /resend verification email/i }));
    await waitFor(() => expect(resend).toHaveBeenCalledWith('new@x.co'));
    expect(await screen.findByText(/new link is on its way/i)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /back to sign in/i }));
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeInTheDocument();
  });

  it('shows validation messages and does not submit invalid data', async () => {
    wrap(<LoginPage />);
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByText('Enter a valid email')).toBeInTheDocument();
    expect(screen.getByText('Enter your password')).toBeInTheDocument();
    expect(login).not.toHaveBeenCalled();
  });

  it('submits credentials and shows a server error', async () => {
    login.mockRejectedValueOnce({ response: { status: 401, data: { error: { message: 'Invalid email or password' } } } });
    wrap(<LoginPage />);
    await userEvent.type(screen.getByLabelText('Email'), 'a@b.co');
    await userEvent.type(screen.getByLabelText('Password'), 'secret-pass');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(login).toHaveBeenCalledWith({ email: 'a@b.co', password: 'secret-pass' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Invalid email or password');
  });
});

describe('registration form', () => {
  it('validates password length, confirmation and terms', async () => {
    wrap(<InviteRegisterPage />);
    await userEvent.type(screen.getByLabelText('Full name'), 'Ann');
    await userEvent.type(screen.getByLabelText('Email'), 'ann@x.co');
    await userEvent.type(screen.getByLabelText('Password'), 'short');
    await userEvent.type(screen.getByLabelText('Confirm password'), 'different');
    await userEvent.click(screen.getByRole('button', { name: 'Create account' }));
    expect(await screen.findByText('Use at least 10 characters')).toBeInTheDocument();
    expect(screen.getByText('You must accept the terms')).toBeInTheDocument();
    expect(register).not.toHaveBeenCalled();
  });

  const fillRegister = async (over = {}) => {
    await userEvent.type(screen.getByLabelText('Full name'), 'Ann Lee');
    await userEvent.type(screen.getByLabelText('Email'), 'ann@x.co');
    if (over.phone !== null) await userEvent.type(screen.getByLabelText('Phone number'), over.phone ?? '+91 98765 43210');
    await userEvent.type(screen.getByLabelText('Password'), 'long-enough-pass');
    await userEvent.type(screen.getByLabelText('Confirm password'), 'long-enough-pass');
    await userEvent.click(screen.getByRole('checkbox'));
    await userEvent.click(screen.getByRole('button', { name: 'Create account' }));
  };

  it('requires a valid phone number', async () => {
    wrap(<InviteRegisterPage />);
    await fillRegister({ phone: null });
    expect(await screen.findByText(/valid phone number/i)).toBeInTheDocument();
    expect(register).not.toHaveBeenCalled();
  });

  it('registers, sends the phone, and asks the user to verify the email instead of signing in', async () => {
    register.mockResolvedValueOnce({});
    wrap(<InviteRegisterPage />);
    await fillRegister();
    await waitFor(() => expect(register).toHaveBeenCalled());
    expect(register.mock.calls[0][0]).toMatchObject({ email: 'ann@x.co', fullName: 'Ann Lee', phone: '+91 98765 43210' });
    expect(register.mock.calls[0][0]).not.toHaveProperty('role'); // clients can never choose a role
    expect(await screen.findByRole('heading', { name: 'Verify your email' })).toBeInTheDocument();
    expect(screen.getByText('ann@x.co')).toBeInTheDocument();
    expect(login).not.toHaveBeenCalled(); // no session until the mailbox is verified
  });
});

describe('renewal form', () => {
  it('blocks submit with missing/invalid fields', async () => {
    wrap(<RenewalForm />);
    await userEvent.click(await screen.findByRole('button', { name: 'Add renewal' }));
    expect(await screen.findByText('Enter a name')).toBeInTheDocument();
    expect(screen.getAllByText('Choose a date').length).toBeGreaterThan(0);
    expect(create).not.toHaveBeenCalled();
  });

  it('rejects an expiry before the start date', async () => {
    wrap(<RenewalForm />);
    await userEvent.type(await screen.findByLabelText(/Renewal name/), 'X');
    const start = screen.getByLabelText(/Start date/);
    const expiry = screen.getByLabelText(/Expiry date/);
    await userEvent.clear(start); await userEvent.type(start, '2025-06-10');
    await userEvent.type(expiry, '2025-06-01');
    await userEvent.click(screen.getByRole('button', { name: 'Add renewal' }));
    expect(await screen.findByText('Expiry cannot be before the start date')).toBeInTheDocument();
  });

  it('shows the saved category when editing (the drop-down waits for its options)', async () => {
    const saved = { id: 'r9', name: 'example.com', categoryId: 'c1', startDate: '2025-01-01', expiryDate: '2026-01-01', frequency: 'yearly', expectedCost: '12.50', currency: 'USD', autoRenew: false };
    wrap(<RenewalForm initial={saved} />);
    const select = await screen.findByLabelText('Category');
    expect(select).toHaveValue('c1');
  });

  it('creates a renewal with the expected payload', async () => {
    create.mockResolvedValueOnce({ id: 'r1' });
    wrap(<RenewalForm />);
    await userEvent.type(await screen.findByLabelText(/Renewal name/), 'example.com');
    const start = screen.getByLabelText(/Start date/);
    await userEvent.clear(start); await userEvent.type(start, '2025-01-01');
    await userEvent.type(screen.getByLabelText(/Expiry date/), '2026-01-01');
    await userEvent.clear(screen.getByLabelText(/Expected cost/)); await userEvent.type(screen.getByLabelText(/Expected cost/), '12.50');
    await userEvent.click(screen.getByRole('button', { name: 'Add renewal' }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    const [wid, body] = create.mock.calls[0];
    expect(wid).toBe('w1');
    expect(body).toMatchObject({ name: 'example.com', startDate: '2025-01-01', expiryDate: '2026-01-01', frequency: 'yearly', expectedCost: '12.50', currency: 'USD', autoRenew: false, categoryId: null });
  });
});

describe('payment form', () => {
  const ws = { defaultCurrency: 'USD', timezone: 'UTC' };
  it('validates the amount and submits normalised values', async () => {
    const onSubmit = vi.fn().mockResolvedValue({});
    const onDone = vi.fn();
    render(<PaymentForm workspace={ws} onSubmit={onSubmit} onDone={onDone} />);
    await userEvent.type(screen.getByLabelText(/Amount/), '12.345');
    await userEvent.click(screen.getByRole('button', { name: 'Record payment' }));
    expect(await screen.findByText(/Enter an amount like/)).toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();

    await userEvent.clear(screen.getByLabelText(/Amount/));
    await userEvent.type(screen.getByLabelText(/Amount/), '99.90');
    await userEvent.selectOptions(screen.getByLabelText('Method'), 'upi');
    await userEvent.type(screen.getByLabelText('Transaction reference'), 'TX-1');
    await userEvent.click(screen.getByRole('button', { name: 'Record payment' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ amount: '99.90', method: 'upi', transactionRef: 'TX-1', currency: 'USD' });
    await waitFor(() => expect(onDone).toHaveBeenCalled());
  });

  it('requires a reason for corrections', async () => {
    const onSubmit = vi.fn().mockResolvedValue({});
    render(<PaymentForm workspace={ws} requireReason initial={{ amount: '10.00', currency: 'USD', method: 'cash', paymentDate: '2025-01-01' }} onSubmit={onSubmit} submitLabel="Save" />);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Explain why this is being corrected')).toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('shows the server error when the API rejects', async () => {
    const onSubmit = vi.fn().mockRejectedValue({ response: { status: 409, data: { error: { message: 'Cannot record a payment against a cancelled period' } } } });
    render(<PaymentForm workspace={ws} initial={{ amount: '5', currency: 'USD', method: 'cash', paymentDate: '2025-01-01' }} onSubmit={onSubmit} />);
    await userEvent.click(screen.getByRole('button', { name: 'Record payment' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('cancelled period');
  });
});
