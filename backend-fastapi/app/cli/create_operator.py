"""Creates a platform operator (or resets one's password with --reset). Operators can only be created from the
server shell, never through the web app.

    python -m app.cli.create_operator ops@example.com "Ops Person"
    python -m app.cli.create_operator ops@example.com --reset

A strong temporary password is generated and printed ONCE; the operator must change it at first sign-in.
Set OPERATOR_PASSWORD to choose the temporary password yourself (min 12 characters).
"""
import os
import re
import secrets
import sys

from app.core.security import hash_password
from app.database.session import dispose, query

MIN_PASSWORD = 12
ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789"


def fail(msg: str):
    print(msg, file=sys.stderr)
    sys.exit(1)


def main() -> None:
    args = sys.argv[1:]
    reset = "--reset" in args
    rest = [a for a in args if a != "--reset"]
    email = rest[0].strip().lower() if rest else ""
    full_name = " ".join(rest[1:]).strip()
    if not email or not re.match(r"^[^@\s]+@[^@\s]+\.[^@\s]+$", email):
        fail('usage: python -m app.cli.create_operator <email> "<Full name>"   (or: <email> --reset)')
    supplied = os.environ.get("OPERATOR_PASSWORD")
    password = supplied or "".join(secrets.choice(ALPHABET) for _ in range(20))
    if len(password) < MIN_PASSWORD:
        fail(f"OPERATOR_PASSWORD must be at least {MIN_PASSWORD} characters")
    h = hash_password(password)
    try:
        existing = query("SELECT id FROM operators WHERE email = $1", [email]).rows
        if reset:
            if not existing:
                fail(f"no operator with email {email}")
            query("UPDATE operators SET password_hash = $2, must_change_password = true, failed_logins = 0, locked_until = NULL, status = 'active' WHERE id = $1",
                  [existing[0]["id"], h])
            query("UPDATE operator_sessions SET revoked_at = now() WHERE operator_id = $1 AND revoked_at IS NULL", [existing[0]["id"]])
        else:
            if existing:
                fail(f"an operator with email {email} already exists (use --reset to issue a new temporary password)")
            if not full_name:
                fail('a full name is required: ... <email> "<Full name>"')
            query("INSERT INTO operators(email, full_name, password_hash) VALUES ($1,$2,$3)", [email, full_name, h])
        print(f"{'Password reset for' if reset else 'Operator created:'} {email}")
        if not supplied:
            print(f"Temporary password (shown once, must be changed at first sign-in): {password}")
        else:
            print("Temporary password: the value you supplied in OPERATOR_PASSWORD (must be changed at first sign-in)")
        print("Sign in at /platform/login")
    finally:
        dispose()


if __name__ == "__main__":
    main()
