"""The cloud app as a ledger device: the mapping, the backfill, the outbox.

Two halves:

* **Mapping** -- pure functions, always run. Every inventory event kind has a
  test that states the ledger row it becomes (docs/LEDGER_CLOUD_BRIDGE.md is
  the table these hold the code to).
* **Database** -- a throwaway database next to DATABASE_URL_SYNC's, migrated
  with the real chain (the outbox is filled by triggers, so a schema built from
  the models would prove nothing), seeded with scripts/ledger_fixture.py, and
  dropped afterwards. Skips with a reason when DATABASE_URL_SYNC is unset; CI
  sets it.
"""
from __future__ import annotations

import json
import os
import uuid
from datetime import datetime, timezone
from decimal import Decimal
from pathlib import Path

import pytest
import pytest_asyncio
import sqlalchemy as sa
from sqlalchemy.engine import make_url
from sqlalchemy.pool import NullPool

from app.services import ledger_publisher as lp
from app.services.ledger_publisher import EventFacts, ItemFacts, event_row, item_row

BACKEND = Path(__file__).resolve().parents[1]
PG_URL = os.getenv("DATABASE_URL_SYNC", "")
EVENT_COLS = list(lp.EVENT_COLUMNS)
ITEM_COLS = list(lp.ITEM_COLUMNS)
T = datetime(2026, 10, 1, 16, 0, 5, 123456, tzinfo=timezone.utc)


def facts(kind: str, **kw) -> EventFacts:
    base = dict(event_id="INV-ABC123-000042", device_id="INV-ABC123", seq=42, occurred_at=T,
                kind=kind, ledger_item_id="ITM-ABC123-0007", quantity=Decimal("2.0000"),
                source="scan", from_code=None, to_code=None, actor="maria")
    base.update(kw)
    return EventFacts(**base)


# -- identifiers ------------------------------------------------------------------

def test_a_valid_gtin_of_any_length_is_stored_as_gtin14():
    assert lp.gtin14("12345678905") is None                  # 11 digits: not a GTIN length
    assert lp.gtin14("012345678905") == "00012345678905"     # GTIN-12
    assert lp.gtin14("00012345678905") == "00012345678905"
    assert lp.gtin14("00012345678904") is None               # wrong check digit


def test_barcodes_sort_into_the_item_masters_columns():
    ids = lp.item_identifiers([
        ("E280111222233344440030", False),     # 22 hex: not an EPC, not a GTIN
        ("00012345678905", True),
        ("3074257bf7194e4000001a85", False),   # 24 hex: an EPC as a reader reports it
        ("E280111222233344440001", False),
    ])
    assert ids.gtin == "00012345678905"
    assert ids.epc == "3074257BF7194E4000001A85"
    assert ids.serial_number == "E280111222233344440030"
    assert ids.unrepresented == ["E280111222233344440001"]


def test_a_number_that_fails_its_check_digit_is_a_serial_not_a_gtin():
    ids = lp.item_identifiers([("00012345678904", True)])
    assert (ids.gtin, ids.serial_number) == ("", "00012345678904")


def test_the_primary_barcode_wins_the_serial():
    ids = lp.item_identifiers([("SEAR017", False), ("E280111222233344440027", True)])
    assert ids.serial_number == "E280111222233344440027"
    assert ids.unrepresented == ["SEAR017"]


# -- locations --------------------------------------------------------------------

def test_location_codes_become_loc_codes():
    assert lp.ledger_location_code("A1") == "LOC-A1"
    assert lp.ledger_location_code("lab-a s01/b03") == "LOC-LAB-A-S01-B03"
    assert lp.ledger_location_code("LOC:A1") == "LOC-A1"           # the cloud's printed QR value
    assert lp.ledger_location_code("LOC-BACK-A1") == "LOC-BACK-A1"


def test_epcs_the_cloud_encoded_are_kept_out_of_the_epc_column():
    from app.services.barcode_service import generate_epc_serial, sgtin96_epc_hex
    cloud_sgtin = sgtin96_epc_hex(7)
    assert lp.is_cloud_encoded_epc(cloud_sgtin, 7)
    assert lp.is_cloud_encoded_epc(generate_epc_serial(7), 7)
    assert not lp.is_cloud_encoded_epc("3074257BF7194E4000001A85", 7)    # a standard SGTIN-96
    ids = lp.item_identifiers([(cloud_sgtin, False, True), ("00012345678905", True, False)])
    assert (ids.epc, ids.serial_number, ids.withheld_epcs) == ("", cloud_sgtin, [cloud_sgtin])
    real = lp.item_identifiers([("3074257BF7194E4000001A85", True, False)])
    assert real.epc == "3074257BF7194E4000001A85" and real.withheld_epcs == []


