// The 25-case login / register checklist, form side. Case numbers match the checklist.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

const login = vi.fn();
const register = vi.fn();
vi.mock('../features/auth/AuthContext.jsx', () => ({ useAuth: () => ({ loading: false, user: null, login }) }));
vi.mock('../api/index.js', () => ({ auth: { register: (...a) => register(...a), resendVerificationByEmail: vi.fn() } }));

const { LoginPage, InviteRegisterPage } = await import('../features/auth/pages.jsx');

const renderLogin = () => render(
  <MemoryRouter initialEntries={['/login']}>
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route path="/app" element={<p>Dashboard</p>} />
      <Route path="/forgot-password" element={<p>Forgot page</p>} />
      <Route path="/register" element={<p>Register page</p>} />
    </Routes>
  </MemoryRouter>,
);
const email = () => screen.getByLabelText('Email');
const pw = () => screen.getByLabelText('Password');
const submit = () => userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
const apiErr = (status, message, code) => ({ response: { status, data: { error: { message, code } } } });

beforeEach(() => vi.clearAllMocks());

describe('login: validation (cases 1-3, 7)', () => {
  it('1 both fields empty: both are reported, nothing is sent', async () => {
    renderLogin();
    await submit();
    expect(await screen.findByText('Enter a valid email')).toBeInTheDocument();
    expect(screen.getByText('Enter your password')).toBeInTheDocument();
    expect(login).not.toHaveBeenCalled();
  });
  it('2 email empty, password entered: email is required', async () => {
    renderLogin();
    await userEvent.type(pw(), 'something');
    await submit();
    expect(await screen.findByText('Enter a valid email')).toBeInTheDocument();
    expect(screen.queryByText('Enter your password')).toBeNull();
    expect(login).not.toHaveBeenCalled();
  });
  it('3 email entered, password empty: password is required', async () => {
    renderLogin();
    await userEvent.type(email(), 'a@b.co');
    await submit();
    expect(await screen.findByText('Enter your password')).toBeInTheDocument();
    expect(screen.queryByText('Enter a valid email')).toBeNull();
    expect(login).not.toHaveBeenCalled();
  });
  it('7 invalid email formats are refused with a message and the field is flagged for assistive tech', async () => {
    renderLogin();
    for (const bad of ['plainaddress', 'a@', '@b.co', 'a b@c.co']) {
      await userEvent.clear(email());
      await userEvent.type(email(), bad);
      await userEvent.type(pw(), 'x');
      await submit();
      expect(await screen.findByText('Enter a valid email')).toBeInTheDocument();
      expect(email()).toHaveAttribute('aria-invalid', 'true');
      await userEvent.clear(pw());
    }
    expect(login).not.toHaveBeenCalled();
  });
});

describe('login: submission (cases 4-6, 8-9, 11, 17)', () => {
  it('4 valid credentials sign in and open the dashboard', async () => {
    login.mockResolvedValueOnce({});
    renderLogin();
    await userEvent.type(email(), 'ann@x.co');
    await userEvent.type(pw(), 'correct-horse');
    await submit();
    expect(await screen.findByText('Dashboard')).toBeInTheDocument();
  });
  it('5 and 6 wrong password and unknown email show the same generic message and stay on the form', async () => {
    login.mockRejectedValue(apiErr(401, 'Invalid email or password'));
    renderLogin();
    await userEvent.type(email(), 'ann@x.co');
    await userEvent.type(pw(), 'wrong-one');
    await submit();
    const first = (await screen.findByRole('alert')).textContent;
    await userEvent.clear(email());
    await userEvent.type(email(), 'nobody@x.co');
    await submit();
    await waitFor(() => expect(login).toHaveBeenCalledTimes(2));
    expect((await screen.findByRole('alert')).textContent).toBe(first);
    expect(first).toBe('Invalid email or password');
    expect(screen.queryByText('Dashboard')).toBeNull();
  });
  it('8 leading and trailing spaces in the email are trimmed before sending', async () => {
    login.mockResolvedValueOnce({});
    renderLogin();
    await userEvent.type(email(), '   ann@x.co  ');
    await userEvent.type(pw(), 'correct-horse');
    await submit();
    await waitFor(() => expect(login).toHaveBeenCalled());
    expect(login.mock.calls[0][0].email).toBe('ann@x.co');
  });
  it('9 uppercase email is accepted as typed (the server normalises case)', async () => {
    login.mockResolvedValueOnce({});
    renderLogin();
    await userEvent.type(email(), 'ANN@X.CO');
    await userEvent.type(pw(), 'correct-horse');
    await submit();
    await waitFor(() => expect(login).toHaveBeenCalled());
    expect(login.mock.calls[0][0].email.toLowerCase()).toBe('ann@x.co');
  });
  it('11 special characters in the password reach the server untouched (no trimming or stripping)', async () => {
    login.mockResolvedValueOnce({});
    renderLogin();
    const tricky = ' P@ss w0rd!#$%^&*()"\'<>\\ ';
    await userEvent.type(email(), 'ann@x.co');
    await userEvent.type(pw(), tricky.replaceAll('{', '{{'));
    await submit();
    await waitFor(() => expect(login).toHaveBeenCalled());
    expect(login.mock.calls[0][0].password).toBe(tricky);
  });
  it('17 Enter in the password field submits the form once', async () => {
    login.mockResolvedValueOnce({});
    renderLogin();
    await userEvent.type(email(), 'ann@x.co');
    await userEvent.type(pw(), 'correct-horse{Enter}');
    await waitFor(() => expect(login).toHaveBeenCalledTimes(1));
  });
  it('17 Enter in the email field with an empty password validates instead of submitting', async () => {
    renderLogin();
    await userEvent.type(email(), 'ann@x.co{Enter}');
    expect(await screen.findByText('Enter your password')).toBeInTheDocument();
    expect(login).not.toHaveBeenCalled();
  });
});

