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
    from app.core import rate_limit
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
    rate_limit._global_limiter._hits.clear()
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


async def set_mode(client: Any, lab: Lab, mode: str, include_history: bool = False) -> Any:
    return await client.put("/api/v1/ledger/cloud/ingest", json={"mode": mode, "include_history": include_history},
                            headers=jwt(lab, "lab-admin", True))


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


async def test_a_device_revises_and_retires_its_own_item_without_echo(lab, client):
    await set_mode(client, lab, "on")
    phone = await Device(client, lab, "PHONE1").register()
    add = phone.item(1, description="Thermal camera", category="Field & Test Equipment", serial_number="SN-TC-1")
    lid = add["item_id"]
    await phone.push([], [add])
    rows_before = len(lab.relay(lab.cloud))
    # A blank category never clears the one the cloud holds.
    await phone.push([], [phone.item(2, item_id=lid, action="revise", description="Thermal camera v2",
                                     category="", serial_number="SN-TC-9", datetime_utc="2026-12-06T10:00:30Z")])
    assert lab.all("""SELECT i.name, c.name FROM items i JOIN categories c ON c.id = i.category_id
                       WHERE i.ledger_item_id = :l""", l=lid) == [("Thermal camera v2", "Field & Test Equipment")]
    assert lab.one("SELECT count(*) FROM item_barcodes WHERE barcode_value = 'SN-TC-9'") == 1
    await phone.push([], [phone.item(3, item_id=lid, action="retire", datetime_utc="2026-12-06T10:01:00Z")])
    assert lab.one("SELECT is_active FROM items WHERE ledger_item_id = :l", l=lid) is False
    # A revise never re-activates: that is a cloud admin's call.
    again = phone.item(4, item_id=lid, action="revise", description="back", datetime_utc="2026-12-06T10:02:00Z")
    await phone.push([], [again])
    assert ingest_records(lab)[again["event_id"]][0] == "held"
    assert lab.one("SELECT is_active FROM items WHERE ledger_item_id = :l", l=lid) is False
    await lab.run(lp.deliver)
    assert [r for r in lab.relay(lab.cloud)[rows_before:] if r.get("item_id") == lid] == []


async def test_a_device_cannot_revise_or_retire_a_cloud_item(lab, client):
    await set_mode(client, lab, "on")
    phone = await Device(client, lab, "PHONE1").register()
    lid = lab.lid("IT-STO-HDD-002")
    revise = phone.item(1, item_id=lid, action="revise", description="Renamed by a phone", category="")
    retire = phone.item(2, item_id=lid, action="retire", datetime_utc="2026-12-06T10:01:00Z")
    await phone.push([], [revise, retire])
    assert lab.all("SELECT name, is_active, category_id IS NOT NULL FROM items WHERE id = :i",
                   i=lab.ids["IT-STO-HDD-002"]) == [("Spare hard disk drive", True, True)]
    assert sorted(k for (k,) in lab.all("SELECT kind FROM ledger_review WHERE status = 'open'")) == [
        "foreign_item", "foreign_item"]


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
    assert ingest_records(lab)[row["event_id"]][0] == "voided"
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
    await set_mode(client, lab, "on", include_history=True)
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


# -- review findings: each test failed before its fix -----------------------------------------

def now_utc(offset_s: int = 0) -> str:
    from datetime import datetime, timezone
    return lp.utc(datetime.now(timezone.utc) + timedelta(seconds=offset_s))


def cursor(lab: Lab) -> int:
    raw = lab.one("SELECT value FROM ledger_settings WHERE key = 'ingest_cursor'")
    return int(json.loads(raw)["relay_id"]) if raw else -1


def replay_matches_stock(lab: Lab, skus: list[str]) -> None:
    """stock_levels equals a replay of the item's inventory events: nothing drifted."""
    for sku in skus:
        replay = dict(lab.all("""
            SELECT loc, sum(d) FROM (
              SELECT to_location_id AS loc, quantity AS d FROM inventory_events
               WHERE item_id = :i AND to_location_id IS NOT NULL AND event_kind <> 'CYCLE_COUNT'
              UNION ALL
              SELECT from_location_id, -quantity FROM inventory_events
               WHERE item_id = :i AND from_location_id IS NOT NULL AND event_kind <> 'CYCLE_COUNT'
            ) m GROUP BY loc""", i=lab.ids[sku]))
        held = dict(lab.all("SELECT location_id, quantity FROM stock_levels WHERE item_id = :i", i=lab.ids[sku]))
        for loc in set(replay) | set(held):
            assert Decimal(replay.get(loc, 0)) == Decimal(held.get(loc, 0)), (sku, loc, replay, held)
        assert all(Decimal(q) >= 0 for q in held.values()), (sku, held)


async def test_f1_a_row_dated_year_9999_is_held_and_never_blocks_the_cursor(lab, client):
    await set_mode(client, lab, "on")
    phone = await Device(client, lab, "PHONE1").register()
    future = phone.event(value=WALKIE, location_context="LOC-A1", command_context="place",
                         datetime_utc="9999-12-31T23:59:59Z")
    ancient = phone.event(value=WALKIE, location_context="LOC-A1", command_context="place",
                          datetime_utc="0001-01-01T00:00:00Z")
    good = phone.event(value=HDD, location_context="LOC-B1", command_context="place")
    await phone.push([future, ancient, good])
    rec = ingest_records(lab)
    assert (rec[future["event_id"]][0], rec[ancient["event_id"]][0], rec[good["event_id"]][0]) == (
        "held", "held", "applied")
    assert cursor(lab) == lab.one("SELECT max(id) FROM ledger_rows WHERE device_id <> :c", c=lab.cloud)
    # The relay keeps working for everyone.
    pulled = await client.get("/api/v1/ledger/rows?since=0", headers=phone.headers)
    assert pulled.status_code == 200


async def test_f1_an_unexpected_error_in_one_row_is_held_and_the_rest_apply(lab, client, monkeypatch):
    await set_mode(client, lab, "on")
    phone = await Device(client, lab, "PHONE1").register()
    real = li.plan_move

    def boom(verb, quantity, stock, location, open_checkout, user):
        if user == "gremlin":
            raise OverflowError("date value out of range")
        return real(verb, quantity, stock, location, open_checkout, user)

    monkeypatch.setattr(li, "plan_move", boom)
    bad = phone.event(value=WALKIE, location_context="LOC-A1", command_context="place", user="gremlin")
    good = phone.event(value=HDD, location_context="LOC-B1", command_context="place")
    await phone.push([bad, good])
    rec = ingest_records(lab)
    assert rec[bad["event_id"]][0] == "held" and "OverflowError" in rec[bad["event_id"]][1]
    assert rec[good["event_id"]][0] == "applied"
    assert cursor(lab) == lab.one("SELECT max(id) FROM ledger_rows WHERE device_id <> :c", c=lab.cloud)


