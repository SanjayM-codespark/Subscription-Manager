import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http } from '../api/client.js';

vi.mock('../features/auth/AuthContext.jsx', () => ({ useAuth: () => ({ workspace: { id: 'w1' }, can: () => true }) }));
vi.mock('../components/common/Toast.jsx', () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn() }) }));

const { DependentsPanel, DependentPicker } = await import('../features/clients/DependentsPanel.jsx');
const rows = [{ id: 'd1', name: 'Asha', kind: 'Student', notes: null, subscriptions: 0 }];

describe('dependents', () => {
  it('adds one and offers them on a subscription', async () => {
    vi.spyOn(http, 'get').mockResolvedValue({ data: { success: true, data: rows } });
    const post = vi.spyOn(http, 'post').mockResolvedValue({ data: { success: true, data: rows } });
    const panel = render(<DependentsPanel clientId="c1" writable />);
    await userEvent.click(await screen.findByRole('button', { name: 'Add dependent' }));
    await userEvent.type(screen.getByLabelText(/^Name/), 'Ravi');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(post).toHaveBeenCalled());
    expect(post.mock.calls[0][0]).toContain('/clients/c1/dependents');
    expect(post.mock.calls[0][1]).toMatchObject({ name: 'Ravi' });
    panel.unmount();

    const picked = vi.fn();
    render(<DependentPicker clientId="c1" value="" onChange={picked} />);
    await userEvent.selectOptions(await screen.findByLabelText('For (dependent)'), 'd1');
    expect(picked).toHaveBeenCalledWith('d1');
  });
});
