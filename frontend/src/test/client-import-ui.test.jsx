import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { http } from '../api/client.js';

vi.mock('../features/auth/AuthContext.jsx', () => ({ useAuth: () => ({ workspace: { id: 'w1' }, can: () => true }) }));
vi.mock('../components/common/Toast.jsx', () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn() }) }));

const { ClientImportPage, errorReport } = await import('../features/clientImport/ClientImportPage.jsx');

const checked = {
  headers: ['Name', 'Email', 'Mobile'], mapping: { companyName: 0, primaryEmail: 1, phone: 2 }, missing: [], total: 2, committed: false,
  fields: [{ key: 'companyName', label: 'Company name', required: true }, { key: 'primaryEmail', label: 'Primary email', required: true }, { key: 'phone', label: 'Phone number', required: true }],
  counts: { ready: 1, imported: 0, duplicate: 0, error: 1 },
  rows: [{ line: 2, name: 'Meena', email: 'm@x.com', status: 'ready', messages: [], values: ['Meena', 'm@x.com', '98765'] },
    { line: 3, name: '=cmd', email: null, status: 'error', messages: ['Primary email is missing'], values: ['=cmd', '', '+91 98765'] }],
};

describe('client import', () => {
  it('quotes formulas in the problem report but keeps phone numbers', () => {
    const text = errorReport(checked);
    expect(text).toContain("'=cmd");
    expect(text).toContain(',+91 98765');
    expect(text).not.toContain('Meena');
  });

  it('checks the file first and imports only when asked', async () => {
    const post = vi.spyOn(http, 'post').mockImplementation((url, body, config) => Promise.resolve({
      data: { success: true, data: config.params.commit ? { ...checked, committed: true, counts: { ready: 0, imported: 1, duplicate: 0, error: 1 } } : checked },
    }));
    render(<MemoryRouter><ClientImportPage /></MemoryRouter>);
    const file = new File(['Name,Email,Mobile'], 'list.csv', { type: 'text/csv' });
    await userEvent.upload(screen.getByLabelText(/excel or csv file/i), file);
    expect(await screen.findByText('Primary email is missing')).toBeInTheDocument();
    expect(post.mock.calls[0][2].params).toEqual({ fileName: 'list.csv' });
    await userEvent.click(screen.getByRole('button', { name: 'Import 1 client' }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(post.mock.calls[1][2].params).toEqual({ fileName: 'list.csv', commit: true, mapping: JSON.stringify(checked.mapping) });
    expect(await screen.findByRole('link', { name: 'Go to clients' })).toBeInTheDocument();
  });
});