# -- the event mapping, one test per kind -----------------------------------------

def test_every_event_row_has_every_contract_column_in_order():
    row = event_row(facts("STOCK_IN", to_code="LOC-A1"))
    assert list(row) == EVENT_COLS
    assert all(isinstance(v, str) for v in row.values())
    assert row["datetime_utc"] == "2026-10-01T16:00:05Z"
    assert (row["event_id"], row["device_id"], row["seq"]) == ("INV-ABC123-000042", "INV-ABC123", "42")
    assert (row["event_type"], row["value"], row["user"]) == ("gtin", "ITM-ABC123-0007", "maria")


def test_stock_in_places_the_item_on_the_shelf():
    row = event_row(facts("STOCK_IN", to_code="LOC-A1"))
    assert (row["location_context"], row["command_context"]) == ("LOC-A1", "place")
    assert row["notes"] == "cloud STOCK_IN qty=2; via scan"


def test_import_places_the_item_on_the_shelf():
    row = event_row(facts("IMPORT", to_code="LOC-C1", source="import"))
    assert (row["location_context"], row["command_context"]) == ("LOC-C1", "place")
    assert row["notes"].startswith("cloud IMPORT qty=2")


def test_transfer_places_the_item_on_the_destination_and_names_the_source():
    row = event_row(facts("TRANSFER", from_code="LOC-B1", to_code="LOC-C1", quantity=Decimal("3")))
    assert (row["location_context"], row["command_context"]) == ("LOC-C1", "place")
    assert row["notes"] == "cloud TRANSFER qty=3 from LOC-B1; via scan"


def test_stock_out_with_units_left_on_that_shelf_keeps_it_there():
    row = event_row(facts("STOCK_OUT", from_code="LOC-F1", quantity=Decimal(1),
                          remaining={"LOC-F1": Decimal(3)}, reason="Smart scan removal"))
    assert (row["location_context"], row["command_context"]) == ("LOC-F1", "place")
    assert row["notes"] == ("cloud STOCK_OUT qty=1 from LOC-F1; via scan; "
                            "reason: Smart scan removal; 3 remain there")


def test_stock_out_emptying_a_shelf_points_to_the_one_shelf_still_holding_it():
    row = event_row(facts("STOCK_OUT", from_code="LOC-A1", quantity=Decimal(5),
                          remaining={"LOC-B1": Decimal(2)}))
    assert (row["location_context"], row["command_context"]) == ("LOC-B1", "place")
    assert row["notes"].endswith("the remaining 2 are on LOC-B1")


def test_stock_out_of_the_last_units_makes_no_whereabouts_claim():
    row = event_row(facts("STOCK_OUT", from_code="LOC-G3", quantity=Decimal(3), remaining={}))
    assert (row["location_context"], row["command_context"]) == ("", "")
    assert row["notes"].endswith("none left in stock; whereabouts not asserted")


def test_stock_out_leaving_units_on_several_shelves_does_not_pick_one():
    row = event_row(facts("STOCK_OUT", from_code="LOC-A1", remaining={"LOC-C1": Decimal(1), "LOC-B1": Decimal(2)}))
    assert (row["location_context"], row["command_context"]) == ("", "")
    assert row["notes"].endswith("units remain on LOC-B1 (2), LOC-C1 (1); whereabouts not asserted")


def test_a_borrower_is_disclosed_without_naming_them():
    row = event_row(facts("STOCK_OUT", from_code="LOC-A1", remaining={}, has_borrower=True))
    assert "a borrower is recorded in the cloud app" in row["notes"]
    assert row["command_context"] == ""          # not a checkout: the borrower is not the user


def test_adjustment_up_places_and_down_is_like_stock_out():
    up = event_row(facts("ADJUSTMENT", to_code="LOC-C1", reason="found during audit"))
    assert (up["location_context"], up["command_context"]) == ("LOC-C1", "place")
    assert up["notes"] == "cloud ADJUSTMENT qty=2 (adjusted up); via scan; reason: found during audit"
    down = event_row(facts("ADJUSTMENT", from_code="LOC-C1", remaining={}))
    assert (down["location_context"], down["command_context"]) == ("", "")


