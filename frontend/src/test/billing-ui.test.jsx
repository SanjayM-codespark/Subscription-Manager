import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

const pricing = vi.fn();
const registerPending = vi.fn();
const createOrder = vi.fn();
const verify = vi.fn();
const status = vi.fn();
const requote = vi.fn();
const openCheckout = vi.fn();
const detect = vi.fn(); // api.country.is

// the server supplies perMonthMinor and savingPercent; the page only shows them
const price = (amountMinor, currency, interval = 'month', extra = {}) => ({ interval, currency, exponent: 2, amountMinor, taxMinor: 0, totalMinor: amountMinor, taxInclusive: true, taxLabel: null, taxRatePercent: null, taxNote: 'Prices include applicable taxes.', perMonthMinor: interval === 'year' ? Math.round(amountMinor / 12) : amountMinor, perMonthExact: interval === 'year' ? amountMinor % 12 === 0 : true, savingPercent: interval === 'year' ? 16 : null, ...extra });
const plansFor = (c) => ({
  requestedCountry: c, fallbackUsed: false, unavailable: false,
  market: { countryCode: c, name: c === 'US' ? 'United States' : 'India', currency: c === 'US' ? 'USD' : 'INR', exponent: 2, callingCode: c === 'US' ? '+1' : '+91', taxLabel: null, taxNote: null, taxRatePercent: null },
  plans: [
    { code: 'starter', name: 'Starter', description: 'Essentials', recommended: false, intervals: ['month', 'year'], highlights: ['Up to 15 active renewals per workspace'], prices: { month: c === 'US' ? price(299, 'USD') : price(14900, 'INR'), year: c === 'US' ? price(2999, 'USD', 'year') : price(149900, 'INR', 'year') } },
    { code: 'professional', name: 'Professional', description: 'More', recommended: true, intervals: ['month', 'year'], highlights: ['Custom reminder schedule'], prices: { month: c === 'US' ? price(799, 'USD') : price(39900, 'INR'), year: null } },
  ],
});

vi.mock('../api/index.js', () => ({
  billing: {
    pricing: (...a) => pricing(...a),
    markets: () => Promise.resolve({ defaultCountry: 'IN', markets: [{ countryCode: 'IN', name: 'India', currency: 'INR' }, { countryCode: 'US', name: 'United States', currency: 'USD' }] }),
    registerPending: (...a) => registerPending(...a), createOrder: (...a) => createOrder(...a), verify: (...a) => verify(...a), status: (...a) => status(...a), requote: (...a) => requote(...a),
  },
}));
vi.mock('../features/billing/razorpay.js', () => ({ openCheckout: (...a) => openCheckout(...a) }));
vi.mock('../features/auth/AuthContext.jsx', () => ({ useAuth: () => ({ loading: false, user: null, login: vi.fn() }) }));

const { Landing } = await import('../pages/landing.jsx');
const { RegisterPage, CheckoutSuccessPage } = await import('../features/billing/SignUp.jsx');

const at = (path, ui = null) => render(
  <MemoryRouter initialEntries={[path]}>
    <Routes>
      <Route path="/" element={<Landing />} />
      <Route path="/register" element={<RegisterPage />} />
      <Route path="/checkout/success" element={<CheckoutSuccessPage />} />
      <Route path="/login" element={<p>login page</p>} />
    </Routes>
    {ui}
  </MemoryRouter>,
);

beforeEach(() => {
  vi.clearAllMocks();
  sessionStorage.clear(); localStorage.clear();
  // plans exist for India and the United States; any other country falls back to US prices, as the server does
  pricing.mockImplementation((c) => Promise.resolve(c === 'IN' || c === 'US' ? plansFor(c) : { ...plansFor('US'), requestedCountry: c ?? null, fallbackUsed: !!c }));
  detect.mockResolvedValue({ ok: true, json: async () => ({ ip: '203.0.113.7', country: 'IN' }) });
  vi.stubGlobal('fetch', (...a) => detect(...a));
});

