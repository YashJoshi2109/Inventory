import logging
from logging.config import fileConfig

from alembic import context
from sqlalchemy import create_engine, pool, text
from sqlalchemy.engine import Connection

from app.core.config import settings
from app.core.database import Base

# Import all models so their tables are registered in Base.metadata
from app.models import *  # noqa: F401, F403

config = context.config
# Use the synchronous psycopg2 URL (with sslmode=require for Supabase)
config.set_main_option("sqlalchemy.url", settings.DATABASE_URL_SYNC)

if config.config_file_name is not None:
    fileConfig(config.config_file_name)

log = logging.getLogger("alembic.env")

target_metadata = Base.metadata

# One lock for every process that migrates this database. Cloud Run can start
# several instances of a new revision at once and each runs
# `alembic upgrade head`; the lock makes them take turns, and every one after
# the first finds the database already at head. Held until the migration
# transaction ends.
MIGRATION_LOCK_KEY = 7_013_015

# A revision this repository applied and then retired when its chain converged
# with sear-labs/lab-inventory-system. 013_ledger_relay created the ledger relay
# tables on top of 012; the shared chain creates the same tables in
# 015_ledger_relay, after 013_ledger_envelope and 014_item_ledger_id.
RETIRED_REVISION = "013_ledger_relay"
RETIRED_REVISION_PARENT = "012_backfill_item_barcodes"


def _bridge_retired_relay_revision(connection: Connection) -> None:
    """Move a database recorded at 013_ledger_relay back onto the shared chain.

    013_ledger_relay no longer exists, so alembic cannot start from it ("Can't
    locate revision"). Its parent, 012_backfill_item_barcodes, does exist, and
    the only thing 013_ledger_relay added on top of 012 is the two relay tables,
    which 015_ledger_relay adopts when they are already present. So the
    recorded revision is rewritten to 012; 013_ledger_envelope and
    014_item_ledger_id then run normally and 015 adopts the tables with their
    rows untouched.

    Runs inside the same transaction as the migrations that follow it: if any
    of them fails, the rewrite rolls back with them and the database is still
    recorded at 013_ledger_relay, exactly as before. Any database not recorded
    at 013_ledger_relay is left alone, so running this again is a no-op.
    """
    has_version_table = connection.execute(
        text("SELECT to_regclass('alembic_version') IS NOT NULL")
    ).scalar_one()
    if not has_version_table:
        return

    versions = [
        row[0]
        for row in connection.execute(text("SELECT version_num FROM alembic_version"))
    ]
    if RETIRED_REVISION not in versions:
        return
    if versions != [RETIRED_REVISION]:
        raise RuntimeError(
            f"alembic_version holds {versions}; expected only {RETIRED_REVISION!r}. "
            "Not rewriting a multi-head version table; nothing has been changed."
        )

    # 013_ledger_envelope adds inventory_events.event_id. A database recorded
    # at 013_ledger_relay cannot have it unless someone ran DDL by hand, and
    # running 013_ledger_envelope over it would fail anyway, so stop here with
    # a clear message instead.
    has_envelope = connection.execute(
        text(
            "SELECT EXISTS (SELECT 1 FROM information_schema.columns "
            "WHERE table_schema = current_schema() "
            "AND table_name = 'inventory_events' AND column_name = 'event_id')"
        )
    ).scalar_one()
    if has_envelope:
        raise RuntimeError(
            f"alembic_version is {RETIRED_REVISION!r} but inventory_events.event_id "
            "already exists; the database is not in a state this bridge knows. "
            "Nothing has been changed."
        )

    relay_tables = [
        t
        for t in ("ledger_devices", "ledger_rows")
        if connection.execute(text("SELECT to_regclass(:t) IS NOT NULL"), {"t": t}).scalar_one()
    ]
    log.info(
        "Bridge: alembic_version is %s (retired). Relay tables present: %s.",
        RETIRED_REVISION,
        ", ".join(relay_tables) or "none",
    )
    connection.execute(
        text("UPDATE alembic_version SET version_num = :new WHERE version_num = :old"),
        {"new": RETIRED_REVISION_PARENT, "old": RETIRED_REVISION},
    )
    log.info(
        "Bridge: alembic_version rewritten %s -> %s in the migration transaction; "
        "013_ledger_envelope and 014_item_ledger_id run next, then 015_ledger_relay "
        "adopts the existing relay tables.",
        RETIRED_REVISION,
        RETIRED_REVISION_PARENT,
    )


def _changes_revision() -> bool:
    """True for upgrade, downgrade and stamp; False for current, history, check."""
    try:
        context.get_revision_argument()
    except KeyError:
        # No destination: a read-only command.
        return False
    except Exception:
        # A destination alembic resolves later (relative, multiple heads).
        return True
    return True


def run_migrations_offline() -> None:
    url = config.get_main_option("sqlalchemy.url")
    context.configure(
        url=url,
        target_metadata=target_metadata,
        literal_binds=True,
        dialect_opts={"paramstyle": "named"},
        compare_type=True,
    )
    with context.begin_transaction():
        context.run_migrations()


def _run_online(connection: Connection) -> None:
    # One transaction for the lock, the bridge and every migration: alembic's
    # begin_transaction() joins it rather than starting its own.
    with connection.begin():
        if _changes_revision():
            connection.execute(text("SELECT pg_advisory_xact_lock(:k)"), {"k": MIGRATION_LOCK_KEY})
            _bridge_retired_relay_revision(connection)
        context.configure(
            connection=connection,
            target_metadata=target_metadata,
            compare_type=True,
        )
        with context.begin_transaction():
            context.run_migrations()


def run_migrations_online() -> None:
    # A caller (a test) may hand over its own connection, to migrate a
    # database other than the one the settings name.
    given = config.attributes.get("connection")
    if given is not None:
        _run_online(given)
        return

    connectable = create_engine(
        settings.DATABASE_URL_SYNC,
        poolclass=pool.NullPool,
    )
    with connectable.connect() as connection:
        _run_online(connection)


if context.is_offline_mode():
    run_migrations_offline()
else:
    run_migrations_online()
