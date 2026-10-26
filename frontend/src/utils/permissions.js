// UI-only mirror of backend/src/utils/permissions.js. The server enforces these; this just hides what would be refused.
const ALL = ['owner', 'admin', 'manager', 'member'];
const MAP = {
  'workspace.update': ['owner', 'admin'],
  'workspace.delete': ['owner'],
  'workspace.transfer': ['owner'],
  'members.manage': ['owner', 'admin'],
  'invitations.manage': ['owner', 'admin'],
  'categories.manage': ['owner', 'admin', 'manager'],
  'renewal.write': ['owner', 'admin', 'manager'],
  'renewal.complete': ['owner', 'admin', 'manager'],
  'payment.write': ['owner', 'admin', 'manager'],
  'reminders.manage': ['owner', 'admin'],
  'audit.read': ['owner', 'admin'],
  'renewal.read': ALL,
};

/** `renewal` is optional: plain members may complete/pay only renewals assigned to them. */
export function can(role, permission, { renewal, userId } = {}) {
  if (MAP[permission]?.includes(role)) return true;
  if (role === 'member' && renewal && ['renewal.complete', 'payment.write'].includes(permission)) {
    return renewal.assignedUserId === userId;
  }
  return false;
}
