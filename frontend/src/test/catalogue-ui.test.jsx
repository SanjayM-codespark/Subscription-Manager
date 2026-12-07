import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { vi, it, expect } from 'vitest';

const { create, createRule, assignService } = vi.hoisted(() => ({
  create: vi.fn(() => Promise.resolve({ id: 's1' })), createRule: vi.fn((w, b) => Promise.resolve({ id: b.type })), assignService: vi.fn(() => Promise.resolve()),
}));
const auth = { workspace: { id: 'w1', type: 'company', defaultCurrency: 'MYR' }, can: () => true };
const toast = { success: vi.fn(), error: vi.fn() };
vi.mock('../features/auth/AuthContext.jsx', () => ({ useAuth: () => auth }));
vi.mock('../components/common/Toast.jsx', () => ({ useToast: () => toast }));
vi.mock('../api/index.js', () => ({ business: { categories: { list: () => Promise.resolve([]) }, catalogue: { create } }, subscriptionReminders: { overview: () => Promise.resolve({ rules: [] }), createRule, assignService }, serviceTasks: {} }));

import { CatalogueFormPage } from '../features/catalogue/CataloguePages.jsx';

it('a preset fills the form and the service is saved with its fields and documents', async () => {
  render(<MemoryRouter><CatalogueFormPage /></MemoryRouter>);
  await userEvent.selectOptions(await screen.findByLabelText('Business type'), 'rental');
  expect(screen.getByLabelText(/Service name/)).toHaveValue('Unit Rental');
  await userEvent.type(screen.getByLabelText(/Default price/), '1000');
  await userEvent.click(screen.getByRole('button', { name: 'Save service' }));
  expect(create).toHaveBeenCalledWith('w1', expect.objectContaining({
    name: 'Unit Rental', code: 'RENT', billingCycle: 'monthly', termMonths: 12, defaultPrice: '1000',
    documents: ['Tenancy agreement', 'Stamping', 'Deposit receipt', 'Inventory list'],
  }));
  expect(create.mock.calls[0][1].fields).toHaveLength(5);
  await vi.waitFor(() => expect(assignService).toHaveBeenCalledWith('w1', 's1', { renewalRuleId: 'renewal', paymentRuleId: 'payment' }));
  expect(createRule.mock.calls[0][1].steps.map((s) => [s.offsetDays, s.template])).toEqual([
    [-90, 'upcoming_renewal'], [-60, 'upcoming_renewal'], [-30, 'upcoming_renewal'], [-7, 'final_reminder']]);
});
