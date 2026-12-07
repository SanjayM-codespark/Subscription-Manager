"""Who may do what. The roles and areas follow scope section 3; 'owner' is an admin who also owns the company,
and 'member' is the older read-mostly role, kept for people who already have it.

'staff' is limited to their own clients and subscriptions (see services/own_records.py).
"""
_ALL = ["owner", "admin", "manager", "member", "staff", "accounts", "technician", "viewer"]
_OA = ["owner", "admin"]
_OAM = ["owner", "admin", "manager"]
# everyone who may look at the company's figures and the older screens, which cannot be narrowed to own records
_WIDE = ["owner", "admin", "manager", "member", "accounts", "viewer"]
_MAP = {
    "workspace.update": _OA, "workspace.delete": ["owner"], "workspace.transfer": ["owner"],
    "members.read": _ALL, "members.manage": _OA, "invitations.manage": _OA,
    "categories.manage": _OAM,
    "renewal.read": _WIDE, "renewal.write": _OAM,
    # plain members may act only on renewals assigned to them (checked per record)
    "renewal.complete": _OAM,
    "payment.read": _WIDE, "payment.write": _OAM,
    "reminders.manage": _OA,
    "reports.read": _WIDE,
    "audit.read": _OAM,

    "clients.read": _ALL, "clients.write": [*_OAM, "staff"], "clients.manage": _OA,
    "clients.import": _OAM, "clients.assign": _OAM,
    "catalogue.read": [*_WIDE, "staff"], "catalogue.write": _OAM,
    # the older client-service screens
    "legacy.read": _WIDE, "legacy.write": _OAM,
    # cancelling an issued invoice, the invoice settings and deleting documents belong to owners and admins
    "invoices.read": [*_WIDE, "staff"], "invoices.write": [*_OAM, "accounts"], "invoices.manage": _OA,
    "reminder_rules.read": [*_OAM, "member"], "reminder_rules.manage": _OAM,
    "reminders.send": [*_OAM, "staff", "accounts"],
    # visits and compliance tasks: Staff and Technicians only their own (see service_task_service)
    "tasks.read": [*_OAM, "member", "staff", "technician", "viewer"],
    "tasks.update": [*_OAM, "staff", "technician"], "tasks.manage": [*_OAM, "staff"],
    # subscription dashboard and reports; not yet narrowed to own records, so staff do not have it
    "insights.read": _WIDE,
}
ASSIGNEE_PERMISSIONS = {"renewal.complete", "payment.write"}
_RANK = {"owner": 4, "admin": 3, "manager": 2, "member": 1, "staff": 1, "accounts": 1, "technician": 1, "viewer": 1}


def can(role: str, permission: str) -> bool:
    return role in _MAP.get(permission, [])


def rank(role: str) -> int:
    return _RANK.get(role, 0)
