import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { can } from '../utils/permissions.js';
import { ROLES, ROLE_RANK, roleLabel } from '../utils/format.js';

let role = 'staff';
vi.mock('../features/auth/AuthContext.jsx', () => ({
  useAuth: () => ({ workspace: { id: 'w1', type: 'company', name: 'Acme', role }, workspaces: [], user: { id: 'u1' }, can: (p) => can(role, p), switchWorkspace: vi.fn() }),
}));
vi.mock('../components/common/Toast.jsx', () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn() }) }));

const { Sidebar } = await import('../layouts/AppLayout.jsx');
const menu = (as) => {
  role = as;
  const view = render(<MemoryRouter><Sidebar open onNavigate={() => {}} /></MemoryRouter>);
  const names = screen.getAllByRole('link').map((a) => a.textContent.trim());
  view.unmount();
  return names;
};

describe('user roles', () => {
  it('offers every role of the scope with a name and a rank', () => {
    expect(ROLES.map(roleLabel)).toEqual(['Admin', 'Manager', 'Staff', 'Accounts', 'Technician', 'Viewer']);
    // the old role is not offered any more, but someone who still has it is named correctly
    expect(roleLabel('member')).toBe('Member (old role)');
    expect(ROLE_RANK.member).toBeGreaterThan(0);
    ROLES.forEach((r) => expect(ROLE_RANK[r]).toBeGreaterThan(0));
  });

  it('shows each role only the menu it can use', () => {
    const staff = menu('staff');
    expect(staff).toEqual(expect.arrayContaining(['Clients', 'Client Subscriptions', 'Invoices', 'Service Catalogue', 'Subscription Dashboard', 'Subscription Reports']));
    ['Dashboard', 'Reminder Rules', 'Client Services', 'Settings', 'Team'].forEach((n) => expect(staff).not.toContain(n));
    const technician = menu('technician');
    expect(technician).toEqual(expect.arrayContaining(['Clients', 'Client Subscriptions']));
    ['Invoices', 'Service Catalogue', 'Subscription Reports'].forEach((n) => expect(technician).not.toContain(n));
    expect(menu('accounts')).toEqual(expect.arrayContaining(['Invoices', 'Subscription Reports']));
    expect(menu('manager')).toEqual(expect.arrayContaining(['Reminder Rules', 'Subscription Dashboard', 'Team']));
  });

  it('lets only the right roles write', () => {
    expect(can('staff', 'clients.write')).toBe(true);
    expect(can('staff', 'invoices.write')).toBe(false);
    expect(can('accounts', 'invoices.write')).toBe(true);
    expect(can('viewer', 'clients.write')).toBe(false);
  });
});
