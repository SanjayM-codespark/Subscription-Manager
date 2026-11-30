import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

const pricing = vi.fn();
const registerTrial = vi.fn();
const registerPending = vi.fn();
const createOrder = vi.fn();
const checkout = vi.fn();
const verify = vi.fn();
const openCheckout = vi.fn();

const price = (amountMinor, currency, interval = 'month') => ({ interval, currency, exponent: 2, amountMinor, taxMinor: 0, totalMinor: amountMinor, taxInclusive: true, taxLabel: null, taxRatePercent: null, taxNote: 'Prices include applicable taxes.', perMonthMinor: amountMinor, perMonthExact: true, savingPercent: null });
const catalog = {
  requestedCountry: 'IN', fallbackUsed: false, unavailable: false,
  market: { countryCode: 'IN', name: 'India', currency: 'INR', exponent: 2, callingCode: '+91', taxLabel: null, taxNote: null, taxRatePercent: null },
  plans: [
    { code: 'starter', name: 'Starter', description: 'Essentials', recommended: false, intervals: ['month'], highlights: ['Up to 15 active renewals per workspace'], trial: { days: 7, unit: 'day' }, prices: { month: price(14900, 'INR') } },
    { code: 'professional', name: 'Professional', description: 'More', recommended: true, intervals: ['month'], highlights: ['Custom reminder schedule'], trial: { days: 14, unit: 'day' }, prices: { month: price(39900, 'INR') } },
    { code: 'business', name: 'Business', description: 'Teams', recommended: false, intervals: ['month'], highlights: ['Company workspaces'], trial: null, prices: { month: price(99900, 'INR') } },
  ],
};

vi.mock('../api/index.js', () => ({
  billing: {
    pricing: (...a) => pricing(...a),
    markets: () => Promise.resolve({ defaultCountry: 'IN', markets: [{ countryCode: 'IN', name: 'India', currency: 'INR' }] }),
    registerTrial: (...a) => registerTrial(...a), registerPending: (...a) => registerPending(...a), createOrder: (...a) => createOrder(...a),
  },
  subscription: { checkout: (...a) => checkout(...a), verify: (...a) => verify(...a), readNotices: () => Promise.resolve({ done: true }) },
}));
vi.mock('../features/billing/razorpay.js', () => ({ openCheckout: (...a) => openCheckout(...a) }));
vi.mock('../features/auth/AuthContext.jsx', () => ({ useAuth: () => ({ loading: false, user: null, workspace: { id: 'w1', timezone: 'Asia/Kolkata' }, login: vi.fn() }) }));

const { Landing } = await import('../pages/landing.jsx');
const { RegisterPage } = await import('../features/billing/SignUp.jsx');
const { TrialCard } = await import('../features/billing/TrialCard.jsx');
const { ToastProvider } = await import('../components/common/Toast.jsx');

const at = (path) => render(
  <ToastProvider>
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/" element={<Landing />} />
        <Route path="/register" element={<RegisterPage />} />
        <Route path="/login" element={<p>login page</p>} />
      </Routes>
    </MemoryRouter>
  </ToastProvider>,
);

beforeEach(() => {
  vi.clearAllMocks();
  sessionStorage.clear(); localStorage.clear();
  pricing.mockResolvedValue(catalog);
  vi.stubGlobal('fetch', () => Promise.resolve({ ok: true, json: async () => ({ country: 'IN' }) }));
});

describe('pricing cards', () => {
  it('shows the trial length, the price after the trial and a Start Free Trial button; a plan without a trial keeps Choose', async () => {
    at('/');
    const pro = await screen.findByRole('article', { name: 'Professional' });
    expect(within(pro).getByText('Free trial available')).toBeInTheDocument();
    expect(within(pro).getByText('14 Days Free Trial')).toBeInTheDocument();
    expect(within(pro).getByText(/after the trial, upgrade to the paid plan \(₹399\.00 INR, billed monthly\)/i)).toBeInTheDocument();
    expect(within(pro).getByRole('link', { name: /start free trial/i })).toHaveAttribute('href', '/register?plan=professional&interval=month&country=IN&trial=1');
    expect(within(pro).getByRole('link', { name: /or subscribe now/i })).toHaveAttribute('href', '/register?plan=professional&interval=month&country=IN');
    const starter = screen.getByRole('article', { name: 'Starter' });
    expect(within(starter).getByText('7 Days Free Trial')).toBeInTheDocument();
    const business = screen.getByRole('article', { name: 'Business' });
    expect(within(business).queryByText(/free trial/i)).toBeNull();
    expect(within(business).getByRole('link', { name: /choose business/i })).toHaveAttribute('href', '/register?plan=business&interval=month&country=IN');
  });
});

