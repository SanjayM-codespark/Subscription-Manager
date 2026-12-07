// UI-only mirror of backend/src/utils/permissions.js. The server enforces these; this just hides what would be refused.
const ALL = ['owner', 'admin', 'manager', 'member', 'staff', 'accounts', 'technician', 'viewer'];
const OA = ['owner', 'admin'];
const OAM = ['owner', 'admin', 'manager'];
const WIDE = ['owner', 'admin', 'manager', 'member', 'accounts', 'viewer'];
const MAP = {
  'workspace.update': OA,
  'workspace.delete': ['owner'],
  'workspace.transfer': ['owner'],
  'members.manage': OA,
  // the Team page; every role can still read names, for the assignment lists
  'members.view': [...OAM, 'member'],
  'invitations.manage': OA,
  'categories.manage': OAM,
  'renewal.write': OAM,
  'renewal.complete': OAM,
  'payment.write': OAM,
  'reminders.manage': OA,
  'audit.read': OAM,
  'renewal.read': WIDE,
  'clients.read': ALL,
  'clients.write': [...OAM, 'staff'],
  'clients.manage': OA,
  'clients.import': OAM,
  'clients.assign': OAM,
  'catalogue.read': [...WIDE, 'staff'],
  'catalogue.write': OAM,
  'legacy.read': WIDE,
  'legacy.write': OAM,
  'invoices.read': [...WIDE, 'staff'],
  'invoices.write': [...OAM, 'accounts'],
  'invoices.manage': OA,
  'reminder_rules.read': [...OAM, 'member'],
  'reminder_rules.manage': OAM,
  'reminders.send': [...OAM, 'staff', 'accounts'],
  'tasks.read': [...OAM, 'member', 'staff', 'technician', 'viewer'],
  'tasks.update': [...OAM, 'staff', 'technician'],
  'tasks.manage': [...OAM, 'staff'],
  'insights.read': [...WIDE, 'staff'],
};

/** `renewal` is optional: plain members may complete/pay only renewals assigned to them. */
export function can(role, permission, { renewal, userId } = {}) {
  if (MAP[permission]?.includes(role)) return true;
  if (role === 'member' && renewal && ['renewal.complete', 'payment.write'].includes(permission)) {
    return renewal.assignedUserId === userId;
  }
  return false;
}
