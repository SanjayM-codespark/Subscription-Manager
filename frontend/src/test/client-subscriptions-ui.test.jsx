import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { vi, it, expect } from 'vitest';

const { create, fromBillingRow } = vi.hoisted(() => ({
  create: vi.fn(() => Promise.resolve({ id: 'x1' })), fromBillingRow: vi.fn(() => Promise.resolve({ id: 'i1' })),
}));
const auth = { workspace: { id: 'w1', type: 'company', defaultCurrency: 'MYR', timezone: 'UTC' }, can: () => true };
const toast = { success: vi.fn(), error: vi.fn() };
vi.mock('../features/auth/AuthContext.jsx', () => ({ useAuth: () => auth }));
vi.mock('../components/common/Toast.jsx', () => ({ useToast: () => toast }));
vi.mock('../api/index.js', () => ({
  workspaces: { members: () => Promise.resolve([]) },
  invoices: { fromBillingRow },
  clientDocuments: { list: () => Promise.resolve([]), checklist: () => Promise.resolve([]) },
  subscriptionReminders: { forSubscription: () => Promise.resolve({ enabled: false, renewalRuleId: null, paymentRuleId: null, rules: [], upcoming: [] }) },
  business: {
    clients: { options: () => Promise.resolve([{ id: 'c1', name: 'Mr. Kumar', status: 'active' }]) },
    catalogue: {
      options: () => Promise.resolve([{ id: 's1', name: 'Unit Rental', code: 'RENT' }]),
      get: () => Promise.resolve({ defaultPrice: '1000.00', billingCycle: 'monthly', termMonths: 12, currency: 'MYR', taxApplicable: false,
        fields: [{ label: 'Unit', type: 'text', options: [], required: true }] }),
    },
    subscriptions: {
      create,
      get: () => Promise.resolve({ id: 'x1', status: 'active', clientName: 'Mr. Kumar', serviceName: 'Unit Rental', serviceCode: 'RENT', fields: [], details: {},
        currency: 'MYR', quantity: '1.00', unitPrice: '1000.00', discountAmount: '0.00', taxAmount: '0.00', taxRate: '0.00', totalAmount: '1000.00',
        billingCycle: 'monthly', billingMode: 'advance', startDate: '2027-01-01', expiryDate: '2027-12-31', firstInvoiceDate: '2026-12-25' }),
      schedule: () => Promise.resolve([
        { id: 'r1', periodNo: 1, periodStart: '2027-01-01', periodEnd: '2027-01-31', invoiceDate: '2026-12-25', dueDate: '2027-01-01', amount: '1000.00', currency: 'MYR', status: 'scheduled' },
        { id: 'r2', periodNo: 2, periodStart: '2027-02-01', periodEnd: '2027-02-28', invoiceDate: '2027-01-25', dueDate: '2027-02-01', amount: '1000.00', currency: 'MYR', status: 'void' },
      ]),
    },
  },
}));

import { SubscriptionDetailPage, SubscriptionFormPage, termExpiry } from '../features/subscriptions/SubscriptionPages.jsx';

it('expiry matches the server rules, including month ends', () => {
  expect(termExpiry('2027-01-01', 12)).toBe('2027-12-31');
  expect(termExpiry('2027-01-15', 1)).toBe('2027-02-14');
  expect(termExpiry('2027-01-31', 1)).toBe('2027-02-28');
  expect(termExpiry('2028-02-29', 12)).toBe('2029-02-28');
  expect(termExpiry('2027-11-30', 3)).toBe('2028-02-29');
  expect(termExpiry('2027-01-01', null)).toBe('');
});

it('choosing a service fills price and detail fields, and activating sends them', async () => {
  render(<MemoryRouter><SubscriptionFormPage /></MemoryRouter>);
  await userEvent.selectOptions(await screen.findByLabelText(/^Client/), 'c1');
  await userEvent.selectOptions(screen.getByLabelText(/^Service/), 's1');
  await userEvent.type(await screen.findByLabelText(/^Unit \*/), 'A-12');
  expect(screen.getByLabelText(/Unit price/)).toHaveValue('1000.00');
  await userEvent.click(screen.getByRole('button', { name: 'Activate subscription' }));
  expect(create).toHaveBeenCalledWith('w1', expect.objectContaining({
    clientId: 'c1', serviceId: 's1', activate: true, details: { Unit: 'A-12' }, unitPrice: '1000.00', billingCycle: 'monthly', expiryDate: null,
  }));
});

it('the subscription page lists the billing rows and totals only the ones still owed', async () => {
  render(<MemoryRouter><SubscriptionDetailPage /></MemoryRouter>);
  expect(await screen.findByText(/Total for the term:.*1,000\.00/)).toBeInTheDocument();
  expect(screen.getByText('Void')).toBeInTheDocument();
  expect(screen.getByText('Scheduled')).toBeInTheDocument();
});

it('a scheduled billing row can be turned into an invoice; a void one cannot', async () => {
  render(<MemoryRouter><SubscriptionDetailPage /></MemoryRouter>);
  const buttons = await screen.findAllByRole('button', { name: 'Create invoice' });
  expect(buttons).toHaveLength(1);
  await userEvent.click(buttons[0]);
  expect(fromBillingRow).toHaveBeenCalledWith('w1', 'r1');
});
