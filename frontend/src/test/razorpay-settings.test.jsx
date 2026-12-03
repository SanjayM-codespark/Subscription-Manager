import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const razorpay = vi.fn();
const save = vi.fn();
const test = vi.fn();
const remove = vi.fn();
vi.mock('../api/index.js', () => ({ platform: { razorpay: (...a) => razorpay(...a), saveRazorpay: (...a) => save(...a), testRazorpay: (...a) => test(...a), removeRazorpay: (...a) => remove(...a) } }));
vi.mock('../components/common/Toast.jsx', () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn() }) }));

const { RazorpaySettings } = await import('../features/platform-admin/RazorpaySettings.jsx');
const status = (over = {}) => ({ keyId: null, mode: null, source: 'none', keySecretSet: false, webhookSecretSet: false, webhookSource: 'none', adminKeysSaved: false, updatedAt: null, encryptionConfigured: true, ...over });
beforeEach(() => vi.clearAllMocks());

describe('Razorpay settings in System configuration', () => {
  it('starts empty, keeps Save disabled until the Key ID and Secret are valid, and sends exactly what was typed', async () => {
    const saved = status({ source: 'admin', keyId: 'rzp_test_abc12345', mode: 'test', keySecretSet: true, adminKeysSaved: true, updatedAt: '2026-01-01T00:00:00Z' });
    razorpay.mockResolvedValueOnce(status()).mockResolvedValue(saved); // the page reloads its status after saving
    save.mockResolvedValue(status({ source: 'admin', keyId: 'rzp_test_abc12345', mode: 'test', keySecretSet: true, adminKeysSaved: true, updatedAt: '2026-01-01T00:00:00Z' }));
    render(<RazorpaySettings />);
    expect(await screen.findByText(/not configured/i)).toBeInTheDocument();
    const saveBtn = screen.getByRole('button', { name: /save keys/i });
    expect(saveBtn).toBeDisabled();
    await userEvent.type(screen.getByLabelText('Key ID'), 'rzp_test_abc12345');
    expect(saveBtn).toBeDisabled(); // a new key needs its secret
    await userEvent.type(screen.getByLabelText('Key Secret'), 'a-long-enough-secret');
    expect(saveBtn).toBeEnabled();
    await userEvent.click(saveBtn);
    await waitFor(() => expect(save).toHaveBeenCalledWith({ keyId: 'rzp_test_abc12345', keySecret: 'a-long-enough-secret', webhookSecret: undefined, clearWebhookSecret: undefined }));
    expect(await screen.findByText(/using the keys saved here/i)).toBeInTheDocument();
    expect(screen.getByText(/test mode: no real money/i)).toBeInTheDocument();
  });

  it('never shows a saved secret: the box is empty with a "saved" hint and Save works without retyping it', async () => {
    razorpay.mockResolvedValue(status({ source: 'admin', keyId: 'rzp_test_abc12345', mode: 'test', keySecretSet: true, adminKeysSaved: true, webhookSecretSet: true, webhookSource: 'admin', updatedAt: '2026-01-01T00:00:00Z' }));
    save.mockResolvedValue(status({ source: 'admin', keyId: 'rzp_test_abc12345', mode: 'test', keySecretSet: true, adminKeysSaved: true, updatedAt: '2026-01-02T00:00:00Z' }));
    render(<RazorpaySettings />);
    const secret = await screen.findByLabelText('Key Secret');
    expect(secret).toHaveValue('');
    expect(secret).toHaveAttribute('placeholder', expect.stringMatching(/saved/i));
    const saveBtn = screen.getByRole('button', { name: /save keys/i });
    expect(saveBtn).toBeEnabled();
    // changing the Key ID means the old secret no longer applies
    await userEvent.type(screen.getByLabelText('Key ID'), 'x');
    expect(saveBtn).toBeDisabled();
  });

  it('explains what to do when the server cannot encrypt secrets yet', async () => {
    razorpay.mockResolvedValue(status({ encryptionConfigured: false }));
    render(<RazorpaySettings />);
    expect(await screen.findByText(/SETTINGS_ENCRYPTION_KEY/)).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('Key ID'), 'rzp_test_abc12345');
    await userEvent.type(screen.getByLabelText('Key Secret'), 'a-long-enough-secret');
    expect(screen.getByRole('button', { name: /save keys/i })).toBeDisabled();
  });

  it('warns that live keys charge real money, and tests the connection only when a secret is set', async () => {
    razorpay.mockResolvedValue(status({ source: 'admin', keyId: 'rzp_live_abc12345', mode: 'live', keySecretSet: true, adminKeysSaved: true }));
    test.mockResolvedValue({ ok: true, mode: 'live' });
    render(<RazorpaySettings />);
    expect(await screen.findByText(/live keys/i)).toBeInTheDocument();
    expect(screen.getByText(/live mode: real money/i)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /test connection/i }));
    await waitFor(() => expect(test).toHaveBeenCalledTimes(1));
  });
});
