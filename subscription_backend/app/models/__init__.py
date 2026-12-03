"""SQLAlchemy 2.x declarative models of the existing PostgreSQL schema (generated from the live database with
sqlacodegen, then kept as the schema description for Alembic). Request handling uses the same hand-written SQL the
Node backend used (see app/database/session.py); these models describe it and drive Alembic autogenerate."""
from app.models.schema import *  # noqa: F401,F403
from app.models.schema import Base  # noqa: F401