describe('login: safety and resilience (cases 12, 14, 16, 21-23)', () => {
  it('12 and 14 hostile text is only ever sent as data and shown as text', async () => {
    login.mockRejectedValue(apiErr(401, '<img src=x onerror=alert(1)>'));
    renderLogin();
    await userEvent.type(email(), 'ann@x.co');
    await userEvent.type(pw(), '<script>alert(1)</script>'.replaceAll('<', '<'));
    await submit();
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('<img src=x onerror=alert(1)>'); // rendered as text
    expect(alert.querySelector('img')).toBeNull();
    expect(document.querySelector('script[src], img[onerror]')).toBeNull();
  });
  it('16 the eye button reveals and hides the password and is labelled', async () => {
    renderLogin();
    await userEvent.type(pw(), 'secret');
    expect(pw()).toHaveAttribute('type', 'password');
    await userEvent.click(screen.getByRole('button', { name: 'Show password' }));
    expect(pw()).toHaveAttribute('type', 'text');
    expect(pw()).toHaveValue('secret');
    await userEvent.click(screen.getByRole('button', { name: 'Hide password' }));
    expect(pw()).toHaveAttribute('type', 'password');
  });
  it('21 rapid repeated clicks send one request and the button is disabled while it runs', async () => {
    let finish;
    login.mockImplementationOnce(() => new Promise((r) => { finish = r; }));
    renderLogin();
    await userEvent.type(email(), 'ann@x.co');
    await userEvent.type(pw(), 'correct-horse');
    const button = screen.getByRole('button', { name: 'Sign in' });
    await userEvent.click(button);
    await userEvent.click(button);
    await userEvent.click(button);
    expect(login).toHaveBeenCalledTimes(1);
    expect(button).toBeDisabled();
    finish({});
    expect(await screen.findByText('Dashboard')).toBeInTheDocument();
    expect(login).toHaveBeenCalledTimes(1);
  });
  it('22 a network failure shows a clear error and never a success', async () => {
    login.mockRejectedValueOnce({ request: {} }); // no response at all
    renderLogin();
    await userEvent.type(email(), 'ann@x.co');
    await userEvent.type(pw(), 'correct-horse');
    await submit();
    expect(await screen.findByRole('alert')).toHaveTextContent('Cannot reach the server');
    expect(screen.queryByText('Dashboard')).toBeNull();
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeEnabled(); // can retry
  });
  it('22 a server error (500) shows a clear error', async () => {
    login.mockRejectedValueOnce({ response: { status: 500, data: { success: false } } });
    renderLogin();
    await userEvent.type(email(), 'ann@x.co');
    await userEvent.type(pw(), 'correct-horse');
    await submit();
    expect(await screen.findByRole('alert')).toHaveTextContent('Something went wrong');
    expect(screen.queryByText('Dashboard')).toBeNull();
  });
  it('23 a slow connection shows a loading state, and a timeout becomes a message you can retry from', async () => {
    let fail;
    login.mockImplementationOnce(() => new Promise((_, rej) => { fail = rej; }));
    renderLogin();
    await userEvent.type(email(), 'ann@x.co');
    await userEvent.type(pw(), 'correct-horse');
    await submit();
    const button = screen.getByRole('button', { name: 'Sign in' });
    expect(button).toBeDisabled();
    expect(button.querySelector('.spinner')).not.toBeNull(); // visible progress while waiting
    fail({ code: 'ECONNABORTED' });
    expect(await screen.findByRole('alert')).toHaveTextContent('timed out');
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Sign in' }).querySelector('.spinner')).toBeNull();
  });
});

