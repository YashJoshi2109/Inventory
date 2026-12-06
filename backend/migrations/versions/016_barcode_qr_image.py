"""016_barcode_qr_image

Revision ID: 016_barcode_qr_image
Revises: 015_ledger_relay
Create Date: 2026-12-05

Close a model/migration drift: ItemBarcode.qr_image and LocationBarcode.qr_image
(bytea, nullable) are declared in app/models and exist in the production
database, but no migration ever created them. A database replayed from empty
therefore lacked both columns, and any ORM query that loads a barcode row
failed with "column item_barcodes.qr_image does not exist" (item detail, item
PATCH, deleting a location whose barcodes cascade).

The upgrade adds each column only when it is absent, so on production, where
both already exist, it changes nothing: no ALTER is issued and no row is
touched. On a database built from the migration chain it adds two nullable
columns with no default, which is a catalog-only change in Postgres.

The downgrade is deliberately a no-op. This migration cannot know whether a
column was created by it or was already there (as on production), and
dropping it would discard stored QR images that predate this revision. Leaving
the columns in place on downgrade is harmless: they are nullable, and the
upgrade skips them when re-applied.
"""
import sqlalchemy as sa
from alembic import op

revision = "016_barcode_qr_image"
down_revision = "015_ledger_relay"
branch_labels = None
depends_on = None

TABLES = ("item_barcodes", "location_barcodes")


def upgrade() -> None:
    insp = sa.inspect(op.get_bind())
    for table in TABLES:
        columns = {c["name"] for c in insp.get_columns(table)}
        if "qr_image" not in columns:
            op.add_column(table, sa.Column("qr_image", sa.LargeBinary(), nullable=True))


def downgrade() -> None:
    # See the module docstring: the columns may predate this revision.
    pass
