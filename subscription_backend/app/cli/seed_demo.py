"""DEVELOPMENT ONLY. Creates a demo platform operator and a demo customer with known passwords so the app can be tried
straight after setup. Refuses to run in production.

    python -m app.cli.seed_demo            create what is missing; leave existing accounts untouched
    python -m app.cli.seed_demo --reset    also set the documented passwords on accounts that already exist

Run `python -m app.migrate` and `python -m app.cli.seed` first. It creates no renewals; add example data with
`python -m app.cli.sample_data`.
"""
import sys

from app.core.config import env
from app.core.security import hash_password
from app.database.session import dispose, query, with_tx
from app.services.auth_service import create_account

DEMO = {
    "operator": {"email": "operator@renewmanage.local", "name": "Demo Operator", "password": "Operator#Demo2026"},
    "customer": {"email": "demo@example.com", "name": "Demo User", "phone": "+91 98765 43210", "password": "Demo#Password2026"},
}

def operator(reset: bool) -> str:
    o = DEMO["operator"]
    rows = query("SELECT id FROM operators WHERE email = $1", [o["email"]]).rows
    if rows and not reset:
        return "exists, password unchanged (use --reset to set the documented one)"
    h = hash_password(o["password"])
    if rows:
        query("UPDATE operators SET password_hash = $2, must_change_password = false, failed_logins = 0, locked_until = NULL, status = 'active' WHERE id = $1",
              [rows[0]["id"], h])
        query("UPDATE operator_sessions SET revoked_at = now() WHERE operator_id = $1 AND revoked_at IS NULL", [rows[0]["id"]])
        return "password reset"
    # not forced to change the password at first sign-in, so the documented login works as written
    query("INSERT INTO operators(email, full_name, password_hash, must_change_password) VALUES ($1,$2,$3,false)", [o["email"], o["name"], h])
    return "created"


def customer(reset: bool) -> str:
    c = DEMO["customer"]
    rows = query("SELECT * FROM users WHERE email = $1", [c["email"]]).rows
    if not rows:
        h = hash_password(c["password"])
        user = with_tx(lambda db: create_account(db, email=c["email"], password_hash=h, full_name=c["name"], phone=c["phone"],
                                                 timezone="UTC", currency="USD", email_verified=True))
        status = "created"
    else:
        user = rows[0]
        if reset:
            query("UPDATE users SET password_hash = $2, email_verified_at = COALESCE(email_verified_at, now()), status = 'active', failed_logins = 0, locked_until = NULL WHERE id = $1",
                  [user["id"], hash_password(c["password"])])
            query("UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL", [user["id"]])
            status = "password reset"
        else:
            status = "exists, password unchanged (use --reset to set the documented one)"
    # a Business subscription granted without payment: demo data, not a purchase
    query("INSERT INTO subscriptions(user_id, plan_id, status, billing_model) SELECT $1, id, 'active', 'complimentary' FROM subscription_plans WHERE code = 'business' ON CONFLICT (user_id) DO NOTHING",
          [user["id"]])
    return status


if __name__ == "__main__":
    if env.NODE_ENV == "production":
        print("seed_demo is for development only: it creates accounts with publicly documented passwords. Refusing to run in production.", file=sys.stderr)
        sys.exit(1)
    reset_ = "--reset" in sys.argv
    try:
        print(f"Operator  {DEMO['operator']['email']}: {operator(reset_)}")
        print(f"Customer  {DEMO['customer']['email']}: {customer(reset_)}")
        print("Passwords are listed in the README (development only).")
    finally:
        dispose()
