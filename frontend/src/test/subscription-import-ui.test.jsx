import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { http } from '../api/client.js';

vi.mock('../features/auth/AuthContext.jsx', () => ({ useAuth: () => ({ workspace: { id: 'w1' }, can: () => true }) }));
vi.mock('../components/common/Toast.jsx', () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn() }) }));

const { SubscriptionImportPage } = await import('../features/subscriptions/SubscriptionImportPage.jsx');

describe('subscription import', () => {
  it('checks the file first and imports only when asked', async () => {
    const result = (committed) => ({ data: { success: true, data: { committed, total: 1, counts: { ready: committed ? 0 : 1, imported: committed ? 1 : 0, duplicate: 0, error: 0 },
      rows: [{ line: 2, client: 'Kumar', service: 'RENT', status: committed ? 'imported' : 'ready', messages: [] }] } } });
    const post = vi.spyOn(http, 'post').mockImplementation((url, file, o) => Promise.resolve(result(Boolean(o.params.commit))));
    render(<MemoryRouter><SubscriptionImportPage /></MemoryRouter>);
    await userEvent.upload(screen.getByLabelText(/Excel or CSV file/), new File(['a'], 'old.csv'));
    await userEvent.click(await screen.findByRole('button', { name: 'Import 1 subscription' }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(post.mock.calls[0][2].params.commit).toBeUndefined();
    expect(post.mock.calls[1][2].params.commit).toBe(true);
    expect(await screen.findByText('Imported')).toBeInTheDocument();
  });
});
