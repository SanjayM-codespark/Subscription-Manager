import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { http } from '../api/client.js';

const loadWorkspaces = vi.fn(() => Promise.resolve());
const selectWorkspace = vi.fn();
vi.mock('../features/auth/AuthContext.jsx', () => ({ useAuth: () => ({ user: { id: 'u1' }, loadWorkspaces, selectWorkspace }) }));
const success = vi.fn();
vi.mock('../components/common/Toast.jsx', () => ({ useToast: () => ({ success, error: vi.fn() }) }));

const { PendingInvitations } = await import('../layouts/PendingInvitations.jsx');
const show = () => render(<MemoryRouter><PendingInvitations /></MemoryRouter>);
const answer = (data) => Promise.resolve({ data: { success: true, data } });

describe('pending invitations', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('names the company and role, and joins it on accept', async () => {
    vi.spyOn(http, 'get').mockImplementation(() => answer([{ id: 'i1', role: 'staff', workspaceName: 'Acme', inviter: 'Asha' }]));
    const post = vi.spyOn(http, 'post').mockImplementation(() => answer({ workspaceId: 'w9', role: 'staff' }));
    show();
    expect(await screen.findByText('Acme')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toContain('as Staff by Asha');
    await userEvent.click(screen.getByRole('button', { name: /accept invitation/i }));
    await waitFor(() => expect(selectWorkspace).toHaveBeenCalledWith('w9'));
    expect(post.mock.calls[0][0]).toBe('/workspaces/invitations/i1/accept');
    expect(loadWorkspaces).toHaveBeenCalled();
    expect(screen.queryByText('Acme')).toBeNull();
  });

  it('shows nothing when nobody has invited the account', async () => {
    const get = vi.spyOn(http, 'get').mockImplementation(() => answer([]));
    const view = show();
    await waitFor(() => expect(get).toHaveBeenCalledWith('/workspaces/invitations/mine'));
    expect(view.container.textContent).toBe('');
  });
});
