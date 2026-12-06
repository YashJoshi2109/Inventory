"""017_ledger_outbox: the cloud app's own ledger, owed to the relay.

Revision ID: 017_ledger_outbox
Revises: 016_barcode_qr_image
Create Date: 2026-12-06

The cloud app becomes a ledger device (docs/LEDGER_CLOUD_BRIDGE.md). Every
change to the lab's real inventory has to reach the relay as a ledger row, and
nothing a user saved may be lost when that does not happen at once. So the
change and the debt are written together: triggers on the tables the app
writes put a row in ``ledger_outbox`` inside the same transaction, and the
publisher (app/services/ledger_publisher.py) pays the debt later by inserting
ledger rows into ``ledger_rows``.

Triggers, not service code, for the reason migration 013 gives: items and
events are written from several services, the importer, the sandbox seeder and
by hand, and a rule each call site must remember is missed exactly once.

Only the lab's real inventory is enqueued. Sandbox rows (``owner_id`` set) are
per-user demo copies and never enter the real ledger; the relay already
refuses a sandbox device, and the manual forbids undisclosed seeded data.

It also adds ``ledger_location_map``: the lab's ruling on which printed
ledger label a cloud location is, empty until someone decides.

Additive: two new tables, four trigger functions, three triggers. No existing
column or row changes. The downgrade drops exactly these.
"""
from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

