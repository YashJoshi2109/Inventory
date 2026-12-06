"""Give every item the id the lab's master ledger knows it by.

Adds items.ledger_item_id: ITM-<install>-<n>, minted by a BEFORE INSERT
trigger from this install's ledger_identity (migration 013), and refused by a
BEFORE UPDATE trigger once set.

Why not `sku`
-------------
`sku` is business data, and business data gets edited: the importer
upper-cases it, the sandbox rewrites it as SBX-<sku>-<owner>, and somebody
will fix a typo in one. If the link to the master ledger were the SKU, that
typo fix would detach the item from its whole history there, silently. An
identity has to be something nobody has a reason to change, so it is a
separate column and the database refuses to change it.

Why this format
---------------
It is the format sear-labs/raid-ledger-baseline mints (ledger.py,
format_item_id), so an item keeps one name on every install. The install's
name is in the id because the baseline used to mint ITM-0001 from a counter
shared by nobody: two installs adding offline both minted ITM-0001, and
approving one on the other replaced the local item without an error.

Steps, in an order that matters for the same reasons as 013's:

  1. the counter and the SQL definition of the format
  2. the column, nullable
  3. backfill existing items
  4. advance the counter past the backfill
  5. NOT NULL and UNIQUE
  6. mint on insert
  7. refuse a change once set

Revision ID: 014_item_ledger_id
Revises: 013_ledger_envelope
"""
from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

revision: str = "014_item_ledger_id"
down_revision: Union[str, None] = "013_ledger_envelope"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

SEQ = "inventory_item_seq"
PAD = 4


def upgrade() -> None:
    # ── 1. counter and format ────────────────────────────────────────────────
    op.execute(f"CREATE SEQUENCE IF NOT EXISTS {SEQ} AS bigint MINVALUE 1")
    # Must match app/core/ledger_envelope.py::item_minter and format_item_id,
    # and through them the baseline's ledger.py. INV-FA7535 mints FA7535; a
    # hand-set id without the INV- prefix is used whole. No LIKE pattern, so
    # there is no % for a driver's paramstyle to interpret.
    op.execute("""
        CREATE OR REPLACE FUNCTION ledger_item_minter(device text)
        RETURNS text LANGUAGE sql IMMUTABLE AS $$
            SELECT CASE
                WHEN left(upper(device), 4) = 'INV-' AND length(device) > 4
                THEN substr(upper(device), 5)
                ELSE upper(device)
            END
        $$
    """)
    op.execute(f"""
        CREATE OR REPLACE FUNCTION ledger_format_item_id(device text, n bigint)
        RETURNS text LANGUAGE sql IMMUTABLE AS $$
            SELECT 'ITM-' || ledger_item_minter(device) || '-' || ledger_pad(n, {PAD})
        $$
    """)

    # ── 2. column ────────────────────────────────────────────────────────────
    op.add_column("items", sa.Column("ledger_item_id", sa.String(64), nullable=True))

    # ── 3. backfill ──────────────────────────────────────────────────────────
    # Every existing item was created by this install, and `id` is already a
    # unique per-install counter, so it is the honest number - the same
    # argument as 013's seq = id.
    op.execute("""
        UPDATE items i
           SET ledger_item_id = ledger_format_item_id(li.device_id, i.id)
          FROM ledger_identity li
         WHERE li.id = 1
           AND i.ledger_item_id IS NULL
    """)

    # ── 4. counter past the backfill ─────────────────────────────────────────
    op.execute(f"""
        SELECT setval('{SEQ}',
                      (SELECT COALESCE(MAX(id), 0) + 1 FROM items),
                      false)
    """)

    # ── 5. constraints ───────────────────────────────────────────────────────
    op.alter_column("items", "ledger_item_id", nullable=False)
    op.create_unique_constraint("uq_items_ledger_item_id", "items", ["ledger_item_id"])

    # ── 6. mint on insert ────────────────────────────────────────────────────
    # An explicit value is kept: an item arriving from another install already
    # has its name, and re-minting it would detach it from that install's
    # events.
    op.execute("""
        CREATE OR REPLACE FUNCTION item_ledger_id_mint()
        RETURNS trigger AS $$
        DECLARE
            dev text;
        BEGIN
            IF NEW.ledger_item_id IS NULL OR NEW.ledger_item_id = '' THEN
                SELECT device_id INTO dev FROM ledger_identity WHERE id = 1;
                IF dev IS NULL THEN
                    RAISE EXCEPTION USING MESSAGE =
                        'ledger_identity has no row; migration 013_ledger_envelope did not complete';
                END IF;
                NEW.ledger_item_id := ledger_format_item_id(dev, nextval('inventory_item_seq'));
            END IF;
            RETURN NEW;
        END;
        $$ LANGUAGE plpgsql
    """)
    op.execute("""
        DROP TRIGGER IF EXISTS trg_item_ledger_id_mint ON items;
        CREATE TRIGGER trg_item_ledger_id_mint
            BEFORE INSERT ON items
            FOR EACH ROW EXECUTE FUNCTION item_ledger_id_mint()
    """)

    # ── 7. set once ──────────────────────────────────────────────────────────
    # Only this column. Items are edited all the time and must stay editable;
    # a guard that blocked ordinary edits would be dropped within a week.
    op.execute("""
        CREATE OR REPLACE FUNCTION item_ledger_id_set_once()
        RETURNS trigger AS $$
        BEGIN
            IF NEW.ledger_item_id IS DISTINCT FROM OLD.ledger_item_id THEN
                RAISE EXCEPTION USING MESSAGE =
                    'items.ledger_item_id is set once (' ||
                    COALESCE(OLD.ledger_item_id, '?') || ' -> ' ||
                    COALESCE(NEW.ledger_item_id, 'NULL') || '). ' ||
                    'It is this item''s name in the lab ledger; edit sku instead.';
            END IF;
            RETURN NEW;
        END;
        $$ LANGUAGE plpgsql
    """)
    op.execute("""
        DROP TRIGGER IF EXISTS trg_item_ledger_id_set_once ON items;
        CREATE TRIGGER trg_item_ledger_id_set_once
            BEFORE UPDATE OF ledger_item_id ON items
            FOR EACH ROW EXECUTE FUNCTION item_ledger_id_set_once()
    """)


def downgrade() -> None:
    op.execute("DROP TRIGGER IF EXISTS trg_item_ledger_id_set_once ON items")
    op.execute("DROP FUNCTION IF EXISTS item_ledger_id_set_once()")
    op.execute("DROP TRIGGER IF EXISTS trg_item_ledger_id_mint ON items")
    op.execute("DROP FUNCTION IF EXISTS item_ledger_id_mint()")
    op.drop_constraint("uq_items_ledger_item_id", "items", type_="unique")
    op.drop_column("items", "ledger_item_id")
    op.execute("DROP FUNCTION IF EXISTS ledger_format_item_id(text, bigint)")
    op.execute("DROP FUNCTION IF EXISTS ledger_item_minter(text)")
    op.execute(f"DROP SEQUENCE IF EXISTS {SEQ}")