async def _cloud_stock_in(lab: Lab, sku: str, shelf: str, qty: int) -> str:
    from app.models.user import User
    from app.schemas.transaction import StockInRequest
    from app.services.inventory_service import InventoryService
    async with lab.make() as s, s.begin():
        uid = (await s.execute(sa.select(User.id).where(User.username == "lab-manager"))).scalar_one()
        ev = await InventoryService(s).stock_in(StockInRequest(
            item_id=lab.ids[sku], location_id=lab.ids[shelf], quantity=Decimal(qty)), uid)
        eid = ev.event_id
    await lab.run(lp.deliver)
    return eid


async def test_f2_voiding_a_cloud_event_twice_undoes_it_once(lab, client):
    await set_mode(client, lab, "on")
    eid = await _cloud_stock_in(lab, "WC-WALKIE-001", "F1", 2)
    assert lab.stock("WC-WALKIE-001") == {"F1": Decimal(5)}
    phone = await Device(client, lab, "PHONE1").register()
    desk = await Device(client, lab, "DESK1").register()
    await phone.push([phone.event(event_type="correction", value=eid, command_context="void")])
    await desk.push([desk.event(event_type="correction", value=eid, command_context="void")])
    assert lab.stock("WC-WALKIE-001") == {"F1": Decimal(3)}
    replay_matches_stock(lab, ["WC-WALKIE-001"])


async def test_f2_a_device_void_then_a_resolution_undo_a_cloud_event_once(lab, client):
    await set_mode(client, lab, "on")
    admin = jwt(lab, "lab-admin", True)
    from app.models.user import User
    from app.schemas.transaction import TransferRequest
    from app.services.inventory_service import InventoryService
    async with lab.make() as s, s.begin():
        uid = (await s.execute(sa.select(User.id).where(User.username == "lab-manager"))).scalar_one()
        ev = await InventoryService(s).transfer(TransferRequest(
            item_id=lab.ids["PR-ZEBRA170-001"], from_location_id=lab.ids["D2"], to_location_id=lab.ids["A1"],
            quantity=Decimal(1)), uid)
        cloud_eid, at = ev.event_id, ev.occurred_at
    await lab.run(lp.deliver)
    phone = await Device(client, lab, "PHONE1").register()
    place = phone.event(value=ZEBRA, location_context="LOC-B1", command_context="place",
                        datetime_utc=lp.utc(at + timedelta(seconds=2)))
    await phone.push([place])
    rid = lab.one("SELECT id FROM ledger_review WHERE status = 'open' AND kind = 'conflict'")
    assert rid is not None
    # A device admin voids the cloud's move first; then the cloud admin keeps the phone's side.
    await phone.push([phone.event(event_type="correction", value=cloud_eid, command_context="void",
                                  datetime_utc=lp.utc(at + timedelta(seconds=30)))])
    assert lab.stock("PR-ZEBRA170-001") == {"D2": Decimal(1)}
    r = await client.post(f"/api/v1/ledger/cloud/review/{rid}/resolve",
                          json={"keep_event_id": place["event_id"]}, headers=admin)
    assert r.status_code == 200, r.text
    assert lab.stock("PR-ZEBRA170-001") == {"B1": Decimal(1)}       # undone once, not twice
    replay_matches_stock(lab, ["PR-ZEBRA170-001"])


async def test_f3_amend_after_amend_moves_from_where_the_last_one_left_the_units(lab, client):
    await set_mode(client, lab, "on")
    phone = await Device(client, lab, "PHONE1").register()
    place = phone.event(value=WALKIE, location_context="LOC-A1", command_context="place")
    await phone.push([place])
    for i, shelf in enumerate(("LOC-B1", "LOC-D2")):
        await phone.push([phone.event(event_type="correction", value=place["event_id"], command_context="amend",
                                      location_context=shelf, datetime_utc=f"2026-12-06T10:0{i + 1}:00Z")])
    assert lab.stock("WC-WALKIE-001") == {"F1": Decimal(2), "D2": Decimal(1)}
    replay_matches_stock(lab, ["WC-WALKIE-001"])


async def test_f3_a_void_after_amends_undoes_the_whole_chain(lab, client):
    await set_mode(client, lab, "on")
    phone = await Device(client, lab, "PHONE1").register()
    place = phone.event(value=WALKIE, location_context="LOC-A1", command_context="place")
    await phone.push([place])
    await phone.push([phone.event(event_type="correction", value=place["event_id"], command_context="amend",
                                  location_context="LOC-B1", datetime_utc="2026-12-06T10:01:00Z")])
    await phone.push([phone.event(event_type="correction", value=place["event_id"], command_context="void",
                                  datetime_utc="2026-12-06T10:02:00Z")])
    assert lab.stock("WC-WALKIE-001") == {"F1": Decimal(3)}
    replay_matches_stock(lab, ["WC-WALKIE-001"])


async def test_f3_a_void_undoes_a_scan_applied_by_its_confirmation(lab, client):
    await set_mode(client, lab, "on")
    phone = await Device(client, lab, "PHONE1").register()
    seen = phone.event(value=WALKIE)
    await phone.push([seen])
    await phone.push([phone.event(event_type="confirmation", value=seen["event_id"], location_context="LOC-C1",
                                  datetime_utc="2026-12-06T10:00:30Z")])
    assert lab.stock("WC-WALKIE-001") == {"F1": Decimal(2), "C1": Decimal(1)}
    await phone.push([phone.event(event_type="correction", value=seen["event_id"], command_context="void",
                                  datetime_utc="2026-12-06T10:05:00Z")])
    assert lab.stock("WC-WALKIE-001") == {"F1": Decimal(3)}
    replay_matches_stock(lab, ["WC-WALKIE-001"])


async def test_f4_a_return_with_nothing_checked_out_invents_no_stock(lab, client):
    await set_mode(client, lab, "on")
    phone = await Device(client, lab, "PHONE1").register()
    stray = phone.event(value=HDD, command_context="return")
    await phone.push([stray])
    assert ingest_records(lab)[stray["event_id"]][0] == "held"
    # A checkout the cloud could not apply (none in stock) gives a later return nothing to bring back.
    out = phone.event(value=lab.lid("IT-STO-HDD-002"), command_context="checkout", datetime_utc="2026-12-06T10:01:00Z")
    back = phone.event(value=lab.lid("IT-STO-HDD-002"), command_context="return", datetime_utc="2026-12-06T10:02:00Z")
    await phone.push([out, back])
    assert lab.stock("IT-STO-HDD-002") == {}
    # One checkout is returned once.
    out2 = phone.event(value=HDD, command_context="checkout", datetime_utc="2026-12-06T10:03:00Z")
    back2 = phone.event(value=HDD, command_context="return", datetime_utc="2026-12-06T10:04:00Z")
    back3 = phone.event(value=HDD, command_context="return", datetime_utc="2026-12-06T10:05:00Z")
    await phone.push([out2, back2, back3])
    assert lab.stock("IT-STO-HDD-001") == {"A1": Decimal(2)}
    assert ingest_records(lab)[back3["event_id"]][0] == "held"
    replay_matches_stock(lab, ["IT-STO-HDD-001", "IT-STO-HDD-002"])


