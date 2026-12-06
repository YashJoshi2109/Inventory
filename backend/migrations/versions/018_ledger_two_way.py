"""018_ledger_two_way: per-shelf quantities to the ledger, ledger rows into Postgres.

Revision ID: 018_ledger_two_way
Revises: 017_ledger_outbox
Create Date: 2026-12-06

Two halves (docs/LEDGER_CLOUD_BRIDGE.md, "Two-way sync"):

Cloud -> ledger, quantities. A trigger on ``stock_levels`` owes the relay a
stock snapshot of the item whenever its quantity on any shelf changes, whatever
wrote it: an inventory event, an import, a direct edit. The publisher turns it
into one ``command``/``stock`` row (the status algorithm skips command rows, in
this engine and in the Python reference, so single-location status is
untouched). Renaming a category now revises every real item in it.

Ledger -> cloud. ``ledger_ingest`` records what was done with every row a
phone or laptop pushed (applied, held for review, skipped, reversed), keyed by
the row's own ``event_id``, so a row is applied exactly once. ``ledger_review``
is the cloud's "needs review" list: conflicts and anything the ingester would
otherwise have to guess. ``ledger_settings`` holds the admin's ingest switch
and the ingester's bookkeeping. ``items.ledger_origin`` names the device that
registered an item offline.

No echo. Whatever the ingester writes runs with the transaction setting
``ledger.ingesting = on``; the outbox triggers enqueue nothing while it is set,
and an inventory event whose ``source`` starts with ``ledger`` or whose
envelope was minted by another device is never enqueued at all. A device's row
therefore never comes back to the relay as a cloud row. Stock snapshots are
still owed: they say what the cloud now holds, not what the device did.

Additive: three tables, one column, one trigger and new trigger function
bodies. The downgrade restores 017's functions and drops the rest.
"""
from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

revision: str = "018_ledger_two_way"
down_revision: Union[str, None] = "017_ledger_outbox"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

INGESTING = "coalesce(current_setting('ledger.ingesting', true), '') = 'on'"


# Deploy guard: no step may wait long for a lock a busy request holds. Cloud
# Run runs the migration as the new revision starts; a lock wait past this
# fails the deploy (and rolls the migration back) rather than stall requests.
LOCK_TIMEOUT = "5s"
STATEMENT_TIMEOUT = "60s"