def test_a_cycle_count_is_a_count_at_the_shelf_and_a_count_of_zero_is_no_claim():
    row = event_row(facts("CYCLE_COUNT", to_code="LOC-C1"))
    assert (row["location_context"], row["command_context"]) == ("LOC-C1", "count")
    zero = event_row(facts("CYCLE_COUNT", to_code="LOC-C1", quantity=Decimal(0), remaining=None))
    assert (zero["location_context"], zero["command_context"]) == ("", "")
    assert zero["notes"].endswith("whereabouts not asserted")


def test_a_deleted_location_is_said_so_not_guessed():
    row = event_row(facts("STOCK_IN", to_code=""))
    assert (row["location_context"], row["command_context"]) == ("", "")
    assert row["notes"].endswith("the location no longer exists in the cloud app")


def test_an_unknown_kind_is_published_with_no_claim():
    row = event_row(facts("WRITE_OFF", from_code="LOC-A1"))
    assert (row["location_context"], row["command_context"]) == ("", "")
    assert row["notes"].startswith("cloud WRITE_OFF qty=2 from LOC-A1")


def test_item_rows_have_every_contract_column_and_the_ledger_item_id():
    row = item_row("INV-ABC123-I-000001", "add",
                   ItemFacts("ITM-ABC123-0007", "Walkie talkie", "Wearables & Communications",
                             [("E280111222233344440031", True)]), T)
    assert list(row) == ITEM_COLS
    assert row["item_id"] == "ITM-ABC123-0007"
    assert row["serial_number"] == "E280111222233344440031"
    assert (row["gtin"], row["epc"], row["user"]) == ("", "", "cloud-app")


def test_the_encoding_is_the_relays_byte_for_byte():
    from app.api.v1.ledger_relay import _canonical
    row = event_row(facts("STOCK_OUT", from_code="LOC-A1", remaining={}, reason="naïve, \"quoted\"\nline"))
    assert lp.canonical(row) == _canonical(row)
    assert json.loads(lp.canonical(row)) == row


# -- against PostgreSQL -------------------------------------------------------------

needs_pg = pytest.mark.skipif(not PG_URL, reason="set DATABASE_URL_SYNC to a Postgres where databases can be created")