async def test_f5_a_held_row_keeps_one_review_however_often_it_is_retried(lab, client, monkeypatch):
    await set_mode(client, lab, "on")
    admin = jwt(lab, "lab-admin", True)
    phone = await Device(client, lab, "PHONE1").register()
    first = phone.event(value=WALKIE, location_context="LOC-BACK-A1", command_context="place")
    second = phone.event(value=HDD, location_context="LOC-BACK-B2", command_context="place")
    await phone.push([first, second])
    monkeypatch.setattr(li, "RETRY_BATCH", 1)
    stamps = []
    for _ in range(4):
        await lab.run(li.ingest, dry_run=False)
        stamps.append(dict(lab.all("SELECT event_id, processed_at FROM ledger_ingest")))
    assert lab.one("SELECT count(*) FROM ledger_review") == 2              # one each, not one per run
    # Least recently tried first: both rows get their turn with a batch of one.
    for eid in (first["event_id"], second["event_id"]):
        assert len({s[eid] for s in stamps}) >= 2, eid
    rid = lab.one("SELECT review_id FROM ledger_ingest WHERE event_id = :e", e=first["event_id"])
    r = await client.post(f"/api/v1/ledger/cloud/review/{rid}/retry", headers=admin)
    assert r.status_code == 200 and r.json()["status"] == "open"           # still held, still the same review
    assert (await client.post(f"/api/v1/ledger/cloud/review/{rid}/retry", headers=admin)).status_code == 200


def _hold_pending_stock_row(engine: Engine, item_id: int, release: Any, locked: Any) -> None:
    """A delivery in progress: it has claimed the item's pending stock row (and read the balance),
    and publishes it only after the racing change has tried to enqueue."""
    with engine.connect() as c:
        tx = c.begin()
        c.execute(sa.text("""SELECT id FROM ledger_outbox WHERE op = 'stock' AND source_id = :i
                             AND published_at IS NULL FOR UPDATE"""), {"i": item_id})
        locked.set()
        release.wait(10)
        c.execute(sa.text("""UPDATE ledger_outbox SET published_at = now(), kind = 'log'
                             WHERE op = 'stock' AND source_id = :i AND published_at IS NULL"""), {"i": item_id})
        tx.commit()


async def test_f6_a_stock_change_during_a_delivery_is_still_owed(lab, client):
    import threading
    walkie = lab.ids["WC-WALKIE-001"]
    lab.exec("UPDATE stock_levels SET quantity = 4 WHERE item_id = :i AND location_id = :l", i=walkie, l=lab.ids["F1"])
    release, locked = threading.Event(), threading.Event()
    holder = threading.Thread(target=_hold_pending_stock_row, args=(lab.engine, walkie, release, locked))
    holder.start()
    assert locked.wait(10)

    def change() -> None:
        lab.exec("UPDATE stock_levels SET quantity = 5 WHERE item_id = :i AND location_id = :l",
                 i=walkie, l=lab.ids["F1"])

    writer = threading.Thread(target=change)
    writer.start()
    writer.join(1)
    release.set()
    holder.join(10)
    writer.join(10)
    assert not writer.is_alive()
    # The change that raced the delivery is owed again, so its balance is published.
    assert lab.one("""SELECT count(*) FROM ledger_outbox WHERE op = 'stock' AND source_id = :i
                      AND published_at IS NULL""", i=walkie) == 1


async def test_f7_force_off_stops_every_stock_write_and_the_runs_are_audited(lab, client, monkeypatch):
    from app.core.config import settings
    await set_mode(client, lab, "on")
    admin = jwt(lab, "lab-admin", True)
    phone = await Device(client, lab, "PHONE1").register()
    desk = await Device(client, lab, "DESK1").register()
    await phone.push([phone.event(value=ZEBRA, location_context="LOC-B1", command_context="place")])
    d = desk.event(value=ZEBRA, location_context="LOC-C1", command_context="place", datetime_utc="2026-12-06T10:00:03Z")
    await desk.push([d])
    await phone.push([phone.event(value=WALKIE, location_context="LOC-BACK-A1", command_context="place",
                                  datetime_utc="2026-12-06T10:05:00Z")])
    conflict = lab.one("SELECT id FROM ledger_review WHERE kind = 'conflict' AND status = 'open'")
    unknown = lab.one("SELECT id FROM ledger_review WHERE kind = 'unknown_location' AND status = 'open'")
    monkeypatch.setattr(settings, "LEDGER_INGEST_ENABLED", "force-off")
    before = lab.stock("PR-ZEBRA170-001")
    for url, body in ((f"/api/v1/ledger/cloud/review/{conflict}/resolve", {"keep_event_id": d["event_id"]}),
                      (f"/api/v1/ledger/cloud/review/{unknown}/retry", None),
                      ("/api/v1/ledger/cloud/ingest/run", {"dry_run": False})):
        r = await client.post(url, json=body, headers=admin)
        assert r.status_code == 409 and "force-off" in r.json()["detail"], (url, r.text)
    assert lab.stock("PR-ZEBRA170-001") == before
    monkeypatch.setattr(settings, "LEDGER_INGEST_ENABLED", "false")
    assert (await client.post(f"/api/v1/ledger/cloud/review/{unknown}/retry", headers=admin)).status_code == 200
    assert (await client.post("/api/v1/ledger/cloud/ingest/run", json={"dry_run": False},
                              headers=admin)).status_code == 200
    actions = [a for (a,) in lab.all("SELECT action FROM audit_logs ORDER BY id")]
    assert "ledger.review_retry" in actions and "ledger.ingest_run" in actions


async def test_f8_the_first_enable_starts_from_now_unless_history_is_asked_for(lab, client, monkeypatch):
    from app.core.config import settings
    phone = await Device(client, lab, "PHONE1").register()
    old = [phone.event(value=ZEBRA, location_context=loc, command_context="place",
                       datetime_utc=f"2026-12-06T09:{i:02d}:00Z")
           for i, loc in enumerate(["LOC-A1", "LOC-B1", "LOC-C1", "LOC-A2", "LOC-B1"])]
    await phone.push(old)
    state = (await client.get("/api/v1/ledger/cloud/ingest", headers=jwt(lab, "lab-admin", True))).json()
    assert (state["started"], state["history_rows"]) == (False, 5)
    # A dry run reads every page and says how many there were.
    monkeypatch.setattr(settings, "LEDGER_INGEST_BATCH", 2)
    dry = await lab.run(li.ingest, dry_run=True)
    assert (dry.rows_seen, dry.rows_total, dry.applied) == (5, 5, 5)
    await set_mode(client, lab, "on")
    new = phone.event(value=ZEBRA, location_context="LOC-C1", command_context="place")
    await phone.push([new])
    assert lab.stock("PR-ZEBRA170-001") == {"C1": Decimal(1)}           # only the new row
    assert all(e["event_id"] not in ingest_records(lab) for e in old)


async def test_f8_history_can_be_included_on_the_first_enable(lab, client):
    phone = await Device(client, lab, "PHONE1").register()
    await phone.push([phone.event(value=ZEBRA, location_context="LOC-A1", command_context="place")])
    await set_mode(client, lab, "on", include_history=True)
    await lab.run(li.ingest, dry_run=False)
    assert lab.stock("PR-ZEBRA170-001") == {"A1": Decimal(1)}


