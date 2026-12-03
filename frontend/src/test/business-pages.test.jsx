import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { vi, it, expect } from 'vitest';

vi.mock('../features/auth/AuthContext.jsx', () => ({
  useAuth: () => ({ workspace: { id: 'w1', type: 'company', role: 'owner', defaultCurrency: 'INR', timezone: 'UTC' }, can: () => true, user: { id: 'u' } }),
}));
vi.mock('../components/common/Toast.jsx', () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn() }) }));
vi.mock('../api/index.js', () => ({
  workspaces: {},
  business: {
    categories: {
      list: () => Promise.resolve([
        { id: 'c1', number: 1, name: 'Domain Registration', isSystem: true, isActive: true, services: 0 },
        { id: 'c2', number: 2, name: 'Penetration Testing', isSystem: false, isActive: true, services: 2 },
      ]),
    },
  },
}));

import { ServiceCategoriesPage } from '../features/clients/BusinessPages.jsx';

it('service categories page renders while loading and lists default and own categories', async () => {
  render(<MemoryRouter><ServiceCategoriesPage /></MemoryRouter>);
  // the first render happens before the list arrives: it must not crash
  expect(screen.getByRole('heading', { name: /Service Categories/ })).toBeInTheDocument();
  expect(await screen.findByText('Domain Registration')).toBeInTheDocument();
  expect(screen.getByText('Penetration Testing')).toBeInTheDocument();
  expect(screen.getByText('Default')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /Add category/ })).toBeInTheDocument();
});

import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { Field, Modal } from '../components/common/ui.jsx';

it('typing in a dialog keeps focus in the field (the dialog does not steal it on re-render)', async () => {
  function Host() {
    const [name, setName] = useState('');
    return <Modal title="Add contact" onClose={() => {}}><Field label="Name" value={name} onChange={(e) => setName(e.target.value)} /></Modal>;
  }
  render(<Host />);
  const input = screen.getByLabelText('Name');
  await userEvent.click(input);
  await userEvent.type(input, 'Asha Rao');
  expect(input).toHaveValue('Asha Rao');
  expect(input).toHaveFocus();
});

import { CurrencyField, currencyOptions } from '../components/common/CurrencyField.jsx';

it('currency drop-down lists every currency, common ones first, and keeps a saved value', () => {
  const opts = currencyOptions();
  expect(opts.length).toBeGreaterThan(100);
  expect(opts.slice(0, 3).map((o) => o.code)).toEqual(['INR', 'USD', 'EUR']);
  expect(opts.find((o) => o.code === 'JPY').label).toBe('JPY – Japanese Yen');
  render(<CurrencyField label="Currency" current="XYZ" defaultValue="XYZ" />);
  const select = screen.getByLabelText('Currency');
  expect(select.tagName).toBe('SELECT');
  expect(select).toHaveValue('XYZ');
});
