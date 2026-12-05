import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { clientDocuments } from '../api/index.js';
import { http } from '../api/client.js';

vi.mock('../features/auth/AuthContext.jsx', () => ({ useAuth: () => ({ workspace: { id: 'w1', name: 'Landlord' }, can: () => true }) }));
vi.mock('../components/common/Toast.jsx', () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn() }) }));

const { DocumentsPanel, fileProblem } = await import('../features/clientDocuments/DocumentsPanel.jsx');

// the real api module runs; only the network is replaced, so response shapes are exercised too
const reply = (data) => Promise.resolve({ data: { success: true, data } });

describe('documents', () => {
  it('refuses other file types', () => {
    expect(fileProblem({ name: 'a.exe', size: 10 })).toMatch(/PDF/);
    expect(fileProblem({ name: 'a.PDF', size: 10 })).toBe('');
    expect(fileProblem({ name: 'a.pdf', size: 21 * 1024 * 1024 })).toMatch(/20 MB/);
  });

  it('shows missing documents and uploads one against the checklist', async () => {
    vi.spyOn(http, 'get').mockImplementation((url) => (url.includes('/checklist/') ? reply([{ name: 'Tenancy agreement', status: 'missing' }]) : reply([])));
    const post = vi.spyOn(http, 'post').mockImplementation(() => reply({ id: 'd1' }));
    render(<DocumentsPanel clientId="c1" subscriptionId="s1" />);
    expect(await screen.findByText('Missing')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Upload Tenancy agreement' }));
    const file = new File(['%PDF'], 'signed.pdf', { type: 'application/pdf' });
    await userEvent.upload(screen.getByLabelText(/^file/i), file);
    await userEvent.click(screen.getByRole('button', { name: 'Upload' }));
    await waitFor(() => expect(post).toHaveBeenCalled());
    const [, sent, config] = post.mock.calls[0];
    expect(sent).toBe(file);
    expect(config.params).toMatchObject({ clientId: 'c1', subscriptionId: 's1', checklistName: 'Tenancy agreement', type: 'agreement', fileName: 'signed.pdf' });
    expect(clientDocuments.previewUrl('w1', 'd1')).toContain('/workspaces/w1/client-documents/d1/file?disposition=inline');
  });
  it('edits, replaces, emails and deletes a stored document', async () => {
    const doc = { id: 'd1', clientId: 'c1', type: 'other', title: 'Scan.pdf', checklistName: null, issueDate: null, expiryDate: null, notes: null,
      version: 1, fileName: 'Scan.pdf', fileType: 'application/pdf', size: 2933, uploadedAt: '2026-12-05T11:00:00Z', expired: false };
    vi.spyOn(http, 'get').mockImplementation((url) => (url.includes('/checklist/') ? reply([{ name: 'Parent consent', status: 'missing' }]) : reply([doc])));
    const put = vi.spyOn(http, 'put').mockImplementation(() => reply(doc));
    const post = vi.spyOn(http, 'post').mockImplementation(() => reply({ queued: 1, recipients: ['a@b.com'] }));
    const del = vi.spyOn(http, 'delete').mockImplementation(() => reply({ deleted: true }));
    post.mockClear();
    render(<DocumentsPanel clientId="c1" subscriptionId="s1" />);

    await userEvent.click(await screen.findByRole('button', { name: 'Edit Scan.pdf' }));
    await userEvent.selectOptions(screen.getByLabelText(/required document/i), 'Parent consent');
    await userEvent.type(screen.getByLabelText(/expiry date/i), '2027-01-04');
    await userEvent.upload(screen.getByLabelText(/replace the file/i), new File(['%PDF'], 'new.pdf', { type: 'application/pdf' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save document' }));
    await waitFor(() => expect(put).toHaveBeenCalledTimes(2));
    expect(put.mock.calls[0][1]).toEqual({ title: 'Scan.pdf', type: 'other', checklistName: 'Parent consent', issueDate: null, expiryDate: '2027-01-04', notes: null });
    expect(put.mock.calls[1][0]).toContain('/client-documents/d1/file');

    await userEvent.click(await screen.findByRole('checkbox', { name: 'Select Scan.pdf' }));
    await userEvent.click(screen.getByRole('button', { name: /Email 1 to client/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Send email' }));
    await waitFor(() => expect(post).toHaveBeenCalled());
    expect(post.mock.calls[0][1]).toMatchObject({ documentIds: ['d1'] });

    await userEvent.click(await screen.findByRole('button', { name: 'Delete Scan.pdf' }));
    await userEvent.click(screen.getByRole('button', { name: 'Delete document' }));
    await waitFor(() => expect(del).toHaveBeenCalled());
  });
});