async def test_f9_a_request_never_waits_for_another_runs_lock(lab, client):
    import threading
    await set_mode(client, lab, "on")
    release, locked = threading.Event(), threading.Event()

    def hold_lock() -> None:
        with lab.engine.connect() as c:
            tx = c.begin()
            c.execute(sa.text("SELECT pg_advisory_xact_lock(:k)"), {"k": li.INGEST_LOCK})
            locked.set()
            release.wait(10)
            tx.rollback()

    t = threading.Thread(target=hold_lock)
    t.start()
    assert locked.wait(10)
    try:
        assert await asyncio.wait_for(lab.run(li.ingest, dry_run=False, wait=False), 5) is None
        phone = await Device(client, lab, "PHONE1").register()
        await asyncio.wait_for(phone.push([phone.event(value=ZEBRA, location_context="LOC-A1",
                                                       command_context="place")]), 5)
    finally:
        release.set()
        t.join(10)
    await lab.run(li.ingest, dry_run=False)            # the next run takes it
    assert lab.stock("PR-ZEBRA170-001") == {"A1": Decimal(1)}


async def test_f10_a_checkout_waits_for_a_cloud_write_in_progress_and_never_goes_negative(lab, client):
    import threading
    await set_mode(client, lab, "on")
    phone = await Device(client, lab, "PHONE1").register()
    release, locked = threading.Event(), threading.Event()

    def cloud_takes_it() -> None:
        with lab.engine.connect() as c:
            tx = c.begin()
            c.execute(sa.text("""INSERT INTO inventory_events (event_kind, item_id, from_location_id, quantity,
                                 borrower, source, requires_override) VALUES ('STOCK_OUT', :i, :l, 1, 'ana',
                                 'manual', false)"""), {"i": lab.ids["PR-ZEBRA170-001"], "l": lab.ids["D2"]})
            c.execute(sa.text("UPDATE stock_levels SET quantity = quantity - 1 "
                              "WHERE item_id = :i AND location_id = :l"),
                      {"i": lab.ids["PR-ZEBRA170-001"], "l": lab.ids["D2"]})
            locked.set()
            release.wait(3)
            tx.commit()

    t = threading.Thread(target=cloud_takes_it)
    t.start()
    assert locked.wait(10)
    out = phone.event(value=ZEBRA, command_context="checkout")
    pushing = asyncio.create_task(phone.push([out]))
    await asyncio.sleep(1)
    release.set()
    await pushing
    t.join(10)
    assert ingest_records(lab)[out["event_id"]][0] == "held"
    assert lab.stock("PR-ZEBRA170-001") == {}
    replay_matches_stock(lab, ["PR-ZEBRA170-001"])


async def test_f11_an_amend_of_a_held_row_is_applied_instead_of_the_original(lab, client):
    await set_mode(client, lab, "on")
    admin = jwt(lab, "lab-admin", True)
    phone = await Device(client, lab, "PHONE1").register()
    place = phone.event(value=WALKIE, location_context="LOC-BACK-A1", command_context="place")
    await phone.push([place])
    await phone.push([phone.event(event_type="correction", value=place["event_id"], command_context="amend",
                                  location_context="LOC-B1", datetime_utc="2026-12-06T10:01:00Z")])
    assert lab.stock("WC-WALKIE-001") == {"F1": Decimal(2), "B1": Decimal(1)}
    assert lab.one("SELECT count(*) FROM ledger_review WHERE status = 'open'") == 0
    # The shelf is ruled later: the original, superseded, is not applied as well.
    await client.put(f"/api/v1/ledger/cloud/locations/{lab.ids['A2']}", json={"ledger_code": "LOC-BACK-A1"},
                     headers=admin)
    await lab.run(li.ingest, dry_run=False)
    assert lab.stock("WC-WALKIE-001") == {"F1": Decimal(2), "B1": Decimal(1)}


async def test_f14_a_client_cannot_claim_the_ledger_source(lab, client):
    admin = jwt(lab, "lab-admin", True)
    r = await client.post("/api/v1/scans/stock-in", headers=admin, json={
        "item_id": lab.ids["WC-WALKIE-001"], "location_id": lab.ids["F1"], "quantity": 1, "source": "ledger"})
    assert r.status_code == 422


async def test_f14_the_downgrade_refuses_while_a_resolution_void_is_unpublished(lab, client):
    from alembic import command
    from alembic.config import Config
    lab.exec("""INSERT INTO ledger_outbox (source, source_id, op, snapshot)
                VALUES ('ledger', 1, 'raw', '{"kind": "log", "row": {}}')""")
    with lab.engine.connect() as conn:
        cfg = Config(str(BACKEND / "alembic.ini"))
        cfg.set_main_option("script_location", str(BACKEND / "migrations"))
        cfg.attributes["connection"] = conn
        with pytest.raises(RuntimeError, match="not yet published"):
            command.downgrade(cfg, "017_ledger_outbox")
    assert lab.one("SELECT count(*) FROM ledger_outbox WHERE op = 'raw'") == 1


# -- concurrency and properties ---------------------------------------------------------------------

async def test_two_devices_and_the_cloud_racing_on_one_item_never_double_count(lab, client):
    from app.models.user import User
    from app.schemas.transaction import TransferRequest
    from app.services.inventory_service import InventoryService
    await set_mode(client, lab, "on")
    phone = await Device(client, lab, "PHONE1").register()
    desk = await Device(client, lab, "DESK1").register()

    async def cloud_move() -> None:
        async with lab.make() as s, s.begin():
            uid = (await s.execute(sa.select(User.id).where(User.username == "lab-manager"))).scalar_one()
            try:
                await InventoryService(s).transfer(TransferRequest(
                    item_id=lab.ids["PR-ZEBRA170-001"], from_location_id=lab.ids["D2"],
                    to_location_id=lab.ids["G3"], quantity=Decimal(1)), uid)
            except Exception:  # noqa: BLE001 -- the device moved it first: the cloud's own 409
                pass
        await lab.run(lp.deliver)

    await asyncio.gather(
        phone.push([phone.event(value=ZEBRA, location_context="LOC-B1", command_context="place",
                                datetime_utc=now_utc())]),
        desk.push([desk.event(value=ZEBRA, location_context="LOC-C1", command_context="place",
                              datetime_utc=now_utc(2))]),
        cloud_move(),
    )
    await lab.run(li.ingest, dry_run=False)
    total = sum(lab.stock("PR-ZEBRA170-001").values())
    assert total == 1                                         # one printer, wherever it is
    assert lab.one("SELECT count(*) FROM ledger_review WHERE kind = 'conflict'") >= 1
    replay_matches_stock(lab, ["PR-ZEBRA170-001"])