describe('Start Free Trial registration', () => {
  const fill = async () => {
    await userEvent.type(screen.getByLabelText('Full name'), 'Asha Rao');
    await userEvent.type(screen.getByLabelText('Email'), 'asha@example.com');
    await userEvent.type(screen.getByLabelText('Phone number'), '+91 98765 43210');
    await userEvent.type(screen.getByLabelText('Password'), 'a-long-password-1');
    await userEvent.type(screen.getByLabelText('Confirm password'), 'a-long-password-1');
    await userEvent.click(screen.getByLabelText(/i accept the/i));
  };

  it('shows the plan, the trial length and the post-trial price, and registers without any payment', async () => {
    registerTrial.mockResolvedValue({ registered: true, email: 'asha@example.com', trialDays: 7, verificationRequired: true });
    at('/register?plan=starter&interval=month&country=IN&trial=1');
    expect(await screen.findByRole('heading', { name: 'Start your free trial' })).toBeInTheDocument();
    const summary = screen.getByRole('complementary', { name: /free trial summary/i });
    expect(within(summary).getByText('Starter')).toBeInTheDocument();
    expect(within(summary).getByText('7 days')).toBeInTheDocument();
    expect(within(summary).getByText('₹0.00')).toBeInTheDocument();
    expect(within(summary).getByText('₹149.00')).toBeInTheDocument();
    await fill();
    await userEvent.click(screen.getByRole('button', { name: /start 7-day free trial/i }));
    await waitFor(() => expect(registerTrial).toHaveBeenCalledTimes(1));
    const body = registerTrial.mock.calls[0][0];
    expect(body).toMatchObject({ planCode: 'starter', interval: 'month', countryCode: 'IN', email: 'asha@example.com' });
    expect(body).not.toHaveProperty('trialDays');
    expect(registerPending).not.toHaveBeenCalled();
    expect(createOrder).not.toHaveBeenCalled();
    expect(openCheckout).not.toHaveBeenCalled();
    expect(await screen.findByRole('heading', { name: 'Check your email' })).toBeInTheDocument();
    expect(screen.getByText(/starts as soon as you verify your email/i)).toBeInTheDocument();
    expect(screen.getByText('asha@example.com')).toBeInTheDocument();
  });

  it('a customer who already had a trial is told so and offered the paid flow', async () => {
    registerTrial.mockRejectedValue({ response: { status: 409, data: { error: { code: 'TRIAL_ALREADY_USED', message: 'A free trial has already been used with this email address. Subscribe to a plan to continue.' } } } });
    at('/register?plan=starter&interval=month&country=IN&trial=1');
    await screen.findByRole('heading', { name: 'Start your free trial' });
    await fill();
    await userEvent.click(screen.getByRole('button', { name: /start 7-day free trial/i }));
    expect(await screen.findByText(/already been used with this email/i)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /subscribe to starter/i })).toHaveAttribute('href', '/register?plan=starter&interval=month&country=IN');
  });

  it('a plan with no trial offers the paid flow instead of a trial form', async () => {
    at('/register?plan=business&interval=month&country=IN&trial=1');
    expect(await screen.findByText(/business has no free trial in india/i)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /subscribe to business/i })).toBeInTheDocument();
    expect(screen.queryByLabelText('Email')).toBeNull();
  });
});

