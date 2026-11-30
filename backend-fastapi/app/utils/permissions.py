_ALL = ["owner", "admin", "manager", "member"]
_OA = ["owner", "admin"]
_OAM = ["owner", "admin", "manager"]
_MAP = {
    "workspace.update": _OA, "workspace.delete": ["owner"], "workspace.transfer": ["owner"],
    "members.read": _ALL, "members.manage": _OA, "invitations.manage": _OA,
    "categories.manage": _OAM,
    "renewal.read": _ALL, "renewal.write": _OAM,
    # plain members may act only on renewals assigned to them (checked per record)
    "renewal.complete": _OAM,
    "payment.read": _ALL, "payment.write": _OAM,
    "reminders.manage": _OA,
    "reports.read": _ALL,
    "audit.read": _OA,
    "clients.read": _ALL, "clients.write": _OAM, "clients.manage": _OA,
    # invoices for client renewals: managers prepare, issue, email and record payments; cancelling an issued invoice
    # and the invoice settings (seller details, numbering, tax) belong to owners and admins
    "invoices.read": _ALL, "invoices.write": _OAM, "invoices.manage": _OA,
}
ASSIGNEE_PERMISSIONS = {"renewal.complete", "payment.write"}
_RANK = {"owner": 4, "admin": 3, "manager": 2, "member": 1}


def can(role: str, permission: str) -> bool:
    return role in _MAP.get(permission, [])


def rank(role: str) -> int:
    return _RANK.get(role, 0)