@pytest.mark.parametrize("seed", range(int(os.getenv("LEDGER_PROPERTY_SEEDS", "12"))))
async def test_random_sequences_never_drift_or_go_negative(lab, client, seed):
    """Random rows from two devices, admin dismissals and concurrent cloud writes, against a replay model.

    Rows: place, checkout and return (some carrying qty=2), void and amend of
    any earlier row (so voids of voids too). Between pushes an admin sometimes
    dismisses an open review with void, and the cloud app stocks a walkie
    talkie out or moves one through InventoryService at the same moment as a
    push. The model is the inventory events themselves: stock_levels always
    equals their replay and is never negative, no unit is invented (one
    printer, at most three walkie talkies), and every pushed row is recorded
    exactly once.
    """
    import random

    from fastapi import HTTPException

    from app.schemas.transaction import StockOutRequest, TransferRequest
    from app.services.inventory_service import InventoryService
    rng = random.Random(seed)
    await set_mode(client, lab, "on")
    admin = jwt(lab, "lab-admin", True)
    devices = [await Device(client, lab, "PHONE1").register(), await Device(client, lab, "DESK1").register()]
    shelves = ["LOC-A1", "LOC-B1", "LOC-C1", "LOC-D2", "LOC-F1"]
    labels = [ZEBRA, WALKIE]
    walkie = lab.ids["WC-WALKIE-001"]
    uid = lab.one("SELECT id FROM users WHERE username = 'lab-manager'")

    async def cloud_write() -> None:
        async with lab.make() as s, s.begin():
            svc = InventoryService(s)
            held = [loc for (loc,) in (await s.execute(sa.text(
                "SELECT location_id FROM stock_levels WHERE item_id = :i AND quantity > 0"), {"i": walkie})).all()]
            if not held:
                return
            src = rng.choice(held)
            try:
                if rng.random() < 0.5:
                    await svc.stock_out(StockOutRequest(item_id=walkie, location_id=src, quantity=Decimal(1)),
                                        uid, ["admin"])
                else:
                    dst = rng.choice([lab.ids[c] for c in ("A1", "B1", "C1") if lab.ids[c] != src])
                    await svc.transfer(TransferRequest(item_id=walkie, from_location_id=src, to_location_id=dst,
                                                       quantity=Decimal(1)), uid)
            except HTTPException:
                pass                                       # the cloud's own refusal: nothing written
        await lab.run(lp.deliver)

    sent: list[dict[str, str]] = []
    t = 0
    for _ in range(16):
        dev = rng.choice(devices)
        t += rng.choice([3, 20, 45])                       # sometimes inside the ambiguity window
        at = f"2026-12-06T{10 + t // 3600:02d}:{(t // 60) % 60:02d}:{t % 60:02d}Z"
        op = rng.choice(["place", "place", "checkout", "return", "void", "void", "amend"])
        notes = "qty=2" if op in ("checkout", "return") and rng.random() < 0.3 else ""
        if op in ("void", "amend") and sent:
            pool = sent if op == "void" else [r for r in sent if r["event_type"] == "gtin"]
            if not pool:
                continue
            row = dev.event(event_type="correction", value=rng.choice(pool)["event_id"], command_context=op,
                            datetime_utc=at, location_context=rng.choice(shelves) if op == "amend" else "")
        elif op in ("checkout", "return"):
            row = dev.event(value=rng.choice(labels), command_context=op, datetime_utc=at, notes=notes)
        else:
            row = dev.event(value=rng.choice(labels), location_context=rng.choice(shelves),
                            command_context="place", datetime_utc=at)
        sent.append(row)
        if rng.random() < 0.3:
            await asyncio.gather(dev.push([row]), cloud_write())
        else:
            await dev.push([row])
        if rng.random() < 0.2:
            rid = lab.one("SELECT id FROM ledger_review WHERE status = 'open' ORDER BY random() LIMIT 1")
            if rid is not None:
                await client.post(f"/api/v1/ledger/cloud/review/{rid}/dismiss", json={"void": True}, headers=admin)
        if rng.random() < 0.3:
            await lab.run(li.ingest, dry_run=False)
    await lab.run(li.ingest, dry_run=False)
    replay_matches_stock(lab, ["PR-ZEBRA170-001", "WC-WALKIE-001"])
    assert sum(lab.stock("PR-ZEBRA170-001").values()) <= 1
    assert sum(lab.stock("WC-WALKIE-001").values()) <= 3
    rec = ingest_records(lab)
    assert all(r["event_id"] in rec for r in sent)
    assert lab.one("SELECT count(*) FROM inventory_events") == lab.one(
        "SELECT count(DISTINCT event_id) FROM inventory_events")


# -- second review: each test failed before its fix ---------------------------------------------

async def test_r2_1_a_cloud_write_that_read_before_an_ingest_never_overwrites_it(lab, client):
    """Two sessions through the real service path: the cloud request read F1=3 before the ingest committed."""
    from app.models.user import User
    from app.repositories.transaction_repo import StockLevelRepository
    from app.schemas.transaction import StockOutRequest
    from app.services.inventory_service import InventoryService
    await set_mode(client, lab, "on")
    walkie, f1 = lab.ids["WC-WALKIE-001"], lab.ids["F1"]
    async with lab.make() as cloud, cloud.begin():
        uid = (await cloud.execute(sa.select(User.id).where(User.username == "lab-manager"))).scalar_one()
        seen = await StockLevelRepository(cloud).get_by_item_location(walkie, f1)
        assert seen is not None and seen.quantity == 3
        # Meanwhile a phone's placement is ingested and committed: F1 3 -> 2, A1 0 -> 1.
        phone = await Device(client, lab, "PHONE1").register()
        await phone.push([phone.event(value=WALKIE, location_context="LOC-A1", command_context="place")])
        assert lab.stock("WC-WALKIE-001") == {"F1": Decimal(2), "A1": Decimal(1)}
        await InventoryService(cloud).stock_out(StockOutRequest(item_id=walkie, location_id=f1,
                                                                quantity=Decimal(1)), uid, ["admin"])
    assert lab.stock("WC-WALKIE-001") == {"F1": Decimal(1), "A1": Decimal(1)}
    replay_matches_stock(lab, ["WC-WALKIE-001"])


async def test_r2_1_a_transfer_checks_its_source_against_the_locked_row(lab, client):
    from fastapi import HTTPException

    from app.models.user import User
    from app.repositories.transaction_repo import StockLevelRepository
    from app.schemas.transaction import TransferRequest
    from app.services.inventory_service import InventoryService
    await set_mode(client, lab, "on")
    zebra, d2 = lab.ids["PR-ZEBRA170-001"], lab.ids["D2"]
    async with lab.make() as cloud, cloud.begin():
        uid = (await cloud.execute(sa.select(User.id).where(User.username == "lab-manager"))).scalar_one()
        await StockLevelRepository(cloud).get_by_item_location(zebra, d2)        # read D2=1 early
        phone = await Device(client, lab, "PHONE1").register()
        await phone.push([phone.event(value=ZEBRA, command_context="checkout")])   # D2 1 -> 0
        with pytest.raises(HTTPException) as refused:
            await InventoryService(cloud).transfer(TransferRequest(
                item_id=zebra, from_location_id=d2, to_location_id=lab.ids["A1"], quantity=Decimal(1)), uid)
        assert refused.value.status_code == 409
    assert lab.stock("PR-ZEBRA170-001") == {}
    replay_matches_stock(lab, ["PR-ZEBRA170-001"])


