"""Test harness: the FastAPI app against a throw-away test database, Razorpay replaced by an in-memory fake.

Run with:  pytest            (a disposable database rm_pytest is created from scratch; set TEST_DATABASE_URL to use another one)
It only ever drops/recreates rm_pytest itself.
"""
import os

# must be set before any app module is imported
os.environ["NODE_ENV"] = "test"
_ADMIN = os.environ.get("TEST_ADMIN_URL", "postgres://postgres@localhost:5432/postgres")
_DB = "rm_pytest"
os.environ["DATABASE_URL"] = os.environ.get("TEST_DATABASE_URL", _ADMIN.rsplit("/", 1)[0] + "/" + _DB)
os.environ["SETTINGS_ENCRYPTION_KEY"] = "unit-suite-encryption-key-not-secret"
os.environ["RAZORPAY_KEY_ID"] = "rzp_test_unitsuite"
os.environ["RAZORPAY_KEY_SECRET"] = "unit-suite-key-secret"
os.environ["RAZORPAY_WEBHOOK_SECRET"] = "unit-suite-webhook-secret"
os.environ["SMTP_HOST"] = ""
os.environ["UPLOAD_DIR"] = os.path.join(os.path.dirname(__file__), "_uploads")

import psycopg  # noqa: E402

if "TEST_DATABASE_URL" not in os.environ:
    # a dedicated, disposable database that belongs to this suite (never the real application database)
    with psycopg.connect(_ADMIN, autocommit=True) as _c:
        _c.execute(f"DROP DATABASE IF EXISTS {_DB} WITH (FORCE)")
        _c.execute(f"CREATE DATABASE {_DB}")
    # the migrations assume these extensions already exist (a hosting panel installs them); the disposable database needs them too
    with psycopg.connect(_ADMIN.rsplit("/", 1)[0] + "/" + _DB, autocommit=True) as _c:
        _c.execute("CREATE EXTENSION IF NOT EXISTS pgcrypto")
        _c.execute("CREATE EXTENSION IF NOT EXISTS citext")

import pytest  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from app.database.session import query  # noqa: E402
from app.migrate import migrate  # noqa: E402


@pytest.fixture(scope="session", autouse=True)
def _database():
    migrate()
    for c in ["Software subscriptions", "Domains", "SSL certificates", "Hosting", "Insurance", "Other"]:
        query("INSERT INTO categories(name) VALUES ($1) ON CONFLICT DO NOTHING", [c])
    for d in (30, 7, 1, 0):
        query("INSERT INTO reminder_rules(days_before) VALUES ($1) ON CONFLICT DO NOTHING", [d])
    query("UPDATE subscription_plans SET is_recommended = (code = 'professional')")
    from app.services.razorpay_service import set_provider
    from tests.helpers import fake
    set_provider(fake)  # nothing in the suite can reach Razorpay
    yield
    set_provider(None)


@pytest.fixture(scope="session")
def app():
    from app.main import app as fastapi_app
    return fastapi_app


@pytest.fixture()
def anon(app):
    from tests.helpers import Client
    return Client(app)
