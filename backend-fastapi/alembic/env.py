from logging.config import fileConfig

from alembic import context
from sqlalchemy import create_engine

from app.core.config import env
from app.models import Base

config = context.config
if config.config_file_name is not None:
    fileConfig(config.config_file_name)
target_metadata = Base.metadata


def _include(obj, name, type_, reflected, compare_to):
    # the bookkeeping table of the SQL migrator is not part of the model
    # the SQL migrator's bookkeeping table is not modelled, and index expressions (DESC, lower(...), partial) are not reflected faithfully
    return not ((type_ == "table" and name == "schema_migrations") or type_ == "index")


def run_migrations_offline() -> None:
    context.configure(url=env.sqlalchemy_url, target_metadata=target_metadata, literal_binds=True, include_object=_include)
    with context.begin_transaction():
        context.run_migrations()


def run_migrations_online() -> None:
    engine = create_engine(env.sqlalchemy_url)
    with engine.connect() as connection:
        context.configure(connection=connection, target_metadata=target_metadata, include_object=_include)
        with context.begin_transaction():
            context.run_migrations()


if context.is_offline_mode():
    run_migrations_offline()
else:
    run_migrations_online()