async def test_r2_2_an_amend_cannot_bring_back_a_row_dismissed_with_void(lab, client):
    await set_mode(client, lab, "on")
    admin = jwt(lab, "lab-admin", True)
    phone = await Device(client, lab, "PHONE1").register()
    row = phone.event(value=WALKIE, location_context="LOC-BACK-A1", command_context="place")
    await phone.push([row])
    rid = lab.one("SELECT id FROM ledger_review WHERE status = 'open'")
    assert (await client.post(f"/api/v1/ledger/cloud/review/{rid}/dismiss", json={"void": True},
                              headers=admin)).status_code == 200
    for kind, extra in (("correction", {"command_context": "amend", "location_context": "LOC-B1"}),
                        ("confirmation", {"location_context": "LOC-B1"})):
        await phone.push([phone.event(event_type=kind, value=row["event_id"], datetime_utc="2026-12-06T10:05:00Z",
                                      **extra)])
    assert lab.stock("WC-WALKIE-001") == {"F1": Decimal(3)}
    assert ingest_records(lab)[row["event_id"]][0] == "voided"


async def test_r2_3_a_void_of_a_void_restores_the_scan_as_every_device_does(lab, client):
    await set_mode(client, lab, "on")
    phone = await Device(client, lab, "PHONE1").register()
    x = phone.event(value=WALKIE, location_context="LOC-A1", command_context="place")
    await phone.push([x])
    v1 = phone.event(event_type="correction", value=x["event_id"], command_context="void",
                     datetime_utc="2026-12-06T10:01:00Z")
    await phone.push([v1])
    assert lab.stock("WC-WALKIE-001") == {"F1": Decimal(3)}
    v2 = phone.event(event_type="correction", value=v1["event_id"], command_context="void",
                     datetime_utc="2026-12-06T10:02:00Z")
    await phone.push([v2])
    assert lab.stock("WC-WALKIE-001") == {"F1": Decimal(2), "A1": Decimal(1)}
    assert ingest_records(lab)[x["event_id"]][0] == "applied"
    # X counts again, so a later amend moves it and a later void undoes it.
    await phone.push([phone.event(event_type="correction", value=x["event_id"], command_context="amend",
                                  location_context="LOC-B1", datetime_utc="2026-12-06T10:03:00Z")])
    assert lab.stock("WC-WALKIE-001") == {"F1": Decimal(2), "B1": Decimal(1)}
    await phone.push([phone.event(event_type="correction", value=x["event_id"], command_context="void",
                                  datetime_utc="2026-12-06T10:04:00Z")])
    assert lab.stock("WC-WALKIE-001") == {"F1": Decimal(3)}
    replay_matches_stock(lab, ["WC-WALKIE-001"])


async def test_r2_3_a_void_of_a_void_of_a_void_undoes_the_scan_again(lab, client):
    await set_mode(client, lab, "on")
    phone = await Device(client, lab, "PHONE1").register()
    x = phone.event(value=WALKIE, location_context="LOC-A1", command_context="place")
    v1 = phone.event(event_type="correction", value=x["event_id"], command_context="void",
                     datetime_utc="2026-12-06T10:01:00Z")
    v2 = phone.event(event_type="correction", value=v1["event_id"], command_context="void",
                     datetime_utc="2026-12-06T10:02:00Z")
    v3 = phone.event(event_type="correction", value=v2["event_id"], command_context="void",
                     datetime_utc="2026-12-06T10:03:00Z")
    for r in (x, v1, v2, v3):
        await phone.push([r])
    from app.services.ledger_view import voided_ids
    assert voided_ids([x, v1, v2, v3]) == {x["event_id"], v2["event_id"]}       # what every device derives
    assert lab.stock("WC-WALKIE-001") == {"F1": Decimal(3)}
    assert ingest_records(lab)[x["event_id"]][0] == "reversed"
    replay_matches_stock(lab, ["WC-WALKIE-001"])


async def test_r2_4_partial_returns_bring_back_every_unit_and_a_void_only_the_rest(lab, client):
    await set_mode(client, lab, "on")
    phone = await Device(client, lab, "PHONE1").register()
    out = phone.event(value=HDD, command_context="checkout", notes="qty=2")
    r1 = phone.event(value=HDD, command_context="return", notes="qty=1", datetime_utc="2026-12-06T10:01:00Z")
    r2 = phone.event(value=HDD, command_context="return", notes="qty=1", datetime_utc="2026-12-06T10:02:00Z")
    await phone.push([out, r1, r2])
    assert lab.stock("IT-STO-HDD-001") == {"A1": Decimal(2)}
    # Check out 2, return 1, void the check-out: the unit still out comes back, the returned one is not doubled.
    out2 = phone.event(value=HDD, command_context="checkout", notes="qty=2", datetime_utc="2026-12-06T10:03:00Z")
    r3 = phone.event(value=HDD, command_context="return", notes="qty=1", datetime_utc="2026-12-06T10:04:00Z")
    await phone.push([out2, r3])
    assert lab.stock("IT-STO-HDD-001") == {"A1": Decimal(1)}
    await phone.push([phone.event(event_type="correction", value=out2["event_id"], command_context="void",
                                  datetime_utc="2026-12-06T10:05:00Z")])
    assert lab.stock("IT-STO-HDD-001") == {"A1": Decimal(2)}
    replay_matches_stock(lab, ["IT-STO-HDD-001"])


async def test_r2_5_a_transient_database_error_is_retried_not_held(lab, client, monkeypatch):
    from sqlalchemy.exc import DBAPIError

    class Deadlock(Exception):
        sqlstate = "40P01"

    await set_mode(client, lab, "on")
    phone = await Device(client, lab, "PHONE1").register()
    row = phone.event(value=WALKIE, location_context="LOC-A1", command_context="place")
    await phone.push([])                                   # registered; nothing to ingest yet
    real = li._Ingester.handle
    calls = {"n": 0}

    async def flaky(self, ref, data):
        calls["n"] += 1
        if calls["n"] == 1:
            raise DBAPIError("UPDATE stock_levels ...", {}, Deadlock("deadlock detected"))
        return await real(self, ref, data)

    monkeypatch.setattr(li._Ingester, "handle", flaky)
    await phone.push([row])                                # the request-triggered run hits the deadlock
    assert row["event_id"] not in ingest_records(lab)       # not held as malformed
    assert lab.stock("WC-WALKIE-001") == {"F1": Decimal(3)}
    with pytest.raises(li.TransientIngestError):
        calls["n"] = 0
        await lab.run(li.ingest, dry_run=False)
    await lab.run(li.ingest, dry_run=False)                # the next run takes the same row
    assert ingest_records(lab)[row["event_id"]][0] == "applied"