describe('trial card', () => {
  const trial = (over = {}) => ({
    unavailable: false, status: 'trialing', planCode: 'professional', planName: 'Professional', daysTotal: 14, daysExtended: 0,
    startedAt: '2026-12-01T05:00:00Z', endsAt: '2026-12-15T05:00:00Z', remainingDays: 10, warning: false, ended: false, graceEndsAt: null, onHold: false, canUpgrade: true,
    billingInterval: 'month', country: 'IN', currency: 'INR', exponent: 2, amountMinor: 39900, taxMinor: 0, totalMinor: 39900, ...over,
  });
  const show = (t, notices = []) => render(<ToastProvider><MemoryRouter><TrialCard subscription={{ trial: t }} notices={notices} onChanged={() => {}} /></MemoryRouter></ToastProvider>);

  it('shows status, dates in the user timezone, remaining days, price and Upgrade Now', () => {
    show(trial());
    expect(screen.getByRole('heading', { name: 'Your Professional Trial' })).toBeInTheDocument();
    const card = screen.getByRole('heading', { name: 'Your Professional Trial' }).closest('section, article, div');
    expect(within(card.parentElement).getByText('Trial status').nextSibling).toHaveTextContent('Active');
    expect(screen.getByText('1 December 2026')).toBeInTheDocument();
    expect(screen.getByText('15 December 2026')).toBeInTheDocument();
    expect(screen.getByText('10', { selector: 'strong' })).toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: /trial days remaining/i })).toHaveAttribute('aria-valuenow', '10');
    expect(screen.getByText(/₹399\.00/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Upgrade Now' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('warns when three days or fewer remain', () => {
    show(trial({ remainingDays: 3, warning: true }));
    expect(screen.getByRole('alert')).toHaveTextContent(/only 3 days left/i);
  });

  it('after expiry says the trial ended and still offers the upgrade', () => {
    show(trial({ status: 'expired', remainingDays: 0, ended: true }));
    expect(screen.getByRole('alert')).toHaveTextContent(/free trial ended on 15 December 2026/i);
    expect(screen.getByRole('button', { name: 'Upgrade Now' })).toBeInTheDocument();
    expect(screen.queryByRole('progressbar')).toBeNull();
  });

  it('a trial stopped by the team cannot be upgraded here', () => {
    show(trial({ status: 'suspended', remainingDays: 0, onHold: true, canUpgrade: false }));
    expect(screen.getByRole('alert')).toHaveTextContent(/stopped by our team/i);
    expect(screen.queryByRole('button', { name: 'Upgrade Now' })).toBeNull();
  });

  it('renders nothing for a paid subscriber', () => {
    render(<ToastProvider><MemoryRouter><TrialCard subscription={{ trial: null }} /></MemoryRouter></ToastProvider>);
    expect(screen.queryByRole('heading')).toBeNull();
    expect(screen.queryByRole('button', { name: /upgrade/i })).toBeNull();
  });

  it('Upgrade Now shows the country price and tax, then pays through the existing checkout and verification', async () => {
    checkout.mockResolvedValue({ orderId: 'order_1', amount: 39900, currency: 'INR' });
    openCheckout.mockResolvedValue({ razorpay_order_id: 'order_1', razorpay_payment_id: 'pay_1', razorpay_signature: 'sig' });
    verify.mockResolvedValue({ status: 'paid' });
    show(trial());
    await userEvent.click(screen.getByRole('button', { name: 'Upgrade Now' }));
    const dialog = await screen.findByRole('dialog', { name: /upgrade to a paid plan/i });
    expect(await within(dialog).findByText('India (INR)')).toBeInTheDocument();
    expect(within(dialog).getByText(/include applicable taxes/i)).toBeInTheDocument();
    expect(within(dialog).getByText('Monthly')).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: /pay ₹399\.00/i }));
    await waitFor(() => expect(verify).toHaveBeenCalledWith({ razorpay_order_id: 'order_1', razorpay_payment_id: 'pay_1', razorpay_signature: 'sig' }));
    expect(checkout).toHaveBeenCalledWith({ planCode: 'professional', interval: 'month', countryCode: 'IN', expectedTotalMinor: 39900, expectedCurrency: 'INR' });
  });
});