@pytest.fixture(scope="module")
def scratch():
    """A database migrated to head with the real chain, seeded with the fixture."""
    from alembic import command
    from alembic.config import Config

    name = f"bridge_pub_{uuid.uuid4().hex[:10]}"
    server = sa.create_engine(make_url(PG_URL).set(database="postgres"), poolclass=NullPool,
                              isolation_level="AUTOCOMMIT")
    with server.connect() as c:
        c.execute(sa.text(f'CREATE DATABASE "{name}"'))
    url = make_url(PG_URL).set(database=name)
    engine = sa.create_engine(url, poolclass=NullPool)
    try:
        with engine.connect() as conn:
            cfg = Config(str(BACKEND / "alembic.ini"))
            cfg.set_main_option("script_location", str(BACKEND / "migrations"))
            cfg.attributes["connection"] = conn
            command.upgrade(cfg, "head")
        from scripts.ledger_fixture import seed
        with engine.begin() as conn:
            ids = seed(conn)
        yield engine, url, ids
    finally:
        engine.dispose()
        with server.connect() as c:
            c.execute(sa.text(f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)'))
        server.dispose()


@pytest_asyncio.fixture
async def asession(scratch):
    from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine
    _, url, _ = scratch
    engine = create_async_engine(url.set(drivername="postgresql+asyncpg"), poolclass=NullPool)
    yield lambda: AsyncSession(bind=engine, expire_on_commit=False)
    await engine.dispose()


async def run(make, fn, *a, **kw):
    async with make() as s:
        async with s.begin():
            return await fn(s, *a, **kw)


def relay_rows(engine) -> list[tuple[str, str, str, str]]:
    with engine.connect() as c:
        return [tuple(r) for r in c.execute(sa.text(
            "SELECT event_id, device_id, kind, row_json FROM ledger_rows ORDER BY id"))]


# The tests below share one database and run in file order: each builds on the last.

@needs_pg
@pytest.mark.asyncio
async def test_nothing_is_delivered_before_the_cloud_device_is_registered(scratch, asession):
    engine, _, _ = scratch
    with engine.connect() as c:
        pending = c.execute(sa.text("SELECT count(*) FROM ledger_outbox WHERE published_at IS NULL")).scalar_one()
    assert pending > 0                                  # the triggers enqueued the seed already
    report = await run(asession, lp.deliver)
    assert report.published == 0
    assert relay_rows(engine) == []


@needs_pg
@pytest.mark.asyncio
async def test_backfill_publishes_the_real_inventory_and_never_the_sandbox(scratch, asession):
    engine, _, ids = scratch
    report = await run(asession, lp.backfill)
    with engine.connect() as c:
        dev = c.execute(sa.text("SELECT device_id FROM ledger_identity")).scalar_one()
        real_items = c.execute(sa.text("SELECT count(*) FROM items WHERE owner_id IS NULL")).scalar_one()
        real_events = c.execute(sa.text(
            "SELECT count(*) FROM inventory_events e JOIN items i ON i.id = e.item_id WHERE i.owner_id IS NULL"
        )).scalar_one()
        sandbox_ids = {r[0] for r in c.execute(sa.text(
            "SELECT ledger_item_id FROM items WHERE owner_id IS NOT NULL"))}
    assert report.device_id == dev
    rows = relay_rows(engine)
    # Every real item: its add, its events, one opening balance, and its per-shelf balance.
    assert report.delivered.published == len(rows) == real_items + real_events + 1 + real_items
    assert sum(1 for r in rows if r[2] == "items") == real_items == 9
    assert sum(1 for r in rows if r[2] == "log") == real_events + 1 + real_items == 25
    assert (report.enqueued_opening_balances, report.delivered.opening_balances) == (1, 1)
    # The seed's own stock writes already owed 8 balances; the backfill owes the 9th (never stocked).
    assert (report.enqueued_stock, report.delivered.stock_rows) == (1, real_items)
    assert {r[1] for r in rows} == {dev}
    published_ids = {json.loads(r[3]).get("item_id") or json.loads(r[3]).get("value") for r in rows}
    assert not (published_ids & sandbox_ids)
    assert report.delivered.unrepresented_identifiers == 1   # the Zebra printer's second label
    # Event rows keep the envelope Postgres minted.
    with engine.connect() as c:
        envelopes = {r[0] for r in c.execute(sa.text(
            "SELECT e.event_id FROM inventory_events e JOIN items i ON i.id = e.item_id WHERE i.owner_id IS NULL"))}
    published_events = {r[0] for r in rows if r[2] == "log" and json.loads(r[3])["event_type"] != "command"}
    assert envelopes < published_events
    (opening,) = [json.loads(r[3]) for r in rows if r[0] in published_events - envelopes]
    assert (opening["location_context"], opening["command_context"], opening["user"]) == ("LOC-D2", "place", "cloud-app")
    assert opening["notes"] == "cloud opening balance qty=3; stock recorded in the cloud with no event history"
    with engine.connect() as c:
        # Its seq came from the events' own sequence, so no event will ever take its id.
        assert c.execute(sa.text("SELECT last_value FROM inventory_event_seq")).scalar_one() >= int(opening["seq"])


@needs_pg
@pytest.mark.asyncio
async def test_backfill_twice_publishes_nothing_and_changes_no_byte(scratch, asession):
    engine, _, _ = scratch
    before = relay_rows(engine)
    report = await run(asession, lp.backfill)
    assert (report.enqueued_items, report.enqueued_events, report.enqueued_retires,
            report.enqueued_opening_balances) == (0, 0, 0, 0)
    # Each balance is owed again, and found unchanged.
    assert (report.enqueued_stock, report.delivered.unchanged) == (9, 9)
    assert report.delivered.published == 0
    assert relay_rows(engine) == before


GOLDEN = BACKEND.parent / "ledger" / "fixtures" / "cloud" / "relay_rows.json"
GOLDEN_DEVICE = "INV-C10UD0"


@needs_pg
@pytest.mark.asyncio
async def test_published_rows_match_the_golden_file_the_ledger_reads(scratch, asession):
    """The rows the relay holds after the backfill, as a phone pulls them.

    ledger/core/__tests__/cloudBridge.test.ts replays this file through the
    pull planner and the status algorithm, so the Python that writes these rows
    and the TypeScript that reads them are held to the same bytes. The install's
    random device id is replaced by a fixed one. WRITE_LEDGER_GOLDEN=1 rewrites
    the file after a deliberate mapping change.
    """
    engine, _, _ = scratch
    with engine.connect() as c:
        dev = c.execute(sa.text("SELECT device_id FROM ledger_identity")).scalar_one()
    minter = lp.item_minter_of(dev)

    def fixed(text_: str) -> str:
        return text_.replace(f"ITM-{minter}-", f"ITM-{lp.item_minter_of(GOLDEN_DEVICE)}-").replace(dev, GOLDEN_DEVICE)

    rows = [
        {"kind": kind, "device_id": fixed(device), "event_id": fixed(eid), "row": json.loads(fixed(row))}
        for eid, device, kind, row in relay_rows(engine)
    ]
    catalog = json.loads(fixed(json.dumps(await run(asession, lp.location_catalog))))
    body = json.dumps({"rows": rows, "catalog": catalog}, indent=1, sort_keys=True, ensure_ascii=False) + "\n"
    if os.getenv("WRITE_LEDGER_GOLDEN") == "1":
        GOLDEN.parent.mkdir(parents=True, exist_ok=True)
        GOLDEN.write_text(body, encoding="utf-8")
    assert GOLDEN.read_text(encoding="utf-8") == body


@needs_pg
@pytest.mark.asyncio
async def test_published_rows_say_where_each_item_is(scratch):
    from scripts.ledger_fixture import EXPECTED_LOCATION
    engine, _, ids = scratch
    rows = [json.loads(r[3]) for r in relay_rows(engine) if r[2] == "log"]
    with engine.connect() as c:
        lid = dict(c.execute(sa.text("SELECT sku, ledger_item_id FROM items WHERE owner_id IS NULL")).all())
    last_place: dict[str, str] = {}
    for r in sorted(rows, key=lambda r: (r["datetime_utc"], int(r["seq"]))):
        if r["command_context"] in ("place", "count"):
            last_place[r["value"]] = r["location_context"]
    for sku, loc in EXPECTED_LOCATION.items():
        assert last_place.get(lid[sku]) == loc, sku


@needs_pg
@pytest.mark.asyncio
async def test_a_new_cloud_write_is_owed_in_its_own_transaction_and_delivered(scratch, asession):
    engine, _, ids = scratch
    # A write that rolls back leaves no debt.
    with engine.connect() as c:
        tx = c.begin()
        c.execute(sa.text("""INSERT INTO inventory_events (event_kind, item_id, to_location_id, quantity,
                             source, requires_override) VALUES ('STOCK_IN', :i, :l, 1, 'manual', false)"""),
                  {"i": ids["IT-STO-HDD-002"], "l": ids["F1"]})
        # A raw insert moves no stock_levels row, so only the event is owed.
        assert c.execute(sa.text("SELECT count(*) FROM ledger_outbox WHERE published_at IS NULL")).scalar_one() == 1
        tx.rollback()
    with engine.connect() as c:
        assert c.execute(sa.text("SELECT count(*) FROM ledger_outbox WHERE published_at IS NULL")).scalar_one() == 0
    # A write that commits is owed, and delivered.
    with engine.begin() as c:
        eid = c.execute(sa.text("""INSERT INTO inventory_events (event_kind, item_id, to_location_id, quantity,
                                   source, requires_override) VALUES ('STOCK_IN', :i, :l, 1, 'manual', false)
                                   RETURNING event_id"""),
                        {"i": ids["IT-STO-HDD-002"], "l": ids["F1"]}).scalar_one()
    report = await run(asession, lp.deliver)
    assert report.published == 1
    row = json.loads(next(r[3] for r in relay_rows(engine) if r[0] == eid))
    assert (row["location_context"], row["command_context"]) == ("LOC-F1", "place")


@needs_pg
@pytest.mark.asyncio
async def test_a_relay_insert_that_fails_loses_nothing(scratch, asession):
    engine, _, ids = scratch
    with engine.begin() as c:
        c.execute(sa.text("""CREATE FUNCTION relay_down() RETURNS trigger LANGUAGE plpgsql AS $$
                             BEGIN RAISE EXCEPTION 'relay unavailable'; END $$"""))
        c.execute(sa.text("CREATE TRIGGER relay_down BEFORE INSERT ON ledger_rows "
                          "FOR EACH ROW EXECUTE FUNCTION relay_down()"))
        eid = c.execute(sa.text("""INSERT INTO inventory_events (event_kind, item_id, from_location_id,
                                   quantity, source, requires_override)
                                   VALUES ('STOCK_OUT', :i, :l, 1, 'manual', false) RETURNING event_id"""),
                        {"i": ids["IT-STO-HDD-002"], "l": ids["F1"]}).scalar_one()
    failed = await run(asession, lp.deliver)
    assert (failed.published, failed.failed) == (0, 1)
    with engine.connect() as c:
        attempts, err = c.execute(sa.text(
            "SELECT attempts, last_error FROM ledger_outbox WHERE published_at IS NULL")).one()
    assert attempts == 1 and "relay unavailable" in err
    with engine.begin() as c:
        c.execute(sa.text("DROP TRIGGER relay_down ON ledger_rows"))
        c.execute(sa.text("DROP FUNCTION relay_down()"))
    ok = await run(asession, lp.deliver)
    assert ok.published == 1
    row = json.loads(next(r[3] for r in relay_rows(engine) if r[0] == eid))
    assert row["notes"].endswith("none left in stock; whereabouts not asserted")


@needs_pg
@pytest.mark.asyncio
async def test_item_edits_revise_and_retire_only_when_the_ledger_would_see_it(scratch, asession):
    engine, _, ids = scratch
    hdd = ids["IT-STO-HDD-002"]
    n0 = len(relay_rows(engine))
    with engine.begin() as c:
        c.execute(sa.text("UPDATE items SET unit_cost = 12 WHERE id = :i"), {"i": hdd})   # not in the ledger
    with engine.connect() as c:
        assert c.execute(sa.text("SELECT count(*) FROM ledger_outbox WHERE published_at IS NULL")).scalar_one() == 0
    with engine.begin() as c:
        c.execute(sa.text("""INSERT INTO item_barcodes (item_id, barcode_type, barcode_value, is_primary,
                             label_printed) VALUES (:i, 'code128', 'E280111222233344440099', true, false)"""),
                  {"i": hdd})
        c.execute(sa.text("UPDATE items SET name = 'Spare hard disk drive (2 TB)' WHERE id = :i"), {"i": hdd})
    report = await run(asession, lp.deliver)
    # The barcode and the rename enqueue two revises; the second says nothing new.
    assert (report.published, report.unchanged) == (1, 1)
    revised = json.loads(relay_rows(engine)[-1][3])
    assert (revised["action"], revised["serial_number"], revised["description"]) == (
        "revise", "E280111222233344440099", "Spare hard disk drive (2 TB)")
    with engine.begin() as c:
        c.execute(sa.text("UPDATE items SET is_active = false WHERE id = :i"), {"i": hdd})
    await run(asession, lp.deliver)
    retired = json.loads(relay_rows(engine)[-1][3])
    assert retired["action"] == "retire" and retired["item_id"].startswith("ITM-")
    assert len(relay_rows(engine)) == n0 + 2
    # Sandbox edits are never owed.
    with engine.begin() as c:
        c.execute(sa.text("UPDATE items SET name = name || ' (copy)' WHERE owner_id IS NOT NULL"))
    with engine.connect() as c:
        assert c.execute(sa.text("SELECT count(*) FROM ledger_outbox WHERE published_at IS NULL")).scalar_one() == 0


@needs_pg
@pytest.mark.asyncio
async def test_the_location_catalog_names_every_real_shelf_and_its_printed_label(scratch, asession):
    cat = await run(asession, lp.location_catalog)
    assert cat["locations"]["LOC-A1"] == "Shelf A1 (Woolf Hall SEAR Lab)"
    assert not any("SBX" in code for code in cat["locations"])
    assert len(cat["locations"]) == 7
    assert cat["aliases"] == {f"LOC:{c}": f"LOC-{c}" for c in ("A1", "A2", "B1", "C1", "D2")}


# -- over HTTP: a phone pulls, a phone scan shows in the cloud --------------------

@pytest_asyncio.fixture
async def client(scratch):
    import httpx
    from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

    from app.api.v1 import ledger_relay
    from app.core.database import get_db
    from app.main import app

    _, url, _ = scratch
    engine = create_async_engine(url.set(drivername="postgresql+asyncpg"), poolclass=NullPool)
    maker = async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)

    async def _db():
        async with maker() as session:
            try:
                yield session
                await session.commit()
            except Exception:
                await session.rollback()
                raise

    for limiter in (ledger_relay.push_limiter, ledger_relay.pull_limiter, ledger_relay.register_limiter):
        limiter._hits.clear()
    app.dependency_overrides[get_db] = _db
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as c:
        yield c
    app.dependency_overrides.pop(get_db, None)
    await engine.dispose()