async def test_r2_6_bad_json_a_failing_race_check_and_a_failing_delivery_never_undo_a_run(lab, client, monkeypatch):
    await set_mode(client, lab, "on")
    phone = await Device(client, lab, "PHONE1").register()
    lab.exec("""INSERT INTO ledger_rows (event_id, device_id, kind, row_json)
                VALUES ('PHONE1-000090', 'PHONE1', 'log', '"not an object"')""")

    async def broken(*_a, **_k):
        raise RuntimeError("race check exploded")

    async def undeliverable(*_a, **_k):
        raise RuntimeError("relay unavailable")

    monkeypatch.setattr(li, "_check_cloud_races", broken)
    monkeypatch.setattr(li.pub, "deliver", undeliverable)
    good = phone.event(value=WALKIE, location_context="LOC-A1", command_context="place")
    await phone.push([good])
    rec = ingest_records(lab)
    assert rec["PHONE1-000090"][0] == "held"
    assert rec[good["event_id"]][0] == "applied"
    assert lab.stock("WC-WALKIE-001") == {"F1": Decimal(2), "A1": Decimal(1)}


async def test_r2_7_switching_on_again_asks_about_the_scans_that_waited(lab, client):
    admin = jwt(lab, "lab-admin", True)
    phone = await Device(client, lab, "PHONE1").register()
    await set_mode(client, lab, "on")
    await set_mode(client, lab, "off")
    waited = phone.event(value=ZEBRA, location_context="LOC-A1", command_context="place")
    await phone.push([waited])
    state = (await client.get("/api/v1/ledger/cloud/ingest", headers=admin)).json()
    assert state["history_rows"] == 1
    r = await client.put("/api/v1/ledger/cloud/ingest", json={"mode": "on"}, headers=admin)
    assert r.status_code == 409 and "waiting" in r.json()["detail"]
    assert (await set_mode(client, lab, "on", include_history=False)).status_code == 200
    await lab.run(li.ingest, dry_run=False)
    assert waited["event_id"] not in ingest_records(lab)
    assert lab.stock("PR-ZEBRA170-001") == {"D2": Decimal(1)}
    await set_mode(client, lab, "off")
    later = phone.event(value=ZEBRA, location_context="LOC-B1", command_context="place",
                        datetime_utc="2026-12-06T11:00:00Z")
    await phone.push([later])
    assert (await set_mode(client, lab, "on", include_history=True)).status_code == 200
    await lab.run(li.ingest, dry_run=False)
    assert lab.stock("PR-ZEBRA170-001") == {"B1": Decimal(1)}


async def _new_items(lab: Lab, n: int) -> list[str]:
    """Real items with no stock anywhere, labelled VOIDCHAIN-<k>."""
    labels = []
    for k in range(n):
        label = f"VOIDCHAIN-{k}"
        with lab.engine.begin() as c:
            iid = c.execute(sa.text("""INSERT INTO items (sku, name, unit, unit_cost, sale_price, reorder_level,
                    reorder_qty, lead_days, is_active, is_serialized) VALUES (:s, :s, 'pcs', 0, 0, 0, 0, 7, true, false)
                    RETURNING id"""), {"s": label}).scalar_one()
            c.execute(sa.text("""INSERT INTO item_barcodes (item_id, barcode_type, barcode_value, is_primary,
                    label_printed) VALUES (:i, 'code128', :v, true, false)"""), {"i": iid, "v": label})
        lab.ids[label] = iid
        labels.append(label)
    return labels


@pytest.mark.parametrize("seed", range(int(os.getenv("LEDGER_PROPERTY_SEEDS", "12"))))
async def test_void_chains_follow_the_corrections_rule_every_device_uses(lab, client, seed):
    """Random voids, voids of voids and amends, against core/corrections.ts's rule (ledger_view.voided_ids).

    Each item is placed once from nowhere, so its stock is 1 exactly when its
    scan counts: not voided (newest void first, a voided void voids nothing).
    """
    import random
    rng = random.Random(seed)
    await set_mode(client, lab, "on")
    phone = await Device(client, lab, "PHONE1").register()
    labels = await _new_items(lab, 4)
    rows: list[dict[str, str]] = []
    for i, label in enumerate(labels):
        rows.append(phone.event(value=label, location_context="LOC-A1", command_context="place",
                                datetime_utc=f"2026-12-06T10:00:{i:02d}Z"))
    await phone.push(rows)
    t = 60
    for _ in range(10):
        t += 30
        target = rng.choice(rows)["event_id"]
        rows.append(phone.event(event_type="correction", value=target, command_context="void",
                                datetime_utc=f"2026-12-06T10:{t // 60:02d}:{t % 60:02d}Z"))
        await phone.push([rows[-1]])
    from app.services.ledger_view import voided_ids
    voided = voided_ids(rows)
    for scan, label in zip(rows[:4], labels, strict=True):
        expected = Decimal(0) if scan["event_id"] in voided else Decimal(1)
        assert sum(lab.stock(label).values(), Decimal(0)) == expected, (seed, label, scan["event_id"])
    replay_matches_stock(lab, labels)


