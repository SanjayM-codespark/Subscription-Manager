"""baseline: the schema built by the existing SQL migrations 001-009

Revision ID: 0001
Revises:
Create Date: 2026-11-05

The production schema was created by the Node backend's SQL migrations (kept unchanged in alembic/sql). This
baseline applies whichever of them a database has not recorded in `schema_migrations` yet, so:
  * an existing database (already migrated by the Node backend) is left exactly as it is,
  * an empty database is brought to the same schema.
New schema changes after this point are normal Alembic revisions (`alembic revision --autogenerate`).
Downgrading the baseline is intentionally not supported: it would drop every table.
"""
from alembic import op

from app.migrate import migrate

revision = "0001"
down_revision = None
branch_labels = None
depends_on = None


def upgrade() -> None:
    migrate(op.get_bind().connection)


def downgrade() -> None:
    raise RuntimeError("The baseline cannot be downgraded: that would drop the whole database.")
