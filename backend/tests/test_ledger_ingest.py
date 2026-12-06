"""Two-way sync against PostgreSQL: devices' rows into Postgres, and every cloud write out.

Each test gets its own database, cloned from a template migrated with the real
chain and seeded with scripts/ledger_fixture.py, then backfilled, so the cloud
device is registered and the relay holds what production's holds. Phones and
laptops are real relay devices that push over HTTP; the cloud side is driven
through the services the app uses. Skips with a reason when DATABASE_URL_SYNC
is unset; CI sets it.
"""
from __future__ import annotations

import asyncio
import json
import os
import uuid
from collections.abc import AsyncIterator, Iterator
from dataclasses import dataclass
from datetime import timedelta
from decimal import Decimal
from pathlib import Path
from typing import Any

import pytest
import pytest_asyncio
import sqlalchemy as sa
from sqlalchemy.engine import Engine, make_url
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from app.services import ledger_ingest as li
from app.services import ledger_publisher as lp
from app.services import ledger_view

BACKEND = Path(__file__).resolve().parents[1]
PG_URL = os.getenv("DATABASE_URL_SYNC", "")
pytestmark = [
    pytest.mark.skipif(not PG_URL, reason="set DATABASE_URL_SYNC to a Postgres where databases can be created"),
    pytest.mark.asyncio,
]
EVENT_COLS = list(lp.EVENT_COLUMNS)
ITEM_COLS = list(lp.ITEM_COLUMNS)


def _server() -> Engine:
    return sa.create_engine(make_url(PG_URL).set(database="postgres"), poolclass=NullPool,
                            isolation_level="AUTOCOMMIT")