def test_r2_the_migration_gives_up_on_a_held_lock_instead_of_stalling_requests() -> None:
    """A busy items table makes the 018 upgrade fail after lock_timeout, never queue behind it."""
    import threading
    import time

    from alembic import command
    from alembic.config import Config
    name = f"twoway_lock_{uuid.uuid4().hex[:8]}"
    server = _server()
    with server.connect() as c:
        c.execute(sa.text(f'CREATE DATABASE "{name}"'))
    engine = sa.create_engine(make_url(PG_URL).set(database=name), poolclass=NullPool)
    try:
        def migrate(to: str) -> None:
            with engine.connect() as conn:
                cfg = Config(str(BACKEND / "alembic.ini"))
                cfg.set_main_option("script_location", str(BACKEND / "migrations"))
                cfg.attributes["connection"] = conn
                command.upgrade(cfg, to)
        migrate("017_ledger_outbox")
        release, locked = threading.Event(), threading.Event()

        def reader() -> None:
            with engine.connect() as c:
                tx = c.begin()
                c.execute(sa.text("SELECT count(*) FROM items"))          # ACCESS SHARE until it ends
                locked.set()
                release.wait(30)
                tx.rollback()

        t = threading.Thread(target=reader)
        t.start()
        assert locked.wait(10)
        began = time.monotonic()
        try:
            with pytest.raises(sa.exc.OperationalError, match="lock timeout"):
                migrate("head")
        finally:
            release.set()
            t.join(10)
        assert time.monotonic() - began < 20
        migrate("head")                                    # nothing half-done: it simply runs again
    finally:
        engine.dispose()
        with server.connect() as c:
            c.execute(sa.text(f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)'))
        server.dispose()


# -- row shapes of ledger/docs/ROW_SHAPES.md, end to end ------------------------------------------------

async def test_shapes_a_retire_with_its_reason_row_and_a_restore(lab, client):
    await set_mode(client, lab, "on")
    phone = await Device(client, lab, "PHONE1").register()
    add = phone.item(1, description="Thermal camera", serial_number="T-0042")
    await phone.push([], [add])
    lid = add["item_id"]
    assert lid == "ITM-PHONE1-0001"                       # ITM-<install>-NNNN
    retire = phone.item(2, item_id=lid, action="retire", description="Thermal camera", serial_number="T-0042",
                        datetime_utc="2026-12-06T10:01:00Z")
    reason = phone.event(event_type="command", value=lid, command_context="retire",
                         notes=f"item_id={lid}; broken lens", datetime_utc="2026-12-06T10:01:00Z")
    await phone.push([reason], [retire])
    rec = ingest_records(lab)
    assert rec[reason["event_id"]][0] == "skipped" and rec[retire["event_id"]][0] == "applied"
    assert lab.one("SELECT is_active FROM items WHERE ledger_item_id = :l", l=lid) is False
    # A restore is a revise of a retired item: re-activating is a cloud admin's call, so it is held.
    restore = phone.item(3, item_id=lid, action="revise", description="Thermal camera", serial_number="T-0042",
                         datetime_utc="2026-12-06T10:02:00Z")
    why = phone.event(event_type="command", value=lid, command_context="restore",
                      notes=f"item_id={lid}; repaired", datetime_utc="2026-12-06T10:02:00Z")
    await phone.push([why], [restore])
    assert ingest_records(lab)[restore["event_id"]][0] == "held"
    assert lab.one("SELECT is_active FROM items WHERE ledger_item_id = :l", l=lid) is False


async def test_shapes_a_relabel_adds_the_new_tag_and_keeps_the_old_label(lab, client):
    await set_mode(client, lab, "on")
    phone = await Device(client, lab, "PHONE1").register()
    add = phone.item(1, description="Thermal camera", serial_number="T-0042")
    await phone.push([], [add])
    epc = "3474257BF7194E4000001A99"
    relabel = phone.item(2, item_id=add["item_id"], action="revise", description="Thermal camera",
                         serial_number="T-0042", epc=epc, datetime_utc="2026-12-06T10:01:00Z")
    link = phone.event(event_type="command", value=epc, command_context="relabel",
                       notes=f"item_id={add['item_id']}; from=T-0042; epc={epc}", datetime_utc="2026-12-06T10:01:00Z")
    await phone.push([link], [relabel])
    codes = sorted(v for (v,) in lab.all("""SELECT b.barcode_value FROM item_barcodes b JOIN items i ON i.id = b.item_id
                                             WHERE i.ledger_item_id = :l""", l=add["item_id"]))
    assert codes == [epc, "T-0042"]
    assert ingest_records(lab)[link["event_id"]][0] == "skipped"


async def test_shapes_an_identifier_clash_with_a_cloud_item_is_held(lab, client):
    await set_mode(client, lab, "on")
    phone = await Device(client, lab, "PHONE1").register()
    relabel = phone.item(1, description="Walkie", epc=WALKIE)          # a code a cloud item already carries
    await phone.push([], [relabel])
    assert lab.one("SELECT kind FROM ledger_review WHERE status = 'open'") == "possible_duplicate"


async def test_shapes_a_cycle_count_with_its_scans_verdicts_and_end(lab, client):
    await set_mode(client, lab, "on")
    phone = await Device(client, lab, "PHONE1").register()
    start = phone.event(event_type="command", value="CMD-CYCLE-COUNT", location_context="LOC-C1",
                        command_context="cycle-count")
    seen = phone.event(value=THERM, location_context="LOC-C1", command_context="count",
                       datetime_utc="2026-12-06T10:00:10Z")
    missing = phone.event(event_type="command", value=lab.lid("IT-RFID-ANT-001"), location_context="LOC-C1",
                          command_context="missing",
                          notes="not scanned in the cycle count started 2026-12-06T10:00:00Z",
                          datetime_utc="2026-12-06T10:00:20Z")
    done = phone.event(event_type="command", value="CMD-DONE", location_context="LOC-C1", command_context="done",
                       notes="1 counted; 1 missing", datetime_utc="2026-12-06T10:00:20Z")
    await phone.push([start, seen, missing, done])
    rec = ingest_records(lab)
    assert (rec[start["event_id"]][0], rec[seen["event_id"]][0], rec[missing["event_id"]][0],
            rec[done["event_id"]][0]) == ("skipped", "applied", "held", "skipped")
    assert lab.one("SELECT event_kind FROM inventory_events WHERE event_id = :e", e=seen["event_id"]) == "CYCLE_COUNT"
    assert lab.stock("IT-RFID-ANT-001") == {"C1": Decimal(2)}            # a missing verdict never removes stock


async def test_shapes_rfid_observations_and_settings_move_nothing(lab, client):
    await set_mode(client, lab, "on")
    reader = await Device(client, lab, "PHONE1").register()
    rows = [reader.event(event_type="observation", value="3074257BF7194E4000001A85", location_context=loc,
                         user="", reader_id="impinj-r700", antenna_id="1", avg_rssi_dbm="-54.2", read_count="9",
                         window_start_utc="2026-12-06T09:59:58Z", window_end_utc="2026-12-06T10:00:00Z",
                         confidence="0.87", notes=note)
            for loc, note in (("LOC-ZONE-A", "appeared"), ("LOC-ZONE-B", "moved"), ("", "lost"))]
    rows.append(reader.event(event_type="command", value="1=LOC-ZONE-A; 2=LOC-ZONE-B", command_context="antenna_map",
                             notes="tuning: w1=0.1; w2=1.5"))
    await reader.push(rows)
    assert {ingest_records(lab)[r["event_id"]][0] for r in rows} == {"skipped"}
    assert lab.one("SELECT count(*) FROM inventory_events WHERE device_id = 'PHONE1'") == 0


async def test_shapes_a_handheld_scan_applies_like_any_scan(lab, client):
    await set_mode(client, lab, "on")
    phone = await Device(client, lab, "PHONE1").register()
    scan = phone.event(event_type="gtin", value=WALKIE, location_context="LOC-A1", command_context="place",
                       reader_id="zebra-mc3300r", antenna_id="1", avg_rssi_dbm="-61.0", read_count="2",
                       window_start_utc="2026-12-06T09:59:59Z", window_end_utc="2026-12-06T10:00:00Z",
                       notes="tid=E2801170")
    await phone.push([scan])
    assert lab.stock("WC-WALKIE-001") == {"F1": Decimal(2), "A1": Decimal(1)}


async def test_shapes_a_row_dated_in_the_future_is_held_and_retried_when_its_time_comes(lab, client):
    await set_mode(client, lab, "on")
    phone = await Device(client, lab, "PHONE1").register()
    ahead = phone.event(value=WALKIE, location_context="LOC-A1", command_context="place",
                        datetime_utc=now_utc(3600))
    await phone.push([ahead])
    assert lab.one("SELECT kind FROM ledger_review WHERE status = 'open'") == "future_dated"
    assert lab.stock("WC-WALKIE-001") == {"F1": Decimal(3)}
    from app.services import ledger_ingest as ingest_module
    original = ingest_module.FUTURE_ROW_SLACK
    try:
        ingest_module.FUTURE_ROW_SLACK = timedelta(hours=2)            # as if the hour had passed
        await lab.run(li.ingest, dry_run=False)
    finally:
        ingest_module.FUTURE_ROW_SLACK = original
    assert lab.stock("WC-WALKIE-001") == {"F1": Decimal(2), "A1": Decimal(1)}
