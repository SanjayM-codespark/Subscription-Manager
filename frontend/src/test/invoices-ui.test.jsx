import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { can as canDo } from '../utils/permissions.js';

const api = {
  list: vi.fn(), get: vi.fn(), pay: vi.fn(), issue: vi.fn(), cancel: vi.fn(), send: vi.fn(), settings: vi.fn(), billableTerms: vi.fn(),
  pdfUrl: () => '/pdf', pdfBlob: vi.fn(), uploadProof: vi.fn(),
};
let role = 'owner';

vi.mock('../api/index.js', () => ({
  invoices: api,
  business: { clients: { options: async () => [{ id: 'c1', name: 'Globex' }] }, categories: { list: async () => [] } },
  workspaces: { members: async () => [] },
}));
vi.mock('../features/auth/AuthContext.jsx', () => ({
  useAuth: () => ({ workspace: { id: 'w1', timezone: 'UTC', currency: 'INR', role, type: 'company' }, can: (p) => canDo(role, p) }),
}));
vi.mock('../components/common/Toast.jsx', () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn() }) }));

const { InvoicesPage, InvoiceDetailPage } = await import('../features/invoices/InvoicesPages.jsx');

const inv = (over = {}) => ({
  id: 'i1', number: 7, invoiceNumber: 'INV-2026-0001', invoiceType: 'tax_invoice', status: 'issued', displayStatus: 'overdue', clientId: 'c1', clientName: 'Globex',
  invoiceDate: '2026-10-01', dueDate: '2026-10-15', currency: 'INR', taxMode: 'gst', taxLabel: 'Tax', supplyType: 'intra', subtotal: '1000.00', discountTotal: '0.00',
  taxableAmount: '1000.00', cgstAmount: '90.00', sgstAmount: '90.00', igstAmount: '0.00', taxTotal: '180.00', grandTotal: '1180.00', amountPaid: '0.00', balanceDue: '1180.00',
  renewalReference: 'SVC-0001 · Term 1', createdAt: '2026-10-01T00:00:00Z', items: [], payments: [], emails: [], history: [], customer: { companyName: 'Globex' },
  amountInWords: 'Indian Rupees One Thousand One Hundred Eighty Only', queuedEmails: 0, ...over,
});

const at = (path, el) => render(<MemoryRouter initialEntries={[path]}><Routes><Route path="/app/business/invoices" element={el} /><Route path="/app/business/invoices/:invoiceId" element={el} /></Routes></MemoryRouter>);

beforeEach(() => { vi.clearAllMocks(); role = 'owner'; });

describe('invoice management', () => {
  it('lists invoices with their numbers, amounts, balance and status', async () => {
    api.list.mockResolvedValue({ items: [inv(), inv({ id: 'i2', number: 8, invoiceNumber: null, status: 'draft', displayStatus: 'draft' })], totals: [], meta: { page: 1, pageSize: 10, total: 2, totalPages: 1 } });
    at('/app/business/invoices', <InvoicesPage />);
    expect(await screen.findByText('INV-2026-0001')).toBeInTheDocument();
    expect(screen.getByText('Draft #8')).toBeInTheDocument();
    expect(within(screen.getByRole('table')).getByText('Overdue')).toBeInTheDocument();
    expect(screen.getAllByText('SVC-0001 · Term 1')).toHaveLength(2);
    expect(screen.queryByRole('link', { name: /new invoice/i })).toBeNull();
    expect(screen.getByRole('link', { name: /edit draft #8/i })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /edit inv-2026-0001/i })).toBeNull();
  });

  it('a member can read invoices but sees no actions that would be refused', async () => {
    role = 'member';
    api.get.mockResolvedValue(inv());
    at('/app/business/invoices/i1', <InvoiceDetailPage />);
    expect(await screen.findByRole('heading', { name: 'INV-2026-0001' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /download pdf/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /record payment/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /cancel invoice/i })).toBeNull();
  });

  it('records a part payment, refusing more than the balance', async () => {
    api.get.mockResolvedValue(inv());
    api.pay.mockResolvedValue({ payment: { id: 'p1' }, invoice: { status: 'partially_paid' } });
    at('/app/business/invoices/i1', <InvoiceDetailPage />);
    await userEvent.click(await screen.findByRole('button', { name: /record payment/i }));
    const dialog = screen.getByRole('dialog');
    const amount = within(dialog).getByLabelText(/amount received/i);
    expect(amount).toHaveValue('1180.00');
    await userEvent.clear(amount);
    await userEvent.type(amount, '5000');
    await userEvent.click(within(dialog).getByRole('button', { name: /record payment/i }));
    expect(await within(dialog).findByText(/at most/i)).toBeInTheDocument();
    expect(api.pay).not.toHaveBeenCalled();
    await userEvent.clear(amount);
    await userEvent.type(amount, '500');
    await userEvent.click(within(dialog).getByRole('button', { name: /record payment/i }));
    await waitFor(() => expect(api.pay).toHaveBeenCalledWith('w1', 'i1', expect.objectContaining({ amount: '500', method: 'bank_transfer' })));
  });

  it('a draft can be issued, is not emailed, and an issued invoice with payments cannot be cancelled', async () => {
    api.get.mockResolvedValueOnce(inv({ invoiceNumber: null, status: 'draft', displayStatus: 'draft' }));
    api.issue.mockResolvedValue(inv());
    const { unmount } = at('/app/business/invoices/i1', <InvoiceDetailPage />);
    expect(await screen.findByRole('button', { name: /issue invoice/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /send invoice email/i })).toBeNull();
    expect(screen.getByRole('button', { name: /discard draft/i })).toBeInTheDocument();
    unmount();
    api.get.mockResolvedValueOnce(inv({ status: 'partially_paid', displayStatus: 'partially_paid', amountPaid: '100.00', balanceDue: '1080.00', emails: [{ id: 'e', kind: 'invoice', recipient: 'a@b.c', status: 'sent', createdAt: '2026-10-02T00:00:00Z' }] }));
    at('/app/business/invoices/i1', <InvoiceDetailPage />);
    expect(await screen.findByRole('button', { name: /resend email/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /cancel invoice/i })).toBeNull();
  });
});
