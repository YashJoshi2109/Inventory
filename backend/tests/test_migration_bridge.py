"""The bridge from the retired 013_ledger_relay onto the shared chain.

Production applied the ledger relay as `013_ledger_relay` (revising 012)
before this repository converged on sear-labs/lab-inventory-system's chain,
where the same tables arrive in `015_ledger_relay` after 013_ledger_envelope
and 014_item_ledger_id. migrations/env.py rewrites the recorded revision to
012 and 015 adopts the existing tables. These tests build a database in
exactly production's shape, with rows in it, and run the real
`alembic upgrade head` over it:

  * it reaches head (016_barcode_qr_image), with every row kept, stored
    barcode QR images untouched, and the envelope and item ids backfilled
  * running it a second time changes nothing
  * a relay table that does not match stops the upgrade, and the rollback
    leaves the database recorded at 013_ledger_relay, untouched

Each test uses a throwaway database created next to DATABASE_URL_SYNC's and
dropped afterwards; they skip with a reason when DATABASE_URL_SYNC is unset.
"""
from __future__ import annotations

import importlib.util
import os
import uuid
from pathlib import Path

import pytest
import sqlalchemy as sa
from alembic import command
from alembic.config import Config
from alembic.migration import MigrationContext
from alembic.operations import Operations
from sqlalchemy.engine import make_url
from sqlalchemy.pool import NullPool

PG_URL = os.getenv("DATABASE_URL_SYNC", "")
BACKEND = Path(__file__).resolve().parents[1]
RELAY = BACKEND / "migrations" / "versions" / "015_ledger_relay.py"

pytestmark = pytest.mark.skipif(
    not PG_URL, reason="set DATABASE_URL_SYNC to a Postgres where databases can be created"
)


def _alembic(conn: sa.Connection, *args: str, fn=command.upgrade) -> None:
    cfg = Config(str(BACKEND / "alembic.ini"))
    cfg.set_main_option("script_location", str(BACKEND / "migrations"))
    cfg.attributes["connection"] = conn
    fn(cfg, *args)


def _relay_module():
    spec = importlib.util.spec_from_file_location("relay_015", RELAY)
    mod = importlib.util.module_from_spec(spec)
    assert spec.loader
    spec.loader.exec_module(mod)
    return mod