revision: str = "017_ledger_outbox"
down_revision: Union[str, None] = "016_barcode_qr_image"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        "ledger_outbox",
        sa.Column("id", sa.BigInteger(), autoincrement=True, nullable=False),
        sa.Column("source", sa.String(length=8), nullable=False),
        sa.Column("source_id", sa.Integer(), nullable=False),
        sa.Column("op", sa.String(length=8), nullable=False),
        sa.Column("snapshot", sa.Text(), nullable=True),
        sa.Column("enqueued_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column("published_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("kind", sa.String(length=8), nullable=True),
        sa.Column("event_id", sa.String(length=80), nullable=True),
        sa.Column("row_json", sa.Text(), nullable=True),
        sa.Column("attempts", sa.Integer(), server_default="0", nullable=False),
        sa.Column("last_error", sa.Text(), nullable=True),
        sa.PrimaryKeyConstraint("id", name="pk_ledger_outbox"),
        sa.UniqueConstraint("event_id", name="uq_ledger_outbox_event_id"),
        sa.CheckConstraint("source IN ('item', 'event', 'stock')", name="source"),
        sa.CheckConstraint("op IN ('add', 'revise', 'retire', 'event', 'opening')", name="op"),
    )
    # An item is added once, an event published once, and a shelf's opening
    # balance published once: this index is what makes the backfill
    # idempotent, and what lets the triggers and the backfill race without
    # double-publishing.
    op.execute("""
        CREATE UNIQUE INDEX uq_ledger_outbox_once ON ledger_outbox (source, source_id)
         WHERE op IN ('add', 'event', 'opening')
    """)
    op.execute("CREATE INDEX ix_ledger_outbox_pending ON ledger_outbox (id) WHERE published_at IS NULL")
    op.execute("CREATE INDEX ix_ledger_outbox_source ON ledger_outbox (source, source_id)")

    # The lab's ruling, per cloud location, on which printed ledger label it
    # is (e.g. cloud shelf A1 -> LOC-BACK-A1). Empty until someone in the lab
    # decides; an unmapped location publishes as LOC-<code>. Admin-edited in
    # the cloud app. A mapping applies to rows published after it is set:
    # rows already in the relay are permanent, so decide before the backfill.
    op.create_table(
        "ledger_location_map",
        sa.Column("location_id", sa.Integer(), nullable=False),
        sa.Column("ledger_code", sa.String(length=64), nullable=False),
        sa.Column("updated_by", sa.Integer(), nullable=True),
        sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.PrimaryKeyConstraint("location_id", name="pk_ledger_location_map"),
        sa.ForeignKeyConstraint(["location_id"], ["locations.id"], ondelete="CASCADE",
                                name="fk_ledger_location_map_location_id_locations"),
        sa.ForeignKeyConstraint(["updated_by"], ["users.id"], ondelete="SET NULL",
                                name="fk_ledger_location_map_updated_by_users"),
        sa.CheckConstraint("ledger_code ~ '^LOC-[A-Z0-9-]+$'", name="ledger_code"),
    )

    op.execute("""
        CREATE OR REPLACE FUNCTION ledger_outbox_enqueue(src text, sid integer, what text, snap text)
        RETURNS void LANGUAGE sql AS $$
            INSERT INTO ledger_outbox (source, source_id, op, snapshot)
            VALUES (src, sid, what, snap)
            ON CONFLICT DO NOTHING
        $$
    """)

    # Items: add on insert; revise or retire when something the ledger carries
    # changes; retire on a hard delete, with a snapshot, since the row is gone
    # by the time the publisher looks.
    op.execute("""
        CREATE OR REPLACE FUNCTION ledger_outbox_item()
        RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
            IF TG_OP = 'INSERT' THEN
                IF NEW.owner_id IS NULL THEN
                    PERFORM ledger_outbox_enqueue('item', NEW.id, 'add', NULL);
                END IF;
                RETURN NEW;
            ELSIF TG_OP = 'UPDATE' THEN
                IF NEW.owner_id IS NULL
                   AND (NEW.name, NEW.category_id, NEW.is_active)
                       IS DISTINCT FROM (OLD.name, OLD.category_id, OLD.is_active) THEN
                    PERFORM ledger_outbox_enqueue(
                        'item', NEW.id,
                        CASE WHEN OLD.is_active AND NOT NEW.is_active THEN 'retire' ELSE 'revise' END,
                        NULL);
                END IF;
                RETURN NEW;
            ELSE
                IF OLD.owner_id IS NULL THEN
                    PERFORM ledger_outbox_enqueue('item', OLD.id, 'retire',
                        json_build_object('ledger_item_id', OLD.ledger_item_id,
                                          'name', OLD.name)::text);
                END IF;
                RETURN OLD;
            END IF;
        END;
        $$
    """)
    op.execute("""
        CREATE TRIGGER trg_ledger_outbox_item
            AFTER INSERT OR UPDATE OR DELETE ON items
            FOR EACH ROW EXECUTE FUNCTION ledger_outbox_item()
    """)

    # A barcode is how the ledger finds an item, so changing one revises it.
    op.execute("""
        CREATE OR REPLACE FUNCTION ledger_outbox_item_barcode()
        RETURNS trigger LANGUAGE plpgsql AS $$
        DECLARE
            iid integer := CASE WHEN TG_OP = 'DELETE' THEN OLD.item_id ELSE NEW.item_id END;
        BEGIN
            IF EXISTS (SELECT 1 FROM items WHERE id = iid AND owner_id IS NULL) THEN
                PERFORM ledger_outbox_enqueue('item', iid, 'revise', NULL);
            END IF;
            RETURN NULL;
        END;
        $$
    """)
    op.execute("""
        CREATE TRIGGER trg_ledger_outbox_item_barcode
            AFTER INSERT OR UPDATE OF barcode_value OR DELETE ON item_barcodes
            FOR EACH ROW EXECUTE FUNCTION ledger_outbox_item_barcode()
    """)

    op.execute("""
        CREATE OR REPLACE FUNCTION ledger_outbox_event()
        RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
            IF EXISTS (SELECT 1 FROM items WHERE id = NEW.item_id AND owner_id IS NULL) THEN
                PERFORM ledger_outbox_enqueue('event', NEW.id, 'event', NULL);
            END IF;
            RETURN NULL;
        END;
        $$
    """)
    op.execute("""
        CREATE TRIGGER trg_ledger_outbox_event
            AFTER INSERT ON inventory_events
            FOR EACH ROW EXECUTE FUNCTION ledger_outbox_event()
    """)


def downgrade() -> None:
    op.execute("DROP TRIGGER IF EXISTS trg_ledger_outbox_event ON inventory_events")
    op.execute("DROP TRIGGER IF EXISTS trg_ledger_outbox_item_barcode ON item_barcodes")
    op.execute("DROP TRIGGER IF EXISTS trg_ledger_outbox_item ON items")
    op.execute("DROP FUNCTION IF EXISTS ledger_outbox_event()")
    op.execute("DROP FUNCTION IF EXISTS ledger_outbox_item_barcode()")
    op.execute("DROP FUNCTION IF EXISTS ledger_outbox_item()")
    op.execute("DROP FUNCTION IF EXISTS ledger_outbox_enqueue(text, integer, text, text)")
    op.drop_table("ledger_location_map")
    op.drop_table("ledger_outbox")
