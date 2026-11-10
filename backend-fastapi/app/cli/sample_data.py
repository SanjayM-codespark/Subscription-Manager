"""DEVELOPMENT ONLY. Fills the demo customer's workspaces with example data so every screen has something to show:

  * personal workspace: renewals that are overdue, due today, due soon and later, one-time and monthly, with payments
  * company workspace "Northwind Digital": clients with contacts, services (domains, SSL, hosting ...) with their
    start and expiry dates across several months, renewals with payments, one cancelled service

    python -m app.cli.sample_data

Needs the demo customer (`python -m app.cli.seed_demo`). Refuses to run in production or twice (it stops if the demo
customer already has renewals or a company workspace).
"""
import sys
from datetime import date, timedelta

from app.core.config import env
from app.database.session import dispose, query, with_tx
from app.services import client_services_service as services
from app.services import clients_service as clients
from app.services import payment_service as payments
from app.services import renewal_service as renewals
from app.services import workspace_service as workspaces

DEMO_EMAIL = "demo@example.com"


def day(n: int) -> str:
    return (date.today() + timedelta(days=n)).isoformat()


class W:  # the little of a WorkspaceCtx the services read
    def __init__(self, row, type_):
        self.id, self.currency, self.timezone, self.type, self.assigneeOnly = row["id"], row["default_currency"], row["timezone"], type_, False
        self.name = row["name"]


class U:
    def __init__(self, row):
        self.id, self.email, self.fullName, self.emailVerified = row["id"], row["email"], row["full_name"], True


def cat(name):
    r = query("SELECT id FROM categories WHERE workspace_id IS NULL AND name = $1", [name]).rows
    return r[0]["id"] if r else None


def svc_cat(name):
    r = query("SELECT id FROM service_categories WHERE workspace_id IS NULL AND name = $1", [name]).rows
    return r[0]["id"] if r else None


PERSONAL = [  # name, category, vendor, expiry in days, cost, frequency
    ("Personal domain: myblog.in", "Domains", "GoDaddy", -12, "899.00", "yearly"),
    ("Home internet plan", "Utilities", "ACT Fibernet", 0, "1179.00", "monthly"),
    ("Car insurance", "Insurance", "HDFC ERGO", 9, "18450.00", "yearly"),
    ("Cloud storage 2TB", "Software subscriptions", "Google One", 21, "650.00", "monthly"),
    ("Design tool licence", "Software subscriptions", "Adobe", 47, "4230.00", "monthly"),
    ("Health insurance", "Insurance", "Star Health", 118, "24900.00", "yearly"),
    ("Gym membership", "Memberships", "Cult.fit", 200, "14000.00", "yearly"),
    ("Passport renewal", "Licenses and permits", "Passport Seva", 640, "1500.00", "one_time"),
]

CLIENTS = [  # company, contact, email, phone, city
    ("Globex Traders", "Hank Scorpio", "hank@globextraders.example", "+91 98765 11001", "Mumbai"),
    ("Initech Solutions", "Bill Lumbergh", "bill@initech.example", "+91 98765 11002", "Bengaluru"),
    ("Umbrella Foods", "Alice Abernathy", "alice@umbrellafoods.example", "+91 98765 11003", "Chennai"),
]

SERVICES = [  # client idx, name, category, domain, provider, start offset, expiry offset, period, amount, tax, paid on renew?
    (0, "globextraders.in", "Domain Registration", "globextraders.in", "GoDaddy", -300, 65, "yearly", "899.00", "161.82"),
    (0, "Website hosting (Business)", "Website Hosting", "globextraders.in", "Hostinger", -150, -4, "yearly", "7200.00", "1296.00"),
    (0, "SSL certificate (wildcard)", "SSL Certificate", "*.globextraders.in", "Sectigo", -330, 35, "yearly", "5400.00", "972.00"),
    (1, "initech.example", "Domain Registration", "initech.example", "Namecheap", -90, 275, "yearly", "1100.00", "198.00"),
    (1, "Cloud server (4 vCPU)", "Cloud Hosting", "app.initech.example", "AWS", -20, 10, "monthly", "6500.00", "1170.00"),
    (1, "Website maintenance plan", "Website Maintenance", None, "Northwind", -60, 0, "quarterly", "15000.00", "2700.00"),
    (2, "umbrellafoods.example", "Domain Registration", "umbrellafoods.example", "GoDaddy", -355, 12, "yearly", "949.00", "170.82"),
    (2, "Business email (10 mailboxes)", "Business Email", "umbrellafoods.example", "Google Workspace", -200, 160, "yearly", "9000.00", "1620.00"),
    (2, "Mobile app maintenance", "Mobile Application Maintenance", None, "Northwind", -120, 60, "half_yearly", "42000.00", "7560.00"),
]

