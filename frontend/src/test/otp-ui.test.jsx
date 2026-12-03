import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

const login = vi.fn();
const verifyOtp = vi.fn();
const resendOtp = vi.fn();

vi.mock('../api/index.js', () => ({ auth: { resendOtp: (...a) => resendOtp(...a), resendVerificationByEmail: vi.fn() }, workspaces: {} }));
vi.mock('../features/auth/AuthContext.jsx', () => ({ useAuth: () => ({ loading: false, user: null, login: (...a) => login(...a), verifyOtp: (...a) => verifyOtp(...a) }) }));

const { LoginPage } = await import('../features/auth/pages.jsx');

const show = () => render(
  <MemoryRouter initialEntries={['/login']}>
    <Routes><Route path="/login" element={<LoginPage />} /><Route path="/app" element={<p>dashboard</p>} /></Routes>
  </MemoryRouter>,
);
const challenge = { otpRequired: true, challenge: 'c'.repeat(40), email: 'jo***@example.com', expiresInSeconds: 600, resendAfterSeconds: 30 };
const password = async () => {
  await userEvent.type(screen.getByLabelText('Email'), 'jo@example.com');
  await userEvent.type(screen.getByLabelText('Password'), 'secret-pass-1');
  await userEvent.click(screen.getByRole('button', { name: /sign in/i }));
};

beforeEach(() => vi.clearAllMocks());

describe('two-step sign-in', () => {
  it('without the feature the password signs straight in', async () => {
    login.mockResolvedValue({ id: 'u1' });
    show();
    await password();
    expect(await screen.findByText('dashboard')).toBeInTheDocument();
    expect(screen.queryByLabelText('Sign-in code')).toBeNull();
  });

  it('with the feature the dashboard stays closed until the emailed code is entered', async () => {
    login.mockResolvedValue(challenge);
    verifyOtp.mockResolvedValue({ id: 'u1' });
    show();
    await password();
    expect(await screen.findByRole('heading', { name: /enter your sign-in code/i })).toBeInTheDocument();
    expect(screen.getByText('jo***@example.com')).toBeInTheDocument();
    expect(screen.queryByText('dashboard')).toBeNull();
    expect(screen.getByRole('button', { name: /resend code in/i })).toBeDisabled();
    await userEvent.type(screen.getByLabelText('Sign-in code'), '12ab34567');
    expect(screen.getByLabelText('Sign-in code')).toHaveValue('123456');
    await userEvent.click(screen.getByRole('button', { name: /verify and sign in/i }));
    await waitFor(() => expect(verifyOtp).toHaveBeenCalledWith({ challenge: challenge.challenge, code: '123456' }));
    expect(await screen.findByText('dashboard')).toBeInTheDocument();
  });

  it('a short code is refused locally and a wrong code shows the server message', async () => {
    login.mockResolvedValue(challenge);
    verifyOtp.mockRejectedValue({ response: { status: 401, data: { error: { code: 'OTP_INVALID', message: 'That code is not correct. 4 attempts left.' } } } });
    show();
    await password();
    await screen.findByLabelText('Sign-in code');
    await userEvent.type(screen.getByLabelText('Sign-in code'), '123');
    await userEvent.click(screen.getByRole('button', { name: /verify and sign in/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/enter the 6-digit code/i);
    expect(verifyOtp).not.toHaveBeenCalled();
    await userEvent.clear(screen.getByLabelText('Sign-in code'));
    await userEvent.type(screen.getByLabelText('Sign-in code'), '654321');
    await userEvent.click(screen.getByRole('button', { name: /verify and sign in/i }));
    expect(await screen.findByText(/4 attempts left/i)).toBeInTheDocument();
    expect(screen.queryByText('dashboard')).toBeNull();
  });

  it('an expired code closes the form and offers a way back', async () => {
    login.mockResolvedValue(challenge);
    verifyOtp.mockRejectedValue({ response: { status: 401, data: { error: { code: 'OTP_EXPIRED', message: 'This sign-in code has expired. Please sign in again.' } } } });
    show();
    await password();
    await userEvent.type(await screen.findByLabelText('Sign-in code'), '111111');
    await userEvent.click(screen.getByRole('button', { name: /verify and sign in/i }));
    expect(await screen.findByText(/has expired/i)).toBeInTheDocument();
    expect(screen.getByLabelText('Sign-in code')).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: /back to sign in/i }));
    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeInTheDocument();
  });
});
