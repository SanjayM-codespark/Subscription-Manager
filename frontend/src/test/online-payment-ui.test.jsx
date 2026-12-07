import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { http } from '../api/client.js';

vi.mock('../features/auth/AuthContext.jsx', () => ({ useAuth: () => ({ workspace: { id: 'w1' } }) }));
vi.mock('../components/common/Toast.jsx', () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn() }) }));
const openCheckout = vi.fn();
vi.mock('../features/billing/razorpay.js', () => ({ openCheckout: (...a) => openCheckout(...a) }));

const { OnlinePaymentCard } = await import('../features/invoices/OnlinePaymentCard.jsx');
const { PortalPage } = await import('../features/portal/PortalPage.jsx');
const ok = (data) => ({ data: { success: true, data } });

describe('online payment', () => {
  beforeEach(() => { vi.restoreAllMocks(); openCheckout.mockReset(); sessionStorage.clear(); });

  it('never shows a saved secret and keeps it when the field is left empty', async () => {
    vi.spyOn(http, 'get').mockResolvedValue(ok({ enabled: false, keyId: 'rzp_test_abc123456', hasSecret: true, hasWebhookSecret: false, mode: 'test', webhookUrl: 'https://x/hook', encryptionReady: true }));
    const put = vi.spyOn(http, 'put').mockResolvedValue(ok({}));
    render(<OnlinePaymentCard />);
    expect(await screen.findByLabelText('Key Secret')).toHaveValue('');
    await userEvent.click(screen.getByLabelText('Let clients pay online'));
    await userEvent.click(screen.getByRole('button', { name: 'Save online payment' }));
    await waitFor(() => expect(put).toHaveBeenCalled());
    expect(put.mock.calls[0][1]).toEqual({ enabled: true, keyId: 'rzp_test_abc123456', keySecret: null, webhookSecret: null });
  });

  it('pays an invoice and sends the proof to the server', async () => {
    const data = { company: { name: 'Spider India' }, clientName: 'Mr. Kumar', onlinePayment: true, subscriptions: [], receipts: [], documents: [], quotations: [],
      invoices: [{ id: 'i1', number: 'INV-1', date: '2026-12-01', dueDate: '2026-12-08', total: '500.00', balance: '500.00', currency: 'INR', status: 'issued' }] };
    vi.spyOn(http, 'get').mockResolvedValue(ok(data));
    const proof = { razorpay_order_id: 'order_1', razorpay_payment_id: 'pay_1', razorpay_signature: 'sig' };
    openCheckout.mockResolvedValue(proof);
    const post = vi.spyOn(http, 'post').mockResolvedValueOnce(ok({ orderId: 'order_1' })).mockResolvedValueOnce(ok(data));
    render(<MemoryRouter initialEntries={['/portal#tok']}><PortalPage /></MemoryRouter>);
    await userEvent.click(await screen.findByRole('button', { name: 'Pay INV-1' }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(post.mock.calls[0][0]).toBe('/portal/invoices/i1/pay');
    expect(post.mock.calls[1].slice(0, 2)).toEqual(['/portal/payments/verify', proof]);
  });
});
