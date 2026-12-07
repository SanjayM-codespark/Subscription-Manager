import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { http } from '../api/client.js';

vi.mock('../components/common/Toast.jsx', () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn() }) }));

const { PortalPage } = await import('../features/portal/PortalPage.jsx');
const quotation = { id: 'q1', number: 'QT-0001', service: 'Tuition', startDate: '2027-01-01', expiryDate: '2027-12-31', termTotal: '1200.00', currency: 'INR', validUntil: '2026-12-31', status: 'open', lapsed: false };
const data = { company: { name: 'Spider India' }, clientName: 'Mr. Kumar', subscriptions: [], invoices: [], receipts: [], documents: [], quotations: [quotation] };
const open = (url) => render(<MemoryRouter initialEntries={[url]}><PortalPage /></MemoryRouter>);

describe('client portal', () => {
  beforeEach(() => { vi.restoreAllMocks(); sessionStorage.clear(); });

  it('sends the secret from the link as a header and asks before approving', async () => {
    const get = vi.spyOn(http, 'get').mockResolvedValue({ data: { success: true, data } });
    const post = vi.spyOn(http, 'post').mockResolvedValue({ data: { success: true, data } });
    open('/portal#secret123');
    await screen.findByText('QT-0001');
    expect(get).toHaveBeenCalledWith('/portal', { headers: { 'X-Portal-Token': 'secret123' } });
    await userEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(post).not.toHaveBeenCalled();
    const buttons = screen.getAllByRole('button', { name: 'Approve' });
    await userEvent.click(buttons[buttons.length - 1]);
    await waitFor(() => expect(post).toHaveBeenCalledWith('/portal/quotations/q1/decision', { status: 'approved' }, { headers: { 'X-Portal-Token': 'secret123' } }));
  });

  it('says why a dead link does not open', async () => {
    vi.spyOn(http, 'get').mockRejectedValue({ response: { status: 404, data: { error: { message: 'This link is not valid any more. Ask for a new one.' } } } });
    open('/portal#old');
    expect(await screen.findByRole('alert')).toHaveTextContent('not valid any more');
  });
});