@pytest.fixture(scope="module")
def template() -> Iterator[str]:
    """A database at head, seeded and backfilled, to clone per test."""
    from alembic import command
    from alembic.config import Config

    name = f"twoway_tpl_{uuid.uuid4().hex[:8]}"
    server = _server()
    with server.connect() as c:
        c.execute(sa.text(f'CREATE DATABASE "{name}"'))
    engine = sa.create_engine(make_url(PG_URL).set(database=name), poolclass=NullPool)
    try:
        with engine.connect() as conn:
            cfg = Config(str(BACKEND / "alembic.ini"))
            cfg.set_main_option("script_location", str(BACKEND / "migrations"))
            cfg.attributes["connection"] = conn
            command.upgrade(cfg, "head")
        from scripts.ledger_fixture import seed
        with engine.begin() as conn:
            seed(conn)

        async def backfill() -> None:
            ae = create_async_engine(make_url(PG_URL).set(database=name, drivername="postgresql+asyncpg"),
                                     poolclass=NullPool)
            async with AsyncSession(ae) as s, s.begin():
                await lp.backfill(s)
            await ae.dispose()
        asyncio.run(backfill())
        engine.dispose()
        yield name
    finally:
        engine.dispose()
        with server.connect() as c:
            c.execute(sa.text(f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)'))
        server.dispose()


@dataclass
class Lab:
    engine: Engine
    make: async_sessionmaker[AsyncSession]
    ids: dict[str, int]
    cloud: str
    lid_deleted: str = ""

    def one(self, sql: str, **p: Any) -> Any:
        with self.engine.connect() as c:
            return c.execute(sa.text(sql), p).scalar()

    def all(self, sql: str, **p: Any) -> list[Any]:
        with self.engine.connect() as c:
            return list(c.execute(sa.text(sql), p).all())

    def exec(self, sql: str, **p: Any) -> None:
        with self.engine.begin() as c:
            c.execute(sa.text(sql), p)

    def stock(self, sku: str) -> dict[str, Decimal]:
        return {code: Decimal(q).normalize() for code, q in self.all(
            """SELECT l.code, s.quantity FROM stock_levels s JOIN locations l ON l.id = s.location_id
                WHERE s.item_id = :i AND s.quantity <> 0""", i=self.ids[sku])}

    def lid(self, sku: str) -> str:
        return str(self.one("SELECT ledger_item_id FROM items WHERE id = :i", i=self.ids[sku]))

    def relay(self, device: str | None = None) -> list[dict[str, str]]:
        rows = self.all("SELECT device_id, row_json FROM ledger_rows ORDER BY id")
        return [json.loads(r) for d, r in rows if device is None or d == device]

    async def run(self, fn: Any, *a: Any, **kw: Any) -> Any:
        async with self.make() as s, s.begin():
            return await fn(s, *a, **kw)


@pytest_asyncio.fixture
async def lab(template: str) -> AsyncIterator[Lab]:
    name = f"twoway_{uuid.uuid4().hex[:10]}"
    server = _server()
    with server.connect() as c:
        c.execute(sa.text(f'CREATE DATABASE "{name}" TEMPLATE "{template}"'))
    url = make_url(PG_URL).set(database=name)
    engine = sa.create_engine(url, poolclass=NullPool)
    aengine = create_async_engine(url.set(drivername="postgresql+asyncpg"), poolclass=NullPool)
    with engine.connect() as c:
        ids = dict(c.execute(sa.text("SELECT sku, id FROM items WHERE owner_id IS NULL")).all())
        ids.update(dict(c.execute(sa.text("SELECT code, id FROM locations WHERE owner_id IS NULL")).all()))
        cloud = c.execute(sa.text("SELECT device_id FROM ledger_identity")).scalar_one()
    try:
        yield Lab(engine, async_sessionmaker(aengine, expire_on_commit=False), ids, cloud)
    finally:
        await aengine.dispose()
        engine.dispose()
        with server.connect() as c:
            c.execute(sa.text(f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)'))
        server.dispose()


@pytest_asyncio.fixture
async def client(lab: Lab) -> AsyncIterator[Any]:
    import httpx

    from app.api.v1 import ledger_relay, ledger_sync
    from app.core.database import get_db
    from app.main import app

    async def _db() -> AsyncIterator[AsyncSession]:
        async with lab.make() as session:
            try:
                yield session
                await session.commit()
            except Exception:
                await session.rollback()
                raise

    for limiter in (ledger_relay.push_limiter, ledger_relay.pull_limiter, ledger_relay.register_limiter,
                    ledger_sync.admin_limiter):
        limiter._hits.clear()
    app.dependency_overrides[get_db] = _db
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as c:
        yield c
    app.dependency_overrides.pop(get_db, None)


def jwt(lab: Lab, username: str, admin: bool = False, roles: list[str] | None = None) -> dict[str, str]:
    from app.core.security import create_access_token
    uid = lab.one("SELECT id FROM users WHERE username = :u", u=username)
    if uid is None:
        with lab.engine.begin() as c:
            uid = c.execute(sa.text("""INSERT INTO users (email, username, full_name, hashed_password,
                    is_active, is_superuser, email_verified) VALUES (:e, :u, :u, 'x', true, :a, true)
                    RETURNING id"""), {"e": f"{username}@example.edu", "u": username, "a": admin}).scalar_one()
    return {"Authorization": f"Bearer {create_access_token(uid, extra={'roles': roles or [], 'username': username})}"}


class Device:
    """A phone or laptop: registers once, then pushes its own rows."""

    def __init__(self, client: Any, lab: Lab, device_id: str):
        self.c, self.lab, self.id, self.seq, self.headers = client, lab, device_id, 0, {}

    async def register(self) -> "Device":
        r = await self.c.post("/api/v1/ledger/devices", json={"device_id": self.id, "label": self.id},
                              headers=jwt(self.lab, f"owner-{self.id.lower()}"))
        assert r.status_code == 201, r.text
        self.headers = {"Authorization": f"Bearer {r.json()['token']}"}
        return self

    def event(self, **kw: str) -> dict[str, str]:
        self.seq += 1
        row = {c: "" for c in EVENT_COLS}
        row.update(event_id=f"{self.id}-{self.seq:06d}", device_id=self.id, seq=str(self.seq), user="maria",
                   datetime_utc="2026-12-06T10:00:00Z", event_type="gtin")
        row.update(kw)
        return row

    def item(self, n: int, **kw: str) -> dict[str, str]:
        row = {c: "" for c in ITEM_COLS}
        row.update(event_id=f"{self.id}-I-{n:06d}", item_id=f"ITM-{self.id}-{n:04d}", action="add",
                   user="maria", datetime_utc="2026-12-06T09:59:00Z")
        row.update(kw)
        return row

    async def push(self, events: list[dict[str, str]], items: list[dict[str, str]] | None = None) -> dict[str, Any]:
        body_in = {"events": events, "items": items or []}
        r = await self.c.post("/api/v1/ledger/rows", json=body_in, headers=self.headers)
        assert r.status_code == 200, r.text
        body: dict[str, Any] = r.json()
        return body


WALKIE = "E280111222233344440031"     # WC-WALKIE-001: 3 on F1
THERM = "E280111222233344440028"      # FE-IR-THERM-001: 7 on B1, 3 on C1
HDD = "E280111222233344440027"        # IT-STO-HDD-001: 2 on A1
ZEBRA = "E280111222233344440030"      # PR-ZEBRA170-001: the one unit, on D2


async def set_mode(client: Any, lab: Lab, mode: str) -> Any:
    return await client.put("/api/v1/ledger/cloud/ingest", json={"mode": mode}, headers=jwt(lab, "lab-admin", True))


def ingest_records(lab: Lab) -> dict[str, tuple[str, str]]:
    return {e: (o, r) for e, o, r in lab.all("SELECT event_id, outcome, reason FROM ledger_ingest")}


# -- the switch -----------------------------------------------------------------------------

async def test_ingest_is_off_until_an_admin_turns_it_on_and_off_means_nothing_changes(lab, client):
    phone = await Device(client, lab, "PHONE1").register()
    before = lab.stock("WC-WALKIE-001")
    await phone.push([phone.event(value=WALKIE, location_context="LOC-A1", command_context="place")])
    assert lab.stock("WC-WALKIE-001") == before
    assert lab.one("SELECT count(*) FROM ledger_ingest") == 0
    state = (await client.get("/api/v1/ledger/cloud/ingest", headers=jwt(lab, "lab-admin", True))).json()
    assert (state["mode"], state["enabled"], state["forced_off"], state["changed_by"]) == ("off", False, False, None)


async def test_only_an_admin_reads_or_sets_the_switch_and_every_change_is_audited(lab, client):
    for who in (jwt(lab, "a-viewer"), jwt(lab, "a-manager", roles=["manager"])):
        assert (await client.get("/api/v1/ledger/cloud/ingest", headers=who)).status_code == 403
        assert (await client.put("/api/v1/ledger/cloud/ingest", json={"mode": "on"}, headers=who)).status_code == 403
        assert (await client.get("/api/v1/ledger/cloud/review", headers=who)).status_code == 403
        assert (await client.get("/api/v1/ledger/cloud/resync-check", headers=who)).status_code == 403
    r = await set_mode(client, lab, "dry_run")
    assert r.status_code == 200 and r.json()["mode"] == "dry_run" and r.json()["changed_by"] == "lab-admin"
    assert (await set_mode(client, lab, "sideways")).status_code == 422
    audit = lab.all("""SELECT actor_username, before_snapshot, after_snapshot FROM audit_logs
                        WHERE action = 'ledger.ingest_mode' ORDER BY id""")
    assert audit == [("lab-admin", '{"mode": "off"}', '{"mode": "dry_run"}')]


async def test_force_off_in_the_environment_wins_over_the_switch(lab, client, monkeypatch):
    from app.core.config import settings
    assert (await set_mode(client, lab, "on")).status_code == 200
    monkeypatch.setattr(settings, "LEDGER_INGEST_ENABLED", "force-off")
    state = (await client.get("/api/v1/ledger/cloud/ingest", headers=jwt(lab, "lab-admin", True))).json()
    assert (state["mode"], state["forced_off"]) == ("off", True)
    r = await set_mode(client, lab, "on")
    assert r.status_code == 409 and "force-off" in r.json()["detail"]
    phone = await Device(client, lab, "PHONE1").register()
    await phone.push([phone.event(value=WALKIE, location_context="LOC-A1", command_context="place")])
    assert lab.one("SELECT count(*) FROM ledger_ingest") == 0


async def test_the_environment_sets_the_default_until_an_admin_chooses(lab, client, monkeypatch):
    from app.core.config import settings
    monkeypatch.setattr(settings, "LEDGER_INGEST_ENABLED", "dry_run")
    state = (await client.get("/api/v1/ledger/cloud/ingest", headers=jwt(lab, "lab-admin", True))).json()
    assert state["mode"] == "dry_run"
    monkeypatch.setattr(settings, "LEDGER_INGEST_ENABLED", "sometimes")
    with pytest.raises(ValueError):
        await lab.run(li.ingest_state)


# -- applying rows -----------------------------------------------------------------------------

async def test_a_phone_placement_moves_cloud_stock_once_and_is_never_echoed(lab, client):
    await set_mode(client, lab, "on")
    phone = await Device(client, lab, "PHONE1").register()
    place = phone.event(value=WALKIE, location_context="LOC-A1", command_context="place")
    relay_before = len(lab.relay(lab.cloud))
    await phone.push([place])

    assert lab.stock("WC-WALKIE-001") == {"F1": Decimal(2), "A1": Decimal(1)}
    ev = lab.all("""SELECT event_kind, device_id, seq, source, quantity FROM inventory_events
                     WHERE event_id = :e""", e=place["event_id"])
    assert ev == [("TRANSFER", "PHONE1", 1, "ledger", Decimal("1.0000"))]
    # No echo: the event is never owed to the relay; only the new balance is published.
    assert lab.one("""SELECT count(*) FROM ledger_outbox o JOIN inventory_events e ON e.id = o.source_id
                       WHERE o.source = 'event' AND e.event_id = :e""", e=place["event_id"]) == 0
    pulled = (await client.get("/api/v1/ledger/rows?since=0&limit=1000", headers=phone.headers)).json()["rows"]
    new_cloud = [r["row"] for r in pulled if r["device_id"] == lab.cloud][relay_before:]
    assert [(r["event_type"], r["command_context"]) for r in new_cloud] == [("command", "stock")]
    assert lp.on_hand_of(new_cloud[0]) == {"LOC-F1": Decimal(2), "LOC-A1": Decimal(1)}

    # Exactly once: the same row pushed again, and ingest run again, change nothing.
    await phone.push([place])
    await lab.run(li.ingest, dry_run=False)
    assert lab.stock("WC-WALKIE-001") == {"F1": Decimal(2), "A1": Decimal(1)}
    assert lab.one("SELECT count(*) FROM inventory_events WHERE event_id = :e", e=place["event_id"]) == 1


async def test_a_placement_already_true_in_the_cloud_writes_nothing(lab, client):
    await set_mode(client, lab, "on")
    phone = await Device(client, lab, "PHONE1").register()
    row = phone.event(value=HDD, location_context="LOC-A1", command_context="place")
    await phone.push([row])
    assert ingest_records(lab)[row["event_id"]][0] == "noop"
    assert lab.one("SELECT count(*) FROM inventory_events WHERE event_id = :e", e=row["event_id"]) == 0


async def test_an_item_registered_offline_becomes_a_cloud_item_and_its_scan_stocks_it(lab, client):
    await set_mode(client, lab, "on")
    phone = await Device(client, lab, "PHONE1").register()
    item = phone.item(1, description="Thermal camera", category="Field & Test Equipment",
                      serial_number="SN-TC-0001", gtin="00012345678912")
    scan = phone.event(value="SN-TC-0001", location_context="LOC-B1", command_context="place")
    await phone.push([scan], [item])
    created = lab.all("""SELECT i.sku, i.name, i.ledger_origin, c.name FROM items i
                          LEFT JOIN categories c ON c.id = i.category_id WHERE i.ledger_item_id = :l""",
                      l=item["item_id"])
    assert created == [(item["item_id"], "Thermal camera", "PHONE1", "Field & Test Equipment")]
    lab.ids[item["item_id"]] = lab.one("SELECT id FROM items WHERE ledger_item_id = :l", l=item["item_id"])
    assert sorted(v for (v,) in lab.all(
        "SELECT barcode_value FROM item_barcodes WHERE item_id = :i", i=lab.ids[item["item_id"]])) == [
        "00012345678912", "SN-TC-0001"]
    assert lab.stock(item["item_id"]) == {"B1": Decimal(1)}
    # The cloud does not publish an add for it: the phone already did, and two adds are a collision.
    cloud_items = [r for r in lab.relay(lab.cloud) if r.get("item_id") == item["item_id"]]
    assert cloud_items == []
    # The same add again is a no-op; an add of that id from another device is a collision, held.
    desk = await Device(client, lab, "DESK1").register()
    clash = {**item, "event_id": "DESK1-I-000001"}
    await desk.push([], [clash])
    assert ingest_records(lab)["DESK1-I-000001"][0] == "held"
    assert lab.one("SELECT kind FROM ledger_review WHERE status = 'open'") == "id_collision"


async def test_an_offline_item_carrying_a_cloud_items_serial_is_held_not_merged(lab, client):
    await set_mode(client, lab, "on")
    phone = await Device(client, lab, "PHONE1").register()
    await phone.push([], [phone.item(1, description="Walkie", serial_number=WALKIE)])
    assert lab.one("SELECT kind FROM ledger_review WHERE status = 'open'") == "possible_duplicate"
    assert lab.one("SELECT count(*) FROM items WHERE ledger_item_id = 'ITM-PHONE1-0001'") == 0


async def test_revise_and_retire_from_a_device_update_the_cloud_item_without_echo(lab, client):
    await set_mode(client, lab, "on")
    phone = await Device(client, lab, "PHONE1").register()
    lid = lab.lid("IT-STO-HDD-002")
    rows_before = len(lab.relay(lab.cloud))
    await phone.push([], [phone.item(1, item_id=lid, action="revise", description="Spare HDD 4 TB",
                                     category="IT & Networking", serial_number="SN-HDD-9")])
    assert lab.one("SELECT name FROM items WHERE id = :i", i=lab.ids["IT-STO-HDD-002"]) == "Spare HDD 4 TB"
    assert lab.one("SELECT count(*) FROM item_barcodes WHERE barcode_value = 'SN-HDD-9'") == 1
    await phone.push([], [phone.item(2, item_id=lid, action="retire", datetime_utc="2026-12-06T10:01:00Z")])
    assert lab.one("SELECT is_active FROM items WHERE id = :i", i=lab.ids["IT-STO-HDD-002"]) is False
    await lab.run(lp.deliver)
    assert [r for r in lab.relay(lab.cloud)[rows_before:] if r.get("item_id") == lid] == []


async def test_checkout_records_the_borrower_and_return_puts_it_back(lab, client):
    await set_mode(client, lab, "on")
    phone = await Device(client, lab, "PHONE1").register()
    out = phone.event(value=HDD, command_context="checkout", user="ali")
    await phone.push([out])
    assert lab.stock("IT-STO-HDD-001") == {"A1": Decimal(1)}
    assert lab.all("SELECT event_kind, borrower FROM inventory_events WHERE event_id = :e",
                   e=out["event_id"]) == [("STOCK_OUT", "ali")]
    back = phone.event(value=HDD, command_context="return", datetime_utc="2026-12-06T11:00:00Z")
    await phone.push([back])
    assert lab.stock("IT-STO-HDD-001") == {"A1": Decimal(2)}


async def test_a_count_is_recorded_without_moving_stock_and_missing_waits_for_a_person(lab, client):
    await set_mode(client, lab, "on")
    phone = await Device(client, lab, "PHONE1").register()
    count = phone.event(value=THERM, location_context="LOC-C1", command_context="count")
    gone = phone.event(value=HDD, location_context="LOC-A1", command_context="missing")
    await phone.push([count, gone])
    assert lab.one("SELECT event_kind FROM inventory_events WHERE event_id = :e", e=count["event_id"]) == "CYCLE_COUNT"
    assert lab.stock("FE-IR-THERM-001") == {"B1": Decimal(7), "C1": Decimal(3)}
    assert ingest_records(lab)[gone["event_id"]][0] == "held"
    assert lab.stock("IT-STO-HDD-001") == {"A1": Decimal(2)}


async def test_units_on_several_shelves_are_never_guessed(lab, client):
    await set_mode(client, lab, "on")
    phone = await Device(client, lab, "PHONE1").register()
    row = phone.event(value=THERM, location_context="LOC-F1", command_context="place")
    await phone.push([row])
    assert lab.one("SELECT kind FROM ledger_review WHERE status = 'open'") == "ambiguous_shelf"
    assert lab.stock("FE-IR-THERM-001") == {"B1": Decimal(7), "C1": Decimal(3)}


async def test_unknown_places_and_items_are_held_and_a_later_ruling_applies_them(lab, client):
    await set_mode(client, lab, "on")
    admin = jwt(lab, "lab-admin", True)
    phone = await Device(client, lab, "PHONE1").register()
    printed = phone.event(value=WALKIE, location_context="LOC-BACK-A1", command_context="place")
    unknown = phone.event(value="NOT-A-LABEL", location_context="LOC-A1", command_context="place")
    await phone.push([printed, unknown])
    kinds = sorted(k for (k,) in lab.all("SELECT kind FROM ledger_review WHERE status = 'open'"))
    assert kinds == ["unknown_item", "unknown_location"]
    assert lab.stock("WC-WALKIE-001") == {"F1": Decimal(3)}
    # The lab rules that cloud shelf A2 is the printed LOC-BACK-A1; the next run applies the row.
    r = await client.put(f"/api/v1/ledger/cloud/locations/{lab.ids['A2']}", json={"ledger_code": "LOC-BACK-A1"},
                         headers=admin)
    assert r.status_code == 200
    report = await lab.run(li.ingest, dry_run=False)
    assert report.retried == 2
    assert lab.stock("WC-WALKIE-001") == {"F1": Decimal(2), "A2": Decimal(1)}
    assert ingest_records(lab)[unknown["event_id"]][0] == "held"


async def test_the_sandbox_is_never_touched(lab, client):
    await set_mode(client, lab, "on")
    phone = await Device(client, lab, "PHONE1").register()
    sandbox_code = lab.one("""SELECT b.barcode_value FROM item_barcodes b JOIN items i ON i.id = b.item_id
                               WHERE i.owner_id IS NOT NULL LIMIT 1""")
    sandbox_lid = lab.one("SELECT ledger_item_id FROM items WHERE owner_id IS NOT NULL LIMIT 1")
    before = lab.one("SELECT count(*) FROM inventory_events e JOIN items i ON i.id = e.item_id "
                     "WHERE i.owner_id IS NOT NULL")
    await phone.push([phone.event(value=sandbox_code, location_context="LOC-A1", command_context="place"),
                      phone.event(value=sandbox_lid, location_context="LOC-A1", command_context="place")],
                     [phone.item(1, item_id=sandbox_lid, action="revise", description="hijacked")])
    after = lab.one("SELECT count(*) FROM inventory_events e JOIN items i ON i.id = e.item_id "
                    "WHERE i.owner_id IS NOT NULL")
    assert after == before
    assert lab.one("SELECT count(*) FROM items WHERE name = 'hijacked'") == 0
    assert {o for o, _ in ingest_records(lab).values()} == {"held"}
    r = await client.post("/api/v1/ledger/devices", json={"device_id": "SBX-PHONE"}, headers=jwt(lab, "visitor"))
    assert r.status_code == 422


# -- corrections -------------------------------------------------------------------------------

async def test_a_void_reverses_the_applied_move(lab, client):
    await set_mode(client, lab, "on")
    phone = await Device(client, lab, "PHONE1").register()
    place = phone.event(value=WALKIE, location_context="LOC-A1", command_context="place")
    await phone.push([place])
    void = phone.event(event_type="correction", value=place["event_id"], command_context="void",
                       user="admin", datetime_utc="2026-12-06T10:05:00Z")
    await phone.push([void])
    assert lab.stock("WC-WALKIE-001") == {"F1": Decimal(3)}
    assert ingest_records(lab)[place["event_id"]][0] == "reversed"
    assert lab.one("SELECT event_kind FROM inventory_events WHERE event_id = :e", e=void["event_id"]) == "TRANSFER"


async def test_a_void_that_arrives_before_its_target_still_wins(lab, client):
    await set_mode(client, lab, "on")
    phone = await Device(client, lab, "PHONE1").register()
    place = phone.event(value=WALKIE, location_context="LOC-A1", command_context="place")
    void = phone.event(event_type="correction", value=place["event_id"], command_context="void",
                       datetime_utc="2026-12-06T10:05:00Z")
    await phone.push([void])                       # out of order: the void first
    assert ingest_records(lab)[void["event_id"]] == ("held", li.WAITING_FOR_TARGET)
    await phone.push([place])
    assert lab.stock("WC-WALKIE-001") == {"F1": Decimal(3)}
    assert ingest_records(lab)[place["event_id"]][0] == "reversed"


async def test_an_amend_moves_the_placement_to_the_corrected_shelf(lab, client):
    await set_mode(client, lab, "on")
    phone = await Device(client, lab, "PHONE1").register()
    place = phone.event(value=WALKIE, location_context="LOC-A1", command_context="place")
    await phone.push([place])
    amend = phone.event(event_type="correction", value=place["event_id"], command_context="amend",
                        location_context="LOC-B1", datetime_utc="2026-12-06T10:05:00Z")
    await phone.push([amend])
    assert lab.stock("WC-WALKIE-001") == {"F1": Decimal(2), "B1": Decimal(1)}


async def test_a_confirmation_places_an_unpaired_scan(lab, client):
    await set_mode(client, lab, "on")
    phone = await Device(client, lab, "PHONE1").register()
    seen = phone.event(value=WALKIE)
    await phone.push([seen])
    assert ingest_records(lab)[seen["event_id"]][0] == "skipped"
    ok = phone.event(event_type="confirmation", value=seen["event_id"], location_context="LOC-C1",
                     datetime_utc="2026-12-06T10:00:30Z")
    await phone.push([ok])
    assert lab.stock("WC-WALKIE-001") == {"F1": Decimal(2), "C1": Decimal(1)}


# -- conflicts ------------------------------------------------------------------------------------

async def test_opposing_moves_from_two_devices_are_held_and_resolution_converges(lab, client):
    await set_mode(client, lab, "on")
    admin = jwt(lab, "lab-admin", True)
    phone = await Device(client, lab, "PHONE1").register()
    desk = await Device(client, lab, "DESK1").register()
    p = phone.event(value=HDD, location_context="LOC-B1", command_context="place", datetime_utc="2026-12-06T10:00:00Z")
    d = desk.event(value=HDD, location_context="LOC-C1", command_context="place", datetime_utc="2026-12-06T10:00:04Z")
    await phone.push([p])
    await desk.push([d])
    # The phone's move is applied; the desk's is held.
    assert lab.stock("IT-STO-HDD-001") == {"A1": Decimal(1), "B1": Decimal(1)}
    reviews = (await client.get("/api/v1/ledger/cloud/review", headers=admin)).json()["reviews"]
    assert len(reviews) == 1 and reviews[0]["kind"] == "conflict"
    assert {e["event_id"] for e in reviews[0]["events"]} == {p["event_id"], d["event_id"]}

    bad = await client.post(f"/api/v1/ledger/cloud/review/{reviews[0]['id']}/resolve",
                            json={"keep_event_id": "NOPE-000001"}, headers=admin)
    assert bad.status_code == 409
    r = await client.post(f"/api/v1/ledger/cloud/review/{reviews[0]['id']}/resolve",
                          json={"keep_event_id": d["event_id"]}, headers=admin)
    assert r.status_code == 200, r.text
    assert lab.stock("IT-STO-HDD-001") == {"A1": Decimal(1), "C1": Decimal(1)}
    # Every device learns the ruling: a void of the phone's row, from the cloud device.
    pulled = (await client.get("/api/v1/ledger/rows?since=0&limit=1000", headers=phone.headers)).json()["rows"]
    voids = [x["row"] for x in pulled if x["row"].get("event_type") == "correction"]
    assert [(v["device_id"], v["value"], v["command_context"]) for v in voids] == [
        (lab.cloud, p["event_id"], "void")]
    rows = [x["row"] for x in pulled]
    hdd_rows = [x for x in rows if x.get("value") in (HDD, lab.lid("IT-STO-HDD-001"))]
    w = ledger_view.latest_whereabouts(hdd_rows, ledger_view.voided_ids(rows), lab.cloud)
    assert w is not None and (w.status, w.location) == ("on-shelf", "LOC-C1")
    assert (await client.post(f"/api/v1/ledger/cloud/review/{reviews[0]['id']}/resolve",
                              json={"keep_event_id": d["event_id"]}, headers=admin)).status_code == 409


async def test_keeping_one_side_undoes_a_chain_of_moves_newest_first(lab, client):
    await set_mode(client, lab, "on")
    admin = jwt(lab, "lab-admin", True)
    phone = await Device(client, lab, "PHONE1").register()
    desk = await Device(client, lab, "DESK1").register()
    first = phone.event(value=ZEBRA, location_context="LOC-A1", command_context="place",
                        datetime_utc="2026-12-06T10:00:00Z")
    second = phone.event(value=ZEBRA, location_context="LOC-B1", command_context="place",
                         datetime_utc="2026-12-06T10:00:03Z")
    await phone.push([first, second])
    other = desk.event(value=ZEBRA, location_context="LOC-C1", command_context="place",
                       datetime_utc="2026-12-06T10:00:05Z")
    await desk.push([other])
    rid = lab.one("SELECT id FROM ledger_review WHERE status = 'open'")
    assert set(json.loads(lab.one("SELECT event_ids FROM ledger_review WHERE id = :r", r=rid))) == {
        first["event_id"], second["event_id"], other["event_id"]}
    r = await client.post(f"/api/v1/ledger/cloud/review/{rid}/resolve", json={"keep_event_id": other["event_id"]},
                          headers=admin)
    assert r.status_code == 200, r.text
    assert len(r.json()["voids"]) == 2
    assert lab.stock("PR-ZEBRA170-001") == {"C1": Decimal(1)}
    rec = ingest_records(lab)
    assert (rec[first["event_id"]][0], rec[second["event_id"]][0], rec[other["event_id"]][0]) == (
        "reversed", "reversed", "applied")


async def test_a_cloud_write_racing_a_device_is_held_for_review(lab, client):
    from app.models.user import User
    from app.schemas.transaction import TransferRequest
    from app.services.inventory_service import InventoryService
    await set_mode(client, lab, "on")
    phone = await Device(client, lab, "PHONE1").register()
    # The cloud moves the walkie talkies at T; the phone, 3 s later by its clock, places one elsewhere.
    async with lab.make() as s, s.begin():
        actor = (await s.execute(sa.select(User).where(User.username == "lab-manager"))).scalar_one()
        ev = await InventoryService(s).transfer(TransferRequest(
            item_id=lab.ids["WC-WALKIE-001"], from_location_id=lab.ids["F1"], to_location_id=lab.ids["G3"],
            quantity=Decimal(3)), actor.id)
        at = ev.occurred_at
    await lab.run(lp.deliver)
    later = lp.utc(at + timedelta(seconds=3))
    await phone.push([phone.event(value=WALKIE, location_context="LOC-A1", command_context="place",
                                  datetime_utc=later)])
    assert lab.one("SELECT kind FROM ledger_review WHERE status = 'open'") == "conflict"
    assert lab.stock("WC-WALKIE-001") == {"G3": Decimal(3)}


async def test_a_later_unambiguous_scan_settles_a_conflict_as_the_status_algorithm_does(lab, client):
    await set_mode(client, lab, "on")
    phone = await Device(client, lab, "PHONE1").register()
    desk = await Device(client, lab, "DESK1").register()
    await phone.push([phone.event(value=ZEBRA, location_context="LOC-B1", command_context="place")])
    await desk.push([desk.event(value=ZEBRA, location_context="LOC-C1", command_context="place",
                                datetime_utc="2026-12-06T10:00:05Z")])
    assert lab.one("SELECT count(*) FROM ledger_review WHERE status = 'open'") == 1
    await phone.push([phone.event(value=ZEBRA, location_context="LOC-A2", command_context="place",
                                  datetime_utc="2026-12-06T10:10:00Z")])
    assert lab.one("SELECT count(*) FROM ledger_review WHERE status = 'open'") == 0
    assert lab.stock("PR-ZEBRA170-001") == {"A2": Decimal(1)}


async def test_dismissing_with_void_tells_every_device(lab, client):
    await set_mode(client, lab, "on")
    admin = jwt(lab, "lab-admin", True)
    phone = await Device(client, lab, "PHONE1").register()
    row = phone.event(value=THERM, location_context="LOC-F1", command_context="place")
    await phone.push([row])
    rid = lab.one("SELECT id FROM ledger_review WHERE status = 'open'")
    r = await client.post(f"/api/v1/ledger/cloud/review/{rid}/dismiss", json={"void": True}, headers=admin)
    assert r.status_code == 200 and len(r.json()["voids"]) == 1
    assert ingest_records(lab)[row["event_id"]][0] == "skipped"
    assert any(x.get("event_type") == "correction" and x["value"] == row["event_id"] for x in lab.relay(lab.cloud))


async def test_retry_applies_a_held_row_once_the_stock_allows(lab, client):
    await set_mode(client, lab, "on")
    admin = jwt(lab, "lab-admin", True)
    phone = await Device(client, lab, "PHONE1").register()
    row = phone.event(value=lab.lid("IT-STO-HDD-002"), command_context="checkout")
    await phone.push([row])
    rid = lab.one("SELECT id FROM ledger_review WHERE status = 'open'")
    assert lab.one("SELECT kind FROM ledger_review WHERE id = :r", r=rid) == "insufficient_stock"
    lab.exec("""INSERT INTO stock_levels (item_id, location_id, quantity) VALUES (:i, :l, 1)""",
             i=lab.ids["IT-STO-HDD-002"], l=lab.ids["F1"])
    r = await client.post(f"/api/v1/ledger/cloud/review/{rid}/retry", headers=admin)
    assert r.status_code == 200, r.text
    assert lab.stock("IT-STO-HDD-002") == {}
    assert ingest_records(lab)[row["event_id"]][0] == "applied"


# -- dry run, concurrency -----------------------------------------------------------------------

async def test_a_dry_run_reports_what_would_change_and_changes_nothing(lab, client):
    await set_mode(client, lab, "dry_run")
    admin = jwt(lab, "lab-admin", True)
    phone = await Device(client, lab, "PHONE1").register()
    await phone.push([phone.event(value=WALKIE, location_context="LOC-A1", command_context="place")],
                     [phone.item(1, description="Thermal camera", serial_number="SN-TC-0001")])
    assert lab.stock("WC-WALKIE-001") == {"F1": Decimal(3)}
    assert lab.one("SELECT count(*) FROM ledger_ingest") == 0
    assert lab.one("SELECT count(*) FROM items WHERE ledger_origin IS NOT NULL") == 0
    state = (await client.get("/api/v1/ledger/cloud/ingest", headers=admin)).json()
    dry = state["last_dry_run"]
    assert (dry["applied"], dry["items_created"], dry["dry_run"]) == (2, 1, True)
    assert any("TRANSFER 1 x WC-WALKIE-001 LOC-F1 -> LOC-A1" in line for line in dry["changes"])
    assert (await client.post("/api/v1/ledger/cloud/ingest/run", json={"dry_run": False},
                              headers=admin)).status_code == 409
    again = (await client.post("/api/v1/ledger/cloud/ingest/run", json={"dry_run": True}, headers=admin)).json()
    assert again["applied"] == 2


async def test_two_instances_ingesting_at_once_apply_each_row_once(lab, client):
    phone = await Device(client, lab, "PHONE1").register()
    rows = [phone.event(value=ZEBRA, location_context=loc, command_context="place",
                        datetime_utc=f"2026-12-06T10:{i:02d}:00Z")
            for i, loc in enumerate(["LOC-A1", "LOC-B1", "LOC-C1", "LOC-A2"])]
    await phone.push(rows)                              # ingest is off: nothing applied yet
    await set_mode(client, lab, "on")
    reports = await asyncio.gather(*(lab.run(li.ingest, dry_run=False) for _ in range(4)))
    assert sum(r.applied for r in reports) == 4
    assert lab.one("SELECT count(*) FROM inventory_events WHERE device_id = 'PHONE1'") == 4
    assert lab.stock("PR-ZEBRA170-001") == {"A2": Decimal(1)}


async def test_a_row_that_fails_is_held_with_its_cause_and_the_rest_still_apply(lab, client):
    await set_mode(client, lab, "on")
    phone = await Device(client, lab, "PHONE1").register()
    long_id = "P" * 40
    bad = await Device(client, lab, long_id).register()
    await bad.push([bad.event(value=WALKIE, location_context="LOC-A1", command_context="place")])
    good = phone.event(value=HDD, location_context="LOC-B1", command_context="place")
    await phone.push([good])
    rec = ingest_records(lab)
    assert rec[f"{long_id}-000001"][0] == "held"
    assert rec[good["event_id"]][0] == "applied"


# -- cloud -> ledger: every write path ---------------------------------------------------------

async def _owed(lab: Lab) -> list[tuple[str, str, int]]:
    return [(o, s, sid) for o, s, sid in lab.all(
        "SELECT op, source, source_id FROM ledger_outbox WHERE published_at IS NULL ORDER BY id")]


async def test_every_cloud_write_path_reaches_the_ledger(lab, client):
    from app.models.user import User
    from app.schemas.transaction import AdjustmentRequest, StockInRequest, StockOutRequest, TransferRequest
    from app.services.inventory_service import InventoryService
    walkie, f1, a1 = lab.ids["WC-WALKIE-001"], lab.ids["F1"], lab.ids["A1"]
    async with lab.make() as s, s.begin():
        uid = (await s.execute(sa.select(User.id).where(User.username == "lab-manager"))).scalar_one()
        svc = InventoryService(s)
        await svc.stock_in(StockInRequest(item_id=walkie, location_id=a1, quantity=Decimal(2)), uid)
        await svc.stock_out(StockOutRequest(item_id=walkie, location_id=a1, quantity=Decimal(1)), uid, ["admin"])
        await svc.transfer(TransferRequest(item_id=walkie, from_location_id=f1, to_location_id=a1,
                                           quantity=Decimal(1)), uid)
        await svc.adjustment(AdjustmentRequest(item_id=walkie, location_id=f1, new_quantity=Decimal(5),
                                               reason="count"), uid)
    owed = await _owed(lab)
    assert sum(1 for o, *_ in owed if o == "event") == 4
    assert [o for o, *_ in owed if o == "stock"] == ["stock"]            # one balance owed, however many moves
    # A direct edit with no event, an import-style insert, a category rename, a barcode removed, a delete.
    lab.exec("UPDATE stock_levels SET quantity = 9 WHERE item_id = :i AND location_id = :l", i=walkie, l=f1)
    lab.exec("UPDATE categories SET name = 'Radios' WHERE name = 'Wearables & Communications'")
    lab.exec("DELETE FROM item_barcodes WHERE barcode_value = 'SEAR017'")
    lab.lid_deleted = lab.lid("IT-STO-HDD-002")
    lab.exec("DELETE FROM items WHERE id = :i", i=lab.ids["IT-STO-HDD-002"])
    report = await lab.run(lp.deliver)
    assert report.failed == 0
    rows = lab.relay(lab.cloud)
    walkie_lid = lab.lid("WC-WALKIE-001")
    stock = [r for r in rows if r.get("command_context") == "stock" and r["value"] == walkie_lid]
    assert lp.on_hand_of(stock[-1]) == {"LOC-F1": Decimal(9), "LOC-A1": Decimal(2)}
    revised = [r for r in rows if r.get("item_id") == walkie_lid and r["action"] == "revise"]
    assert revised[-1]["category"] == "Radios"
    hdd2 = lab.lid_deleted
    assert [r["action"] for r in rows if r.get("item_id") == hdd2][-1] == "retire"
    check = await lab.run(ledger_view.resync_check)
    assert check["differences"] == [] and check["in_sync"], check["differences"]


# -- re-sync check, whereabouts ----------------------------------------------------------------------

async def test_the_resync_check_finds_nothing_after_the_backfill_and_finds_a_silent_edit(lab, client):
    admin = jwt(lab, "lab-admin", True)
    check = (await client.get("/api/v1/ledger/cloud/resync-check", headers=admin)).json()
    assert check["in_sync"] and check["differences_total"] == 0 and check["real_items"] == 9
    # An edit that bypasses the triggers (session_replication_role) is exactly what the check is for.
    with lab.engine.begin() as c:
        c.execute(sa.text("SET LOCAL session_replication_role = replica"))
        c.execute(sa.text("UPDATE stock_levels SET quantity = 4 WHERE item_id = :i"), {"i": lab.ids["IT-STO-HDD-001"]})
        c.execute(sa.text("UPDATE items SET name = 'Renamed quietly' WHERE id = :i"), {"i": lab.ids["WC-WALKIE-001"]})
    check = (await client.get("/api/v1/ledger/cloud/resync-check", headers=admin)).json()
    got = {(d["sku"], d["field"]) for d in check["differences"]}
    assert got == {("IT-STO-HDD-001", "on_hand"), ("WC-WALKIE-001", "description")}
    hdd = next(d for d in check["differences"] if d["field"] == "on_hand")
    assert (hdd["cloud"], hdd["ledger"]) == ("LOC-A1:4", "LOC-A1:2")


async def test_whereabouts_show_the_latest_ledger_claim_and_the_ledger_balance(lab, client):
    viewer = jwt(lab, "a-viewer")
    phone = await Device(client, lab, "PHONE1").register()
    await phone.push([phone.event(value=WALKIE, location_context="LOC-A1", command_context="place",
                                  datetime_utc="2026-12-07T09:00:00Z")])
    ids = f"{lab.ids['WC-WALKIE-001']},{lab.ids['IT-STO-HDD-002']}"
    body = (await client.get(f"/api/v1/ledger/whereabouts?item_ids={ids}", headers=viewer)).json()["items"]
    w = body[str(lab.ids["WC-WALKIE-001"])]
    assert (w["whereabouts"]["status"], w["whereabouts"]["location"], w["whereabouts"]["device_id"]) == (
        "on-shelf", "LOC-A1", "PHONE1")
    assert w["ledger_on_hand"] == {"LOC-F1": "3"} and w["conflict"] is False
    assert body[str(lab.ids["IT-STO-HDD-002"])]["whereabouts"] is None
    assert (await client.get("/api/v1/ledger/whereabouts?item_ids=1;drop", headers=viewer)).status_code == 422