def _jwt(engine, username: str, admin: bool = False) -> dict[str, str]:
    from app.core.security import create_access_token
    with engine.begin() as c:
        uid = c.execute(sa.text("SELECT id FROM users WHERE username = :u"), {"u": username}).scalar()
        if uid is None:
            uid = c.execute(sa.text("""INSERT INTO users (email, username, full_name, hashed_password,
                    is_active, is_superuser, email_verified) VALUES (:e, :u, :u, 'x', true, :a, true)
                    RETURNING id"""), {"e": f"{username}@example.edu", "u": username, "a": admin}).scalar_one()
    return {"Authorization": f"Bearer {create_access_token(uid, extra={'roles': [], 'username': username})}"}


@needs_pg
@pytest.mark.asyncio
async def test_a_phone_pulls_the_cloud_inventory_and_its_scan_shows_in_the_cloud(scratch, client):
    engine, _, ids = scratch
    user = _jwt(engine, "phone-owner")
    r = await client.post("/api/v1/ledger/devices", json={"device_id": "INVPHONE01", "label": "phone"}, headers=user)
    assert r.status_code == 201, r.text
    phone = {"Authorization": f"Bearer {r.json()['token']}"}

    # A cloud write since the last delivery is published by the phone's pull itself.
    with engine.begin() as c:
        eid = c.execute(sa.text("""INSERT INTO inventory_events (event_kind, item_id, to_location_id, quantity,
                                   source, requires_override) VALUES ('STOCK_IN', :i, :l, 1, 'scan', false)
                                   RETURNING event_id"""),
                        {"i": ids["IT-STO-HDD-001"], "l": ids["A1"]}).scalar_one()
    pulled = (await client.get("/api/v1/ledger/rows?since=0&limit=1000", headers=phone)).json()
    assert eid in {r["event_id"] for r in pulled["rows"]}
    assert {r["kind"] for r in pulled["rows"]} == {"items", "log"}

    cat = (await client.get("/api/v1/ledger/locations", headers=phone)).json()
    assert cat["aliases"]["LOC:A1"] == "LOC-A1"

    # The phone scans the printed shelf QR's code and the item's label.
    with engine.connect() as c:
        lid = c.execute(sa.text("SELECT ledger_item_id FROM items WHERE id = :i"),
                        {"i": ids["WC-WALKIE-001"]}).scalar_one()
    row = {c: "" for c in EVENT_COLS}
    row.update(event_id="INVPHONE01-000001", device_id="INVPHONE01", seq="1", user="maria",
               datetime_utc="2026-12-06T10:00:00Z", event_type="gtin", value="E280111222233344440031",
               location_context="LOC-A1", command_context="place")
    pushed = await client.post("/api/v1/ledger/rows", json={"events": [row]}, headers=phone)
    assert pushed.json()["accepted"] == 1

    feed = (await client.get("/api/v1/ledger/activity", headers=user)).json()
    assert [r["event_id"] for r in feed["rows"]] == ["INVPHONE01-000001"]      # the cloud's own rows are not echoed
    hit = feed["rows"][0]
    assert hit["item"]["ledger_item_id"] == lid
    assert hit["location_label"] == "Shelf A1 (Woolf Hall SEAR Lab)"
    one = (await client.get(f"/api/v1/ledger/activity?item_id={ids['WC-WALKIE-001']}", headers=user)).json()
    assert one["latest_whereabouts"]["location_context"] == "LOC-A1"
    other = (await client.get(f"/api/v1/ledger/activity?item_id={ids['IT-STO-HDD-001']}", headers=user)).json()
    assert other["rows"] == [] and other["latest_whereabouts"] is None
    # Postgres stock is untouched by the ledger scan.
    with engine.connect() as c:
        assert c.execute(sa.text(
            "SELECT count(*) FROM inventory_events WHERE item_id = :i"), {"i": ids["WC-WALKIE-001"]}).scalar_one() == 2


