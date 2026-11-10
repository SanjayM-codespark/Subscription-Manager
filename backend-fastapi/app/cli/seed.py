"""Seeds the system categories and default reminder rules (python -m app.cli.seed). Idempotent."""
from app.database.session import dispose, query

CATEGORIES = ["Software subscriptions", "Domains", "SSL certificates", "Hosting", "Insurance", "Licenses and permits", "Contracts",
              "Maintenance agreements", "Memberships", "Utilities", "Other"]
REMINDER_DAYS = [30, 7, 1, 0]

if __name__ == "__main__":
    for name in CATEGORIES:
        query("INSERT INTO categories(name) VALUES ($1) ON CONFLICT DO NOTHING", [name])
    for d in REMINDER_DAYS:
        query("INSERT INTO reminder_rules(days_before) VALUES ($1) ON CONFLICT DO NOTHING", [d])
    print("seeded system categories and default reminder rules")
    dispose()
