"""015_ledger_relay

Revision ID: 015_ledger_relay
Revises: 014_item_ledger_id
Create Date: 2026-12-05

Additive only: two new tables for the ledger cloud relay (phones sync their
offline ledger rows through the cloud). No existing table or column is touched,
so the running app is unaffected whether or not this has been applied, and the
downgrade drops exactly what the upgrade created.

  ledger_devices  one row per registered ledger device; stores the SHA-256 of
                  an opaque per-device token, never the token itself
  ledger_rows     ledger rows verbatim, unique by event_id, insert-only; the
                  bigint id is the pull cursor

Numbered 015 to follow 013_ledger_envelope and 014_item_ledger_id. The relay
tables are separate from inventory_events: ledger_rows holds the offline
ledger's CSV rows verbatim, keyed by the ledger's own event_id, and no
envelope trigger reads or writes them.

Adopting tables that already exist
----------------------------------
This migration first shipped as `013_ledger_relay`, revising 012, and one
production database applied it under that name before the chain converged on
013_ledger_envelope -> 014_item_ledger_id -> 015_ledger_relay. migrations/env.py
moves that database's recorded revision back to 012 (see
_bridge_retired_relay_revision there), so 013 and 014 run on it normally and
then this migration runs on a database that already holds both tables, with
whatever rows the relay has received.

So the upgrade creates the tables only when they are absent. When both are
present it verifies they have the columns, keys and constraints created below
and adopts them as they are: no DROP, no ALTER of an existing column, no row
rewritten. Only the device_id index is created if it is missing, because that
is additive. Any other mismatch, or only one of the two tables, stops the
upgrade with an error naming what differs; the migration transaction then
rolls back and the database is left exactly as it was.
"""
import logging
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = "015_ledger_relay"
down_revision: Union[str, None] = "014_item_ledger_id"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

log = logging.getLogger("alembic.migration.015_ledger_relay")

RELAY_TABLES = ("ledger_devices", "ledger_rows")

# (column, compiled PostgreSQL type, nullable) exactly as upgrade() creates them.
EXPECTED_COLUMNS = {
    "ledger_devices": [
        ("id", "INTEGER", False),
        ("device_id", "VARCHAR(40)", False),
        ("label", "VARCHAR(100)", False),
        ("token_hash", "VARCHAR(64)", False),
        ("user_id", "INTEGER", True),
        ("created_at", "TIMESTAMP WITH TIME ZONE", False),
        ("last_seen_at", "TIMESTAMP WITH TIME ZONE", True),
        ("revoked_at", "TIMESTAMP WITH TIME ZONE", True),
    ],
    "ledger_rows": [
        ("id", "BIGINT", False),
        ("event_id", "VARCHAR(80)", False),
        ("device_id", "VARCHAR(40)", False),
        ("kind", "VARCHAR(8)", False),
        ("row_json", "TEXT", False),
        ("received_at", "TIMESTAMP WITH TIME ZONE", False),
    ],
}
EXPECTED_PK = {"ledger_devices": ["id"], "ledger_rows": ["id"]}
EXPECTED_UNIQUE = {
    "ledger_devices": [["device_id"], ["token_hash"]],
    "ledger_rows": [["event_id"]],
}
EXPECTED_FKS = {
    "ledger_devices": [(["user_id"], "users", ["id"])],
    "ledger_rows": [(["device_id"], "ledger_devices", ["device_id"])],
}


def upgrade() -> None:
    bind = op.get_bind()
    present = [t for t in RELAY_TABLES if sa.inspect(bind).has_table(t)]

    if not present:
        _create_tables()
        return

    if len(present) != len(RELAY_TABLES):
        raise RuntimeError(
            f"015_ledger_relay: found {present} but not all of {list(RELAY_TABLES)}. "
            "Refusing to guess; nothing has been changed."
        )

    _verify_existing(bind)
    counts = {
        t: bind.execute(sa.text(f"SELECT count(*) FROM {t}")).scalar_one()
        for t in RELAY_TABLES
    }
    log.info(
        "015_ledger_relay: ledger_devices and ledger_rows already exist with the "
        "expected schema (rows: %s); adopting them unchanged.",
        ", ".join(f"{t}={n}" for t, n in counts.items()),
    )
    indexes = {ix["name"] for ix in sa.inspect(bind).get_indexes("ledger_rows")}
    if "ix_ledger_rows_device_id" not in indexes:
        log.info("015_ledger_relay: creating missing index ix_ledger_rows_device_id.")
        op.create_index("ix_ledger_rows_device_id", "ledger_rows", ["device_id"])


