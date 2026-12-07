import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http } from '../api/client.js';

vi.mock('../features/auth/AuthContext.jsx', () => ({ useAuth: () => ({ workspace: { id: 'w1' }, can: (p) => p !== 'clients.assign' }) }));
vi.mock('../components/common/Toast.jsx', () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn() }) }));

const { BulkBar } = await import('../features/subscriptions/BulkBar.jsx');

describe('bulk actions', () => {
  it('asks before increasing prices and then lists what happened', async () => {
    const post = vi.spyOn(http, 'post').mockResolvedValue({ data: { success: true, data: { done: 1, failed: 1, results: [
      { id: 'a', label: 'SUB-0001 Kumar', ok: true, message: 'Unit price 100.00 to 110.00' },
      { id: 'b', label: 'SUB-0002 Priya', ok: false, message: 'Cancelled' },
    ] } } });
    render(<BulkBar ids={['a', 'b']} onClear={vi.fn()} onDone={vi.fn()} />);
    expect(screen.queryByRole('button', { name: 'Reassign staff' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Increase price' }));
    expect(post).not.toHaveBeenCalled();
    await userEvent.type(screen.getByLabelText(/Increase by/), '10');
    const buttons = screen.getAllByRole('button', { name: 'Increase price' });
    await userEvent.click(buttons[buttons.length - 1]);
    await waitFor(() => expect(screen.getByText('SUB-0002 Priya')).toBeInTheDocument());
    expect(post.mock.calls[0][0]).toContain('/client-subscriptions/bulk');
    expect(post.mock.calls[0][1]).toEqual({ ids: ['a', 'b'], action: 'price', percent: 10 });  });
});