@pytest.fixture
def scratch_engine():
    name = f"bridge_test_{uuid.uuid4().hex[:10]}"
    server = sa.create_engine(make_url(PG_URL).set(database="postgres"),
                              poolclass=NullPool, isolation_level="AUTOCOMMIT")
    with server.connect() as c:
        c.execute(sa.text(f'CREATE DATABASE "{name}"'))
    engine = sa.create_engine(make_url(PG_URL).set(database=name), poolclass=NullPool)
    try:
        yield engine
    finally:
        engine.dispose()
        with server.connect() as c:
            c.execute(sa.text(f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)'))
        server.dispose()


def _production_shape(engine) -> None:
    """012, plus the relay tables as 013_ledger_relay made them, plus rows.

    Production also has the barcode qr_image columns, which no migration
    before 016 created, and stored images in them.
    """
    with engine.connect() as conn:
        _alembic(conn, "012_backfill_item_barcodes")
    relay = _relay_module()
    with engine.begin() as conn:
        with Operations.context(MigrationContext.configure(conn)):
            relay._create_tables()
        conn.execute(sa.text("UPDATE alembic_version SET version_num = '013_ledger_relay'"))
        conn.execute(sa.text("ALTER TABLE item_barcodes ADD COLUMN qr_image bytea"))
        conn.execute(sa.text("ALTER TABLE location_barcodes ADD COLUMN qr_image bytea"))
        for n in range(1, 4):
            conn.execute(sa.text(
                "INSERT INTO items (sku, name, unit) VALUES (:s, :n, 'pcs')"),
                {"s": f"BRIDGE-{n}", "n": f"bridge item {n}"})
        item_id = conn.execute(sa.text("SELECT min(id) FROM items")).scalar_one()
        conn.execute(sa.text(
            "INSERT INTO item_barcodes (item_id, barcode_type, barcode_value, qr_image, is_primary, label_printed) "
            "VALUES (:i, 'qr', 'BRIDGE-QR-1', :img, true, false)"), {"i": item_id, "img": b"\x89PNG-stored"})
        for _ in range(5):
            conn.execute(sa.text(
                "INSERT INTO inventory_events (event_kind, item_id, quantity) "
                "VALUES ('STOCK_IN', :i, 1)"), {"i": item_id})
        conn.execute(sa.text(
            "INSERT INTO ledger_devices (device_id, label, token_hash) "
            "VALUES ('INVPHONE', 'phone', :h)"), {"h": "a" * 64})
        conn.execute(sa.text(
            "INSERT INTO ledger_rows (event_id, device_id, kind, row_json) "
            "VALUES ('INVPHONE-000001', 'INVPHONE', 'event', '{\"x\": 1}')"))


def _snapshot(engine) -> dict:
    with engine.connect() as c:
        return {
            "version": c.execute(sa.text("SELECT version_num FROM alembic_version")).scalars().all(),
            "items": c.execute(sa.text("SELECT id, sku, name FROM items ORDER BY id")).all(),
            "events": c.execute(sa.text(
                "SELECT id, event_kind, item_id, quantity FROM inventory_events ORDER BY id")).all(),
            "devices": c.execute(sa.text(
                "SELECT id, device_id, label, token_hash FROM ledger_devices ORDER BY id")).all(),
            "rows": c.execute(sa.text(
                "SELECT id, event_id, device_id, kind, row_json, received_at "
                "FROM ledger_rows ORDER BY id")).all(),
            "qr_images": c.execute(sa.text(
                "SELECT id, barcode_value, qr_image FROM item_barcodes ORDER BY id")).all(),
        }


def test_production_shape_upgrades_to_head_keeping_every_row(scratch_engine):
    _production_shape(scratch_engine)
    before = _snapshot(scratch_engine)
    assert before["version"] == ["013_ledger_relay"]

    with scratch_engine.connect() as conn:
        _alembic(conn, "head")

    after = _snapshot(scratch_engine)
    assert after["version"] == ["016_barcode_qr_image"]
    for key in ("items", "events", "devices", "rows", "qr_images"):
        assert after[key] == before[key], key

    with scratch_engine.connect() as c:
        device = c.execute(sa.text("SELECT device_id FROM ledger_identity")).scalar_one()
        events = c.execute(sa.text(
            "SELECT id, seq, device_id, event_id FROM inventory_events ORDER BY id")).all()
        assert all(e.seq == e.id and e.device_id == device and e.event_id for e in events)
        assert c.execute(sa.text(
            "SELECT count(*) FROM items WHERE ledger_item_id IS NULL")).scalar_one() == 0
        triggers = set(c.execute(sa.text(
            "SELECT tgname FROM pg_trigger WHERE NOT tgisinternal")).scalars())
        assert {"trg_inventory_event_envelope", "trg_inventory_event_append_only",
                "trg_item_ledger_id_mint", "trg_item_ledger_id_set_once"} <= triggers


def test_a_second_upgrade_changes_nothing(scratch_engine):
    _production_shape(scratch_engine)
    with scratch_engine.connect() as conn:
        _alembic(conn, "head")
    first = _snapshot(scratch_engine)
    with scratch_engine.connect() as conn:
        _alembic(conn, "head")
    assert _snapshot(scratch_engine) == first


def test_a_mismatched_relay_table_stops_and_rolls_back_the_bridge(scratch_engine):
    _production_shape(scratch_engine)
    with scratch_engine.begin() as c:
        c.execute(sa.text("ALTER TABLE ledger_rows ADD COLUMN surprise text"))
    before = _snapshot(scratch_engine)

    with scratch_engine.connect() as conn:
        with pytest.raises(RuntimeError, match="do not match"):
            _alembic(conn, "head")

    assert _snapshot(scratch_engine) == before
    with scratch_engine.connect() as c:
        assert c.execute(sa.text(
            "SELECT to_regclass('ledger_identity') IS NULL")).scalar_one()


def test_an_empty_database_replays_to_head_and_back_to_012(scratch_engine):
    with scratch_engine.connect() as conn:
        _alembic(conn, "head")
    with scratch_engine.connect() as conn:
        _alembic(conn, "012_backfill_item_barcodes", fn=command.downgrade)
    with scratch_engine.connect() as c:
        assert c.execute(sa.text("SELECT version_num FROM alembic_version")).scalar_one() \
            == "012_backfill_item_barcodes"
        assert c.execute(sa.text("SELECT to_regclass('ledger_rows') IS NULL")).scalar_one()
    with scratch_engine.connect() as conn:
        _alembic(conn, "head")
    with scratch_engine.connect() as c:
        assert c.execute(sa.text("SELECT version_num FROM alembic_version")).scalar_one() \
            == "016_barcode_qr_image"


def test_an_empty_database_has_every_column_the_models_declare(scratch_engine):
    # 016 closes the drift between app.models and the chain (the barcode
    # qr_image columns); a replay from empty must match the models.
    import app.models  # noqa: F401
    from app.core.database import Base

    with scratch_engine.connect() as conn:
        _alembic(conn, "head")
    insp = sa.inspect(scratch_engine)
    missing = [
        f"{t.name}.{col.name}"
        for t in Base.metadata.sorted_tables
        if insp.has_table(t.name)
        for col in t.columns
        if col.name not in {c["name"] for c in insp.get_columns(t.name)}
    ]
    assert missing == []