describe('landing page', () => {
  it('has no way to create an account directly, keeps Sign in, and offers plans', async () => {
    at('/');
    expect(await screen.findByRole('heading', { name: /transparent pricing/i })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /create (a free )?account|sign up|register/i })).toBeNull();
    // "Get Started" is allowed because it only scrolls to the plans
    for (const a of screen.getAllByRole('link', { name: /get started|explore plans/i })) expect(a).toHaveAttribute('href', '#pricing');
    expect(screen.queryByText(/create a free account/i)).toBeNull();
    const links = screen.getAllByRole('link').map((a) => a.getAttribute('href') ?? '');
    expect(links.filter((h) => h === '/register')).toHaveLength(0);
    expect(screen.getAllByRole('link', { name: /login/i }).length).toBeGreaterThan(0);
    expect((await screen.findAllByRole('link', { name: /choose /i })).length).toBe(1); // yearly is shown first and Professional has no yearly price in this fixture
  });

  it('detects the visitor country from api.country.is and shows that country\'s plans, with no country selector', async () => {
    at('/');
    const starter = await screen.findByRole('article', { name: 'Starter' });
    expect(detect).toHaveBeenCalledTimes(1);
    expect(detect.mock.calls[0][0]).toBe('https://api.country.is/');
    expect(pricing).toHaveBeenLastCalledWith('IN');
    expect(screen.queryByRole('combobox', { name: /country/i })).toBeNull();
    // yearly is the default view: the monthly equivalent is the headline, the yearly total is stated underneath
    expect(screen.getByRole('button', { name: 'Yearly' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(starter).getByText('₹124.92')).toBeInTheDocument();
    expect(within(starter).getByText(/INR · per month/)).toBeInTheDocument();
    expect(within(starter).getByText(/billed yearly as/i)).toHaveTextContent('₹1,499.00');
    expect(within(starter).queryByText('₹1,499.00', { selector: '.plan-amount' })).toBeNull();
    expect(within(starter).getByText('Save 16%')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /choose starter/i })).toHaveAttribute('href', '/register?plan=starter&interval=year&country=IN');
    await userEvent.click(screen.getByRole('button', { name: 'Monthly' }));
    expect(within(screen.getByRole('article', { name: 'Starter' })).getByText('₹149.00')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /choose professional/i })).toHaveAttribute('href', '/register?plan=professional&interval=month&country=IN');
  });

  it('a visitor in the US sees dollar prices', async () => {
    detect.mockResolvedValue({ ok: true, json: async () => ({ ip: '198.51.100.2', country: 'US' }) });
    at('/');
    const starter = await screen.findByRole('article', { name: 'Starter' });
    expect(pricing).toHaveBeenLastCalledWith('US');
    expect(within(starter).getByText('$2.50')).toBeInTheDocument(); // 29.99 a year, per month as the server rounded it
    expect(within(starter).getByText(/USD · per month/)).toBeInTheDocument();
    expect(within(starter).getByText(/billed yearly as/i)).toHaveTextContent('$29.99');
  });

  it('a country without plans shows the default (US) plans and says so', async () => {
    detect.mockResolvedValue({ ok: true, json: async () => ({ ip: '192.0.2.9', country: 'ZW' }) });
    at('/');
    const starter = await screen.findByRole('article', { name: 'Starter' });
    expect(pricing).toHaveBeenLastCalledWith('ZW');
    expect(within(starter).getByText('$2.50')).toBeInTheDocument();
    expect(await screen.findByText(/not priced for ZW yet, so these are United States prices in USD/i)).toBeInTheDocument();
  });

  it('when the lookup fails the server default (US) is used and nothing breaks', async () => {
    detect.mockRejectedValue(new Error('offline'));
    at('/');
    const starter = await screen.findByRole('article', { name: 'Starter' });
    expect(pricing).toHaveBeenLastCalledWith(null); // no country: the server prices its default market
    expect(within(starter).getByText('$2.50')).toBeInTheDocument();
  });

  it('asks the lookup service once per session, not on every visit to the page', async () => {
    const first = at('/');
    await screen.findByRole('article', { name: 'Starter' });
    first.unmount();
    at('/');
    await screen.findByRole('article', { name: 'Starter' });
    expect(detect).toHaveBeenCalledTimes(1);
  });

  it('says so, instead of inventing a price, when a plan has no price for the chosen billing period', async () => {
    at('/');
    await screen.findByRole('article', { name: 'Professional' });
    const pro = screen.getByRole('article', { name: 'Professional' }); // yearly is the default and has no price here
    expect(within(pro).getByText(/not available in India for yearly billing/i)).toBeInTheDocument();
    expect(within(pro).getByRole('button', { name: 'Unavailable' })).toBeDisabled();
    expect(within(pro).queryByText(/₹0/)).toBeNull();
  });

  it('labels a fallback market when the visitor country has no prices', async () => {
    at('/?country=ZW');
    expect(await screen.findByText(/not priced for ZW yet/i)).toBeInTheDocument();
    expect(detect).not.toHaveBeenCalled(); // an explicit country in the address wins
  });
});