COMPANY_OWN = [
    ("Office broadband", "Utilities", "Airtel", 6, "2360.00", "monthly"),
    ("Company domain: northwind.example", "Domains", "Namecheap", 80, "1100.00", "yearly"),
    ("Accounting software", "Software subscriptions", "Zoho Books", 150, "14400.00", "yearly"),
]


def main() -> None:
    demo = query("SELECT * FROM users WHERE email = $1", [DEMO_EMAIL]).rows
    if not demo:
        sys.exit("The demo customer does not exist. Run: python -m app.cli.seed_demo")
    user = demo[0]
    u = U(user)
    pw = query("SELECT w.* FROM workspaces w JOIN workspace_members m ON m.workspace_id = w.id WHERE m.user_id = $1 AND w.type = 'personal'", [user["id"]]).rows[0]
    if query("SELECT 1 FROM renewals WHERE workspace_id = $1 LIMIT 1", [pw["id"]]).rowcount or query(
            "SELECT 1 FROM workspace_members m JOIN workspaces w ON w.id = m.workspace_id WHERE m.user_id = $1 AND w.type = 'company'", [user["id"]]).rowcount:
        sys.exit("The demo customer already has renewals or a company workspace; nothing added.")

    # ---------------------------------------------------------------- personal workspace
    personal = W(pw, "personal")
    for name, category, vendor, in_days, cost, freq in PERSONAL:
        months = {"monthly": 1, "yearly": 12, "one_time": 12}[freq]
        start = day(min(in_days - 30 * months, -20))  # the current period has already started
        r = renewals.create(personal, u, {"name": name, "vendor": vendor, "categoryId": cat(category), "startDate": start, "expiryDate": day(in_days), "frequency": freq,
                                          "expectedCost": cost, "currency": "INR", "autoRenew": freq == "monthly"}, None)
        if in_days < 20:  # an earlier cycle was paid
            payments.record(personal, u, r["id"], {"amount": cost, "paymentDate": day(in_days - 30 * months + 2), "method": "card", "currency": "INR"}, None)
    print(f"personal workspace: {len(PERSONAL)} renewals")

    # ---------------------------------------------------------------- company workspace
    co = workspaces.create_company(u, name="Northwind Digital", timezone="Asia/Kolkata", currency="INR",
                                   profile={"website": "https://northwind.example", "contactEmail": "hello@northwind.example"}, ip=None)
    cw = W(query("SELECT * FROM workspaces WHERE id = $1", [co["id"]]).rows[0], "company")
    ids = []
    for company, contact, email, phone, city in CLIENTS:
        c = clients.create(cw, u, {"companyName": company, "contactPerson": contact, "primaryEmail": email, "phone": phone, "city": city, "country": "India"}, None)
        ids.append(c["id"])
    renewed = 0
    for ci, name, category, domain, provider, s_off, e_off, period, amount, tax in SERVICES:
        s = services.create(cw, u, {"clientId": ids[ci], "name": name, "categoryId": svc_cat(category), "domainName": domain, "provider": provider,
                                    "startDate": day(s_off), "expiryDate": day(e_off), "renewalPeriod": period, "amount": amount, "taxAmount": tax,
                                    "currency": "INR", "autoRenewal": period == "monthly"}, None)
        # the services that were already due once have been renewed and paid in full
        if e_off < 15 and period != "monthly":
            total = f"{float(amount) + float(tax):.2f}"
            services.renew(cw, u, s["id"], {"payment": {"paymentDate": day(max(e_off, -2)), "amount": total, "method": "bank_transfer", "status": "paid", "invoiceNumber": f"INV-{1000 + renewed}"}}, None)
            renewed += 1
        elif period == "monthly":
            term = s["currentTermId"]
            services.record_payment(cw, u, term, {"paymentDate": day(-3), "amount": "3000.00", "method": "upi", "status": "partially_paid", "currency": "INR"})
    last = query("SELECT id FROM client_services WHERE workspace_id = $1 ORDER BY seq_no DESC LIMIT 1", [cw.id]).rows[0]["id"]
    services.cancel(cw, u, last, None)
    for name, category, vendor, in_days, cost, freq in COMPANY_OWN:
        renewals.create(cw, u, {"name": name, "vendor": vendor, "categoryId": cat(category), "startDate": day(in_days - 365 if freq == "yearly" else in_days - 30),
                                "expiryDate": day(in_days), "frequency": freq, "expectedCost": cost, "currency": "INR"}, None)
    print(f"company workspace 'Northwind Digital': {len(CLIENTS)} clients, {len(SERVICES)} services ({renewed} renewed, 1 cancelled), {len(COMPANY_OWN)} own renewals")


if __name__ == "__main__":
    if env.NODE_ENV == "production":
        sys.exit("sample_data is for development only. Refusing to run in production.")
    try:
        main()
    finally:
        dispose()