@needs_pg
@pytest.mark.asyncio
async def test_only_an_admin_backfills_or_reads_the_outbox(scratch, client):
    engine, _, _ = scratch
    viewer = _jwt(engine, "just-a-viewer")
    assert (await client.post("/api/v1/ledger/cloud/backfill", headers=viewer)).status_code == 403
    assert (await client.get("/api/v1/ledger/cloud/status", headers=viewer)).status_code == 403
    admin = _jwt(engine, "lab-admin", admin=True)
    status = (await client.get("/api/v1/ledger/cloud/status", headers=admin)).json()
    assert status["registered"] and status["pending"] == 0 and status["stuck"] == 0
    again = (await client.post("/api/v1/ledger/cloud/backfill", headers=admin)).json()
    assert again["delivered"]["published"] == 0



@needs_pg
@pytest.mark.asyncio
async def test_the_lab_maps_a_cloud_shelf_onto_a_printed_label_and_only_new_rows_follow(scratch, client):
    engine, _, ids = scratch
    viewer = _jwt(engine, "just-a-viewer")
    admin = _jwt(engine, "lab-admin", admin=True)
    listing = (await client.get("/api/v1/ledger/cloud/locations", headers=viewer)).json()
    assert listing["unmapped"] == 7                       # nothing is mapped until someone rules
    a1 = next(r for r in listing["locations"] if r["code"] == "A1")
    assert (a1["publishes_as"], a1["ledger_code"], a1["printed_labels"]) == ("LOC-A1", None, ["LOC:A1"])

    url = f"/api/v1/ledger/cloud/locations/{ids['A1']}"
    assert (await client.put(url, json={"ledger_code": "LOC-BACK-A1"}, headers=viewer)).status_code == 403
    assert (await client.put(url, json={"ledger_code": "Back shelf A1"}, headers=admin)).status_code == 422
    done = (await client.put(url, json={"ledger_code": "loc-back-a1"}, headers=admin)).json()
    assert done["publishes_as"] == "LOC-BACK-A1"
    other = f"/api/v1/ledger/cloud/locations/{ids['B1']}"
    assert (await client.put(other, json={"ledger_code": "LOC-BACK-A1"}, headers=admin)).status_code == 409

    before = {r[0]: r[3] for r in relay_rows(engine)}
    with engine.begin() as c:
        eid = c.execute(sa.text("""INSERT INTO inventory_events (event_kind, item_id, to_location_id, quantity,
                                   source, requires_override) VALUES ('STOCK_IN', :i, :l, 1, 'manual', false)
                                   RETURNING event_id"""),
                        {"i": ids["SUP-BROWNBOX-001"], "l": ids["A1"]}).scalar_one()
    phone = (await client.get("/api/v1/ledger/rows?since=0&limit=1000", headers=viewer)).json()
    new = next(r["row"] for r in phone["rows"] if r["event_id"] == eid)
    assert new["location_context"] == "LOC-BACK-A1"
    assert {r[0]: r[3] for r in relay_rows(engine) if r[0] in before} == before   # history unchanged
    cat = (await client.get("/api/v1/ledger/locations", headers=viewer)).json()
    assert cat["aliases"]["LOC:A1"] == "LOC-BACK-A1" and cat["aliases"]["LOC-A1"] == "LOC-BACK-A1"
    assert "LOC-A1" not in cat["locations"]
    cleared = (await client.put(url, json={"ledger_code": None}, headers=admin)).json()
    assert cleared["publishes_as"] == "LOC-A1"