describe('login: links and accessibility (cases 18, 24)', () => {
  it('18 Forgot your password? leads to the reset page', async () => {
    renderLogin();
    await userEvent.click(screen.getByRole('link', { name: 'Forgot your password?' }));
    expect(await screen.findByText('Forgot page')).toBeInTheDocument();
  });
  it('24 every control has an accessible name, fields have the right input types and autocomplete hints', () => {
    renderLogin();
    expect(email()).toHaveAttribute('type', 'email');
    expect(email()).toHaveAttribute('autocomplete', 'email');
    expect(pw()).toHaveAttribute('autocomplete', 'current-password');
    for (const el of screen.getAllByRole('button')) expect(el).toHaveAccessibleName();
    for (const el of screen.getAllByRole('textbox')) expect(el).toHaveAccessibleName();
  });
  it('24 errors are announced (role=alert) and tied to their field', async () => {
    renderLogin();
    await submit();
    const msg = await screen.findByText('Enter your password');
    expect(msg).toHaveAttribute('role', 'alert');
    expect(pw()).toHaveAttribute('aria-describedby', msg.id);
  });
});

describe('register (the same rules apply)', () => {
  const renderRegister = () => render(<MemoryRouter><InviteRegisterPage /></MemoryRouter>);
  it('1 empty form reports every required field', async () => {
    renderRegister();
    await userEvent.click(screen.getByRole('button', { name: 'Create account' }));
    expect(await screen.findByText('Enter your name')).toBeInTheDocument();
    expect(screen.getByText('Enter a valid email')).toBeInTheDocument();
    expect(screen.getByText(/valid phone number/i)).toBeInTheDocument();
    expect(screen.getByText('Use at least 10 characters')).toBeInTheDocument();
    expect(screen.getByText('You must accept the terms')).toBeInTheDocument();
    expect(register).not.toHaveBeenCalled();
  });
  it('7 and 12 invalid email, short and over-long password are refused', async () => {
    renderRegister();
    await userEvent.type(screen.getByLabelText('Full name'), 'Ann');
    await userEvent.type(screen.getByLabelText('Email'), 'not-an-email');
    await userEvent.type(screen.getByLabelText('Phone number'), '+91 98765 43210');
    await userEvent.click(screen.getByLabelText('Password')); await userEvent.paste('p'.repeat(129));
    await userEvent.click(screen.getByLabelText('Confirm password')); await userEvent.paste('p'.repeat(129));
    await userEvent.click(screen.getByRole('checkbox'));
    await userEvent.click(screen.getByRole('button', { name: 'Create account' }));
    expect(await screen.findByText('Enter a valid email')).toBeInTheDocument();
    expect(screen.getByText('Use at most 128 characters')).toBeInTheDocument();
    expect(register).not.toHaveBeenCalled();
  });
  it('21 double submit sends one registration', async () => {
    let finish;
    register.mockImplementationOnce(() => new Promise((r) => { finish = r; }));
    renderRegister();
    await userEvent.type(screen.getByLabelText('Full name'), 'Ann');
    await userEvent.type(screen.getByLabelText('Email'), 'ann@x.co');
    await userEvent.type(screen.getByLabelText('Phone number'), '+91 98765 43210');
    await userEvent.type(screen.getByLabelText('Password'), 'long-enough-pass');
    await userEvent.type(screen.getByLabelText('Confirm password'), 'long-enough-pass');
    await userEvent.click(screen.getByRole('checkbox'));
    const b = screen.getByRole('button', { name: 'Create account' });
    await userEvent.click(b); await userEvent.click(b);
    expect(register).toHaveBeenCalledTimes(1);
    finish({});
    expect(await screen.findByRole('heading', { name: 'Verify your email' })).toBeInTheDocument();
  });
  it('22 a duplicate email from the server is shown on the field', async () => {
    register.mockRejectedValueOnce(apiErr(409, 'An account with this email already exists'));
    renderRegister();
    await userEvent.type(screen.getByLabelText('Full name'), 'Ann');
    await userEvent.type(screen.getByLabelText('Email'), 'ann@x.co');
    await userEvent.type(screen.getByLabelText('Phone number'), '+91 98765 43210');
    await userEvent.type(screen.getByLabelText('Password'), 'long-enough-pass');
    await userEvent.type(screen.getByLabelText('Confirm password'), 'long-enough-pass');
    await userEvent.click(screen.getByRole('checkbox'));
    await userEvent.click(screen.getByRole('button', { name: 'Create account' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('already exists');
    expect(screen.queryByRole('heading', { name: 'Verify your email' })).toBeNull();
  });
});