def _create_tables() -> None:
    op.create_table(
        "ledger_devices",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("device_id", sa.String(length=40), nullable=False),
        sa.Column("label", sa.String(length=100), nullable=False, server_default=""),
        sa.Column("token_hash", sa.String(length=64), nullable=False),
        sa.Column("user_id", sa.Integer(), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column("last_seen_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("revoked_at", sa.DateTime(timezone=True), nullable=True),
        sa.PrimaryKeyConstraint("id", name="pk_ledger_devices"),
        sa.UniqueConstraint("device_id", name="uq_ledger_devices_device_id"),
        sa.UniqueConstraint("token_hash", name="uq_ledger_devices_token_hash"),
        sa.ForeignKeyConstraint(
            ["user_id"], ["users.id"], ondelete="SET NULL",
            name="fk_ledger_devices_user_id_users",
        ),
    )
    op.create_table(
        "ledger_rows",
        sa.Column("id", sa.BigInteger(), autoincrement=True, nullable=False),
        sa.Column("event_id", sa.String(length=80), nullable=False),
        sa.Column("device_id", sa.String(length=40), nullable=False),
        sa.Column("kind", sa.String(length=8), nullable=False),
        sa.Column("row_json", sa.Text(), nullable=False),
        sa.Column("received_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.PrimaryKeyConstraint("id", name="pk_ledger_rows"),
        sa.UniqueConstraint("event_id", name="uq_ledger_rows_event_id"),
        sa.ForeignKeyConstraint(
            ["device_id"], ["ledger_devices.device_id"],
            name="fk_ledger_rows_device_id_ledger_devices",
        ),
    )
    op.create_index("ix_ledger_rows_device_id", "ledger_rows", ["device_id"])


def _verify_existing(bind) -> None:
    """Raise unless both relay tables match what _create_tables() makes."""
    insp = sa.inspect(bind)
    problems: list[str] = []
    for table, expected in EXPECTED_COLUMNS.items():
        actual = {
            c["name"]: (c["type"].compile(dialect=bind.dialect), c["nullable"])
            for c in insp.get_columns(table)
        }
        wanted = {name: (typ, nullable) for name, typ, nullable in expected}
        if set(actual) != set(wanted):
            problems.append(
                f"{table} columns are {sorted(actual)}, expected {sorted(wanted)}"
            )
            continue
        for name, want in wanted.items():
            if actual[name] != want:
                problems.append(f"{table}.{name} is {actual[name]}, expected {want}")

        pk = insp.get_pk_constraint(table).get("constrained_columns") or []
        if pk != EXPECTED_PK[table]:
            problems.append(f"{table} primary key is {pk}, expected {EXPECTED_PK[table]}")

        uniques = [sorted(u["column_names"]) for u in insp.get_unique_constraints(table)]
        for cols in EXPECTED_UNIQUE[table]:
            if sorted(cols) not in uniques:
                problems.append(f"{table} has no unique constraint on {cols}")

        fks = [
            (fk["constrained_columns"], fk["referred_table"], fk["referred_columns"])
            for fk in insp.get_foreign_keys(table)
        ]
        for fk in EXPECTED_FKS[table]:
            if fk not in fks:
                problems.append(f"{table} has no foreign key {fk}")

    if problems:
        raise RuntimeError(
            "015_ledger_relay: the existing relay tables do not match this migration; "
            "nothing has been changed. " + "; ".join(problems)
        )


def downgrade() -> None:
    op.drop_index("ix_ledger_rows_device_id", table_name="ledger_rows")
    op.drop_table("ledger_rows")
    op.drop_table("ledger_devices")
