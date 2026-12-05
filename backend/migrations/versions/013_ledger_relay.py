"""013_ledger_relay

Revision ID: 013_ledger_relay
Revises: 012_backfill_item_barcodes
Create Date: 2026-12-05

Additive only: two new tables for the ledger cloud relay (phones sync their
offline ledger rows through the cloud). No existing table or column is touched,
so the running app is unaffected whether or not this has been applied, and the
downgrade drops exactly what the upgrade created.

  ledger_devices  one row per registered ledger device; stores the SHA-256 of
                  an opaque per-device token, never the token itself
  ledger_rows     ledger rows verbatim, unique by event_id, insert-only; the
                  bigint id is the pull cursor
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = "013_ledger_relay"
down_revision: Union[str, None] = "012_backfill_item_barcodes"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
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


def downgrade() -> None:
    op.drop_index("ix_ledger_rows_device_id", table_name="ledger_rows")
    op.drop_table("ledger_rows")
    op.drop_table("ledger_devices")