def upgrade() -> None:
    op.execute(f"SET LOCAL lock_timeout = '{LOCK_TIMEOUT}'")
    op.execute(f"SET LOCAL statement_timeout = '{STATEMENT_TIMEOUT}'")

    op.create_table(
        "ledger_settings",
        sa.Column("key", sa.String(length=64), nullable=False),
        sa.Column("value", sa.Text(), nullable=False),
        sa.Column("changed_by", sa.Integer(), nullable=True),
        sa.Column("changed_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.PrimaryKeyConstraint("key", name="pk_ledger_settings"),
        sa.ForeignKeyConstraint(["changed_by"], ["users.id"], ondelete="SET NULL",
                                name="fk_ledger_settings_changed_by_users"),
    )

    op.create_table(
        "ledger_review",
        sa.Column("id", sa.Integer(), autoincrement=True, nullable=False),
        sa.Column("kind", sa.String(length=24), nullable=False),
        sa.Column("status", sa.String(length=12), server_default="open", nullable=False),
        sa.Column("item_id", sa.Integer(), nullable=True),
        # JSON list of the ledger event_ids an admin chooses between or acts on.
        sa.Column("event_ids", sa.Text(), nullable=False),
        sa.Column("detail", sa.Text(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column("resolved_by", sa.Integer(), nullable=True),
        sa.Column("resolved_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("resolution", sa.Text(), nullable=True),
        sa.PrimaryKeyConstraint("id", name="pk_ledger_review"),
        sa.ForeignKeyConstraint(["item_id"], ["items.id"], ondelete="SET NULL",
                                name="fk_ledger_review_item_id_items"),
        sa.ForeignKeyConstraint(["resolved_by"], ["users.id"], ondelete="SET NULL",
                                name="fk_ledger_review_resolved_by_users"),
        sa.CheckConstraint("status IN ('open', 'resolved', 'dismissed')", name="status"),
    )
    op.execute("CREATE INDEX ix_ledger_review_open ON ledger_review (id) WHERE status = 'open'")

    op.create_table(
        "ledger_ingest",
        sa.Column("event_id", sa.String(length=80), nullable=False),
        sa.Column("relay_id", sa.BigInteger(), nullable=False),
        sa.Column("device_id", sa.String(length=40), nullable=False),
        sa.Column("kind", sa.String(length=8), nullable=False),
        # applied | noop | held | skipped | reversed | voided
        sa.Column("outcome", sa.String(length=12), nullable=False),
        sa.Column("reason", sa.Text(), nullable=False, server_default=""),
        sa.Column("item_id", sa.Integer(), nullable=True),
        sa.Column("location_id", sa.Integer(), nullable=True),
        sa.Column("from_location_id", sa.Integer(), nullable=True),
        # The inventory_events.event_id this row produced, when it produced one.
        sa.Column("pg_event_id", sa.String(length=80), nullable=True),
        sa.Column("review_id", sa.Integer(), nullable=True),
        # The event a correction or confirmation names, so a target that
        # arrives after its correction is still corrected.
        sa.Column("target_event_id", sa.String(length=80), nullable=True),
        # A return names the stock-out it brings back, so one stock-out is
        # returned at most once and a return never invents stock.
        sa.Column("returns_event_id", sa.String(length=80), nullable=True),
        sa.Column("occurred_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("command", sa.String(length=16), nullable=False, server_default=""),
        sa.Column("location_code", sa.String(length=64), nullable=False, server_default=""),
        sa.Column("actor", sa.String(length=100), nullable=False, server_default=""),
        sa.Column("quantity", sa.Numeric(12, 4), nullable=True),
        sa.Column("processed_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.PrimaryKeyConstraint("event_id", name="pk_ledger_ingest"),
        sa.ForeignKeyConstraint(["item_id"], ["items.id"], ondelete="SET NULL",
                                name="fk_ledger_ingest_item_id_items"),
        sa.ForeignKeyConstraint(["review_id"], ["ledger_review.id"], ondelete="SET NULL",
                                name="fk_ledger_ingest_review_id_ledger_review"),
        sa.CheckConstraint(
            "outcome IN ('applied', 'noop', 'held', 'skipped', 'reversed', 'voided')", name="outcome"),
    )
    op.execute("CREATE INDEX ix_ledger_ingest_item_time ON ledger_ingest (item_id, occurred_at)")
    op.execute("CREATE INDEX ix_ledger_ingest_held ON ledger_ingest (processed_at) WHERE outcome = 'held'")
    # A check-out is open while its applied returns add up to less than it took.
    op.execute("CREATE INDEX ix_ledger_ingest_returns ON ledger_ingest (returns_event_id) "
               "WHERE returns_event_id IS NOT NULL AND outcome = 'applied'")
    # Every inventory event undone by a void or a conflict resolution, once:
    # the primary key is what stops a second void from undoing it again.
    op.create_table(
        "ledger_reversals",
        sa.Column("target_event_id", sa.String(length=80), nullable=False),
        sa.Column("reversal_event_id", sa.String(length=80), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.PrimaryKeyConstraint("target_event_id", name="pk_ledger_reversals"),
    )
    op.execute("CREATE INDEX ix_ledger_ingest_target ON ledger_ingest (target_event_id) "
               "WHERE target_event_id IS NOT NULL")
    op.execute("CREATE INDEX ix_ledger_ingest_review ON ledger_ingest (review_id) WHERE review_id IS NOT NULL")
    op.execute("CREATE INDEX ix_ledger_ingest_pg_event ON ledger_ingest (pg_event_id) WHERE pg_event_id IS NOT NULL")

    # The ingester finds an item by any label, whatever its case, and the cloud
    # pages find the relay rows that name an item.
    op.execute("CREATE INDEX ix_item_barcodes_value_upper ON item_barcodes (upper(barcode_value))")
    op.execute("""CREATE INDEX ix_ledger_rows_value_upper ON ledger_rows
                  (upper((row_json::jsonb) ->> 'value')) WHERE kind = 'log'""")
    op.execute("""CREATE INDEX ix_ledger_rows_corrections ON ledger_rows (id)
                  WHERE kind = 'log' AND (row_json::jsonb) ->> 'event_type' = 'correction'""")

    # The outbox learns two new debts: a stock snapshot of an item, and a raw
    # ledger row the cloud device writes itself (a void that resolves a review).
    op.execute("ALTER TABLE ledger_outbox DROP CONSTRAINT ck_ledger_outbox_source")
    op.execute("ALTER TABLE ledger_outbox DROP CONSTRAINT ck_ledger_outbox_op")
    op.execute("""ALTER TABLE ledger_outbox ADD CONSTRAINT ck_ledger_outbox_source
                  CHECK (source IN ('item', 'event', 'stock', 'ledger'))""")
    op.execute("""ALTER TABLE ledger_outbox ADD CONSTRAINT ck_ledger_outbox_op
                  CHECK (op IN ('add', 'revise', 'retire', 'event', 'opening', 'stock', 'raw'))""")
    # At most one pending snapshot per item: ten stock moves in one request owe one row.
    op.execute("""CREATE UNIQUE INDEX uq_ledger_outbox_stock_pending ON ledger_outbox (source_id)
                  WHERE op = 'stock' AND published_at IS NULL""")

    _install_functions(two_way=True)
    op.execute("""
        CREATE TRIGGER trg_ledger_outbox_stock
            AFTER INSERT OR UPDATE OF quantity OR DELETE ON stock_levels
            FOR EACH ROW EXECUTE FUNCTION ledger_outbox_stock()
    """)
    op.execute("""
        CREATE TRIGGER trg_ledger_outbox_category
            AFTER UPDATE OF name ON categories
            FOR EACH ROW EXECUTE FUNCTION ledger_outbox_category()
    """)
    # Last, and brief: adding a nullable column takes ACCESS EXCLUSIVE on
    # items for a catalog change only (no rewrite), after every other step.
    op.add_column("items", sa.Column("ledger_origin", sa.String(length=40), nullable=True))


def _install_functions(two_way: bool) -> None:
    skip = f"IF {INGESTING} THEN RETURN {{ret}}; END IF;" if two_way else ""
    origin = "AND NEW.ledger_origin IS NULL" if two_way else ""
    op.execute(f"""
        CREATE OR REPLACE FUNCTION ledger_outbox_item()
        RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
            {skip.format(ret="CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END")}
            IF TG_OP = 'INSERT' THEN
                IF NEW.owner_id IS NULL {origin} THEN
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
    op.execute(f"""
        CREATE OR REPLACE FUNCTION ledger_outbox_item_barcode()
        RETURNS trigger LANGUAGE plpgsql AS $$
        DECLARE
            iid integer := CASE WHEN TG_OP = 'DELETE' THEN OLD.item_id ELSE NEW.item_id END;
        BEGIN
            {skip.format(ret="NULL")}
            IF EXISTS (SELECT 1 FROM items WHERE id = iid AND owner_id IS NULL) THEN
                PERFORM ledger_outbox_enqueue('item', iid, 'revise', NULL);
            END IF;
            RETURN NULL;
        END;
        $$
    """)
    own = ("""AND NEW.source NOT LIKE 'ledger%'
                   AND NEW.device_id = (SELECT device_id FROM ledger_identity WHERE id = 1)"""
           if two_way else "")
    op.execute(f"""
        CREATE OR REPLACE FUNCTION ledger_outbox_event()
        RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
            {skip.format(ret="NULL")}
            IF EXISTS (SELECT 1 FROM items WHERE id = NEW.item_id AND owner_id IS NULL)
                   {own} THEN
                PERFORM ledger_outbox_enqueue('event', NEW.id, 'event', NULL);
            END IF;
            RETURN NULL;
        END;
        $$
    """)
    if not two_way:
        return
    # Not gated on ledger.ingesting: a device's move changes what the cloud
    # holds, and every device must learn the new quantities.
    op.execute("""
        CREATE OR REPLACE FUNCTION ledger_outbox_stock()
        RETURNS trigger LANGUAGE plpgsql AS $$
        DECLARE
            iid integer := CASE WHEN TG_OP = 'DELETE' THEN OLD.item_id ELSE NEW.item_id END;
        BEGIN
            IF TG_OP = 'UPDATE' AND NEW.quantity IS NOT DISTINCT FROM OLD.quantity THEN
                RETURN NULL;
            END IF;
            IF EXISTS (SELECT 1 FROM items WHERE id = iid AND owner_id IS NULL) THEN
                -- DO UPDATE, not DO NOTHING: it waits for a delivery that has
                -- claimed the pending row, and once that row is published it
                -- owes a new one, so this change is never lost to the race.
                INSERT INTO ledger_outbox (source, source_id, op)
                VALUES ('item', iid, 'stock')
                ON CONFLICT (source_id) WHERE op = 'stock' AND published_at IS NULL
                DO UPDATE SET enqueued_at = now();
            END IF;
            RETURN NULL;
        END;
        $$
    """)
    op.execute(f"""
        CREATE OR REPLACE FUNCTION ledger_outbox_category()
        RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
            IF {INGESTING} OR NEW.name IS NOT DISTINCT FROM OLD.name THEN
                RETURN NULL;
            END IF;
            PERFORM ledger_outbox_enqueue('item', i.id, 'revise', NULL)
               FROM items i WHERE i.category_id = NEW.id AND i.owner_id IS NULL;
            RETURN NULL;
        END;
        $$
    """)


def downgrade() -> None:
    op.execute(f"SET LOCAL lock_timeout = '{LOCK_TIMEOUT}'")
    op.execute(f"SET LOCAL statement_timeout = '{STATEMENT_TIMEOUT}'")
    op.execute("DROP TRIGGER IF EXISTS trg_ledger_outbox_category ON categories")
    op.execute("DROP TRIGGER IF EXISTS trg_ledger_outbox_stock ON stock_levels")
    op.execute("DROP FUNCTION IF EXISTS ledger_outbox_category()")
    op.execute("DROP FUNCTION IF EXISTS ledger_outbox_stock()")
    _install_functions(two_way=False)
    op.execute("DROP INDEX IF EXISTS uq_ledger_outbox_stock_pending")
    # Debts of the new kinds cannot be expressed under 017's constraints.
    # A void that resolves a review is a ruling every device must still
    # receive; dropping it unpublished would leave the devices in conflict.
    owed = op.get_bind().execute(sa.text(
        "SELECT count(*) FROM ledger_outbox WHERE op = 'raw' AND published_at IS NULL")).scalar_one()
    if owed:
        raise RuntimeError(f"{owed} resolution row(s) are not yet published to the relay; deliver them "
                           "(POST /api/v1/ledger/cloud/deliver) before downgrading")
    # Unpublished stock snapshots are derived and are owed again by the backfill.
    op.execute("DELETE FROM ledger_outbox WHERE op = 'stock' AND published_at IS NULL")
    op.execute("DELETE FROM ledger_outbox WHERE op IN ('stock', 'raw') OR source = 'ledger'")
    op.execute("ALTER TABLE ledger_outbox DROP CONSTRAINT ck_ledger_outbox_source")
    op.execute("ALTER TABLE ledger_outbox DROP CONSTRAINT ck_ledger_outbox_op")
    op.execute("""ALTER TABLE ledger_outbox ADD CONSTRAINT ck_ledger_outbox_source
                  CHECK (source IN ('item', 'event', 'stock'))""")
    op.execute("""ALTER TABLE ledger_outbox ADD CONSTRAINT ck_ledger_outbox_op
                  CHECK (op IN ('add', 'revise', 'retire', 'event', 'opening'))""")
    op.execute("DROP INDEX IF EXISTS ix_ledger_rows_corrections")
    op.execute("DROP INDEX IF EXISTS ix_ledger_rows_value_upper")
    op.execute("DROP INDEX IF EXISTS ix_item_barcodes_value_upper")
    op.drop_table("ledger_reversals")
    op.drop_table("ledger_ingest")
    op.execute("DROP INDEX IF EXISTS ix_ledger_review_open")
    op.drop_table("ledger_review")
    op.drop_table("ledger_settings")
    op.drop_column("items", "ledger_origin")
