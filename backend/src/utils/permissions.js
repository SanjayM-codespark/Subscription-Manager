const ALL = ['owner', 'admin', 'manager', 'member'];

const MAP = {
  'workspace.update': ['owner', 'admin'],
  'workspace.delete': ['owner'],
  'workspace.transfer': ['owner'],
  'members.read': ALL,
  'members.manage': ['owner', 'admin'],
  'invitations.manage': ['owner', 'admin'],
  'categories.manage': ['owner', 'admin', 'manager'],
  'renewal.read': ALL,
  'renewal.write': ['owner', 'admin', 'manager'],
  // plain members may act only on renewals assigned to them (checked per record)
  'renewal.complete': ['owner', 'admin', 'manager'],
  'payment.read': ALL,
  'payment.write': ['owner', 'admin', 'manager'],
  'reminders.manage': ['owner', 'admin'],
  'reports.read': ALL,
  'audit.read': ['owner', 'admin'],
  // client-based renewal management (company workspaces only; the route also checks the workspace type)
  'clients.read': ALL,
  'clients.write': ['owner', 'admin', 'manager'],
  'clients.manage': ['owner', 'admin'],
};

export const can = (role, permission) => !!MAP[permission]?.includes(role);
export const ASSIGNEE_PERMISSIONS = new Set(['renewal.complete', 'payment.write']);

const RANK = { owner: 4, admin: 3, manager: 2, member: 1 };
export const rank = (role) => RANK[role] ?? 0;