@needs_pg
def test_the_outbox_never_fails_the_users_write(scratch):
    """A duplicate outbox row must not roll back the item or event that caused it.

    ledger_outbox_enqueue is INSERT ... ON CONFLICT DO NOTHING with every
    other column defaulted, so the only constraint it can meet is the
    once-only index, and that is absorbed. Here the debt is planted first,
    under the ids the next item and event will take, so the triggers' own
    inserts collide.
    """
    engine, _, ids = scratch
    with engine.begin() as c:
        item_id = c.execute(sa.text("SELECT max(id) + 1000 FROM items")).scalar_one()
        event_id = c.execute(sa.text("SELECT max(id) + 1000 FROM inventory_events")).scalar_one()
        c.execute(sa.text("INSERT INTO ledger_outbox (source, source_id, op) VALUES ('item', :i, 'add'), "
                          "('event', :e, 'event')"), {"i": item_id, "e": event_id})
    with engine.begin() as c:
        c.execute(sa.text("""INSERT INTO items (id, sku, name, unit, unit_cost, sale_price, reorder_level,
                             reorder_qty, lead_days, is_active, is_serialized)
                             VALUES (:i, 'OUTBOX-DUP-001', 'Duplicate debt probe', 'pcs', 0, 0, 0, 0, 7, true, false)"""),
                  {"i": item_id})
        c.execute(sa.text("""INSERT INTO inventory_events (id, event_kind, item_id, to_location_id, quantity,
                             source, requires_override) VALUES (:e, 'STOCK_IN', :i, :l, 1, 'manual', false)"""),
                  {"e": event_id, "i": item_id, "l": ids["A1"]})
    with engine.connect() as c:
        assert c.execute(sa.text("SELECT count(*) FROM items WHERE id = :i"), {"i": item_id}).scalar_one() == 1
        assert c.execute(sa.text("SELECT count(*) FROM inventory_events WHERE id = :e"), {"e": event_id}).scalar_one() == 1
        owed = c.execute(sa.text("""SELECT count(*) FROM ledger_outbox
                                    WHERE (source, source_id) IN (('item', :i), ('event', :e))"""),
                         {"i": item_id, "e": event_id}).scalar_one()
        assert owed == 2                         # the planted rows, not doubled
        # Every column the enqueue function leaves out has a default or allows NULL.
        bare = c.execute(sa.text("""SELECT column_name FROM information_schema.columns
                                    WHERE table_name = 'ledger_outbox' AND is_nullable = 'NO'
                                      AND column_default IS NULL
                                      AND column_name NOT IN ('source', 'source_id', 'op')""")).all()
        assert bare == []