const fill = async () => {
  await userEvent.type(screen.getByLabelText('Full name'), 'Ann Lee');
  await userEvent.type(screen.getByLabelText('Email'), 'Ann@Example.com');
  await userEvent.type(screen.getByLabelText('Phone number'), '+91 98765 43210');
  await userEvent.type(screen.getByLabelText('Password'), 'long-enough-pass');
  await userEvent.type(screen.getByLabelText('Confirm password'), 'long-enough-pass');
  await userEvent.click(screen.getByRole('checkbox'));
};
const reg = (over = {}) => ({ registrationId: '11111111-1111-4111-8111-111111111111', resumeToken: 'token-token-token', expiresAt: '2030-01-01', quote: { plan: { code: 'professional', name: 'Professional' }, interval: 'month', countryCode: 'IN', countryName: 'India', currency: 'INR', exponent: 2, amountMinor: 39900, taxMinor: 0, totalMinor: 39900, taxInclusive: true, taxLabel: null, taxNote: null }, ...over });

describe('registration and payment', () => {
  it('without a plan the page goes back to the pricing section instead of offering a free sign-up', async () => {
    at('/register');
    await waitFor(() => expect(screen.queryByLabelText('Full name')).toBeNull());
  });

  it('shows the plan summary with the server price and never sends an amount of its own', async () => {
    registerPending.mockResolvedValue(reg());
    createOrder.mockResolvedValue({ orderId: 'order_1', keyId: 'rzp_test_x', amount: 39900, currency: 'INR', prefill: {} });
    openCheckout.mockResolvedValue({ razorpay_order_id: 'order_1', razorpay_payment_id: 'pay_1', razorpay_signature: 's'.repeat(64) });
    verify.mockResolvedValue({ status: 'paid', activated: true });
    at('/register?plan=professional&interval=month&country=IN');
    const summary = await screen.findByRole('complementary', { name: /order summary/i });
    expect(within(summary).getByText('Professional')).toBeInTheDocument();
    expect(within(summary).getAllByText(/₹399\.00/).length).toBeGreaterThan(0);
    await fill();
    await userEvent.click(screen.getByRole('button', { name: /continue to payment/i }));
    await waitFor(() => expect(verify).toHaveBeenCalled());
    const body = registerPending.mock.calls[0][0];
    expect(body).toMatchObject({ planCode: 'professional', interval: 'month', countryCode: 'IN', email: 'Ann@Example.com', acceptTerms: true, expectedTotalMinor: 39900, expectedCurrency: 'INR' });
    expect(Object.keys(body).filter((k) => /^(amount|price|total|currency)/i.test(k))).toEqual([]); // only the "expected" staleness hints
    expect(createOrder.mock.calls[0][0]).toMatchObject({ registrationId: reg().registrationId, expectedTotalMinor: 39900 });
    expect(verify.mock.calls[0][0]).toMatchObject({ razorpay_payment_id: 'pay_1', resumeToken: 'token-token-token' });
  });

  it('shows no success until the server confirms: a closed payment window leaves the account uncreated and offers a retry', async () => {
    registerPending.mockResolvedValue(reg());
    createOrder.mockResolvedValue({ orderId: 'order_1', keyId: 'k', amount: 39900, currency: 'INR', prefill: {} });
    openCheckout.mockRejectedValue({ dismissed: true });
    at('/register?plan=professional&interval=month&country=IN');
    await screen.findByLabelText('Full name');
    await fill();
    await userEvent.click(screen.getByRole('button', { name: /continue to payment/i }));
    expect(await screen.findByText(/window was closed before the payment was completed/i)).toBeInTheDocument();
    expect(verify).not.toHaveBeenCalled();
    expect(screen.queryByText(/payment confirmed/i)).toBeNull();
    // retry uses the same registration; nothing is created twice
    openCheckout.mockResolvedValue({ razorpay_order_id: 'order_1', razorpay_payment_id: 'pay_2', razorpay_signature: 's'.repeat(64) });
    verify.mockResolvedValue({ status: 'paid', activated: true });
    await userEvent.click(screen.getByRole('button', { name: /continue to payment/i }));
    await waitFor(() => expect(verify).toHaveBeenCalledTimes(1));
    expect(registerPending).toHaveBeenCalledTimes(1);
  });

  it('a declined payment reported by the server stays on the form with the reason', async () => {
    registerPending.mockResolvedValue(reg());
    createOrder.mockResolvedValue({ orderId: 'order_1', keyId: 'k', amount: 39900, currency: 'INR', prefill: {} });
    openCheckout.mockResolvedValue({ razorpay_order_id: 'order_1', razorpay_payment_id: 'pay_x', razorpay_signature: 's'.repeat(64) });
    verify.mockRejectedValue({ response: { status: 402, data: { error: { code: 'PAYMENT_FAILED', message: 'Payment declined by the bank' } } } });
    at('/register?plan=professional&interval=month&country=IN');
    await screen.findByLabelText('Full name');
    await fill();
    await userEvent.click(screen.getByRole('button', { name: /continue to payment/i }));
    expect(await screen.findByText('Payment declined by the bank')).toBeInTheDocument();
    expect(screen.queryByText(/your account is active/i)).toBeNull();
  });

  it('a changed price is shown before anything is charged', async () => {
    registerPending.mockRejectedValue({ response: { status: 409, data: { error: { code: 'PRICE_CHANGED', message: 'The price changed. Please review the new amount before paying.', details: { quote: { totalMinor: 49900, currency: 'INR', exponent: 2 } } } } } });
    at('/register?plan=professional&interval=month&country=IN');
    await screen.findByLabelText('Full name');
    await fill();
    await userEvent.click(screen.getByRole('button', { name: /continue to payment/i }));
    expect(await screen.findByText(/new price is ₹499\.00/i)).toBeInTheDocument();
    expect(createOrder).not.toHaveBeenCalled();
    expect(pricing.mock.calls.length).toBeGreaterThan(1); // prices were reloaded
  });

  it('an email that already has an account is sent to sign in, not registered twice', async () => {
    registerPending.mockRejectedValue({ response: { status: 409, data: { error: { code: 'EMAIL_EXISTS', message: 'exists' } } } });
    at('/register?plan=starter&interval=month&country=IN');
    await screen.findByLabelText('Full name');
    await fill();
    await userEvent.click(screen.getByRole('button', { name: /continue to payment/i }));
    expect(await screen.findByText(/account with this email already exists/i)).toBeInTheDocument();
    expect(within(screen.getByRole('alert')).getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/login');
    expect(createOrder).not.toHaveBeenCalled();
  });

  it('shows the country the plan was priced in as plain text, with no country picker', async () => {
    at('/register?plan=professional&interval=month&country=US');
    const summary = await screen.findByRole('complementary', { name: /order summary/i });
    expect(within(summary).getByText('United States')).toBeInTheDocument();
    expect(within(summary).queryByRole('combobox')).toBeNull();
    expect(detect).not.toHaveBeenCalled();
  });
});

describe('checkout result page', () => {
  const stored = { registrationId: reg().registrationId, resumeToken: 'token-token-token', email: 'ann@example.com' };
  it('shows confirmation and Continue to Login only after the server reports the account active', async () => {
    sessionStorage.setItem('rm.registration', JSON.stringify(stored));
    status.mockResolvedValue({ registration: 'activated', activated: true, payment: 'paid' });
    at('/checkout/success');
    expect(screen.getAllByText(/confirming your payment/i).length).toBeGreaterThan(0);
    expect(await screen.findByRole('link', { name: /continue to login/i })).toHaveAttribute('href', '/login');
    expect(screen.getByText(/ann@example\.com/)).toBeInTheDocument();
    expect(sessionStorage.getItem('rm.registration')).toBeNull();
  });

  it('shows a failure, not a success, when the payment failed', async () => {
    sessionStorage.setItem('rm.registration', JSON.stringify(stored));
    status.mockResolvedValue({ registration: 'payment_failed', activated: false, payment: 'failed', failureReason: 'Insufficient funds' });
    at('/checkout/success');
    expect(await screen.findByText('Insufficient funds')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /continue to login/i })).toBeNull();
    expect(screen.queryByText(/your account is active/i)).toBeNull();
  });

  it('with nothing in progress it never claims a payment succeeded', () => {
    at('/checkout/success');
    expect(screen.queryByText(/payment confirmed/i)).toBeNull();
  });
});
