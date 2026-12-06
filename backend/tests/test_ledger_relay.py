"""The ledger cloud relay against a real PostgreSQL.

Needs a throwaway database named by LEDGER_TEST_DATABASE_URL, e.g.
``postgresql://postgres:postgres@localhost:5432/ledger_test``. Every table this
file touches is created, truncated and dropped here, so never point it at a
database whose data matters. Without the variable the tests skip, unless
LEDGER_RELAY_REQUIRE_DB=1 (as in CI), where a missing database is a failure.

What is proven: rows are append-only (no update, no delete, a changed resend
is a collision and the stored row is untouched), a device can push only its own
rows, resends dedupe by event_id, cursor paging returns every row exactly once
in order, device tokens are stored hashed and can be rotated and revoked, the
body-size and rate limits answer 413 and 429, and migration 015 is reversible.
"""
from __future__ import annotations

import hashlib
import importlib.util
import json
import os
from pathlib import Path

import pytest
import pytest_asyncio

DB_URL = os.environ.get("LEDGER_TEST_DATABASE_URL", "")
if not DB_URL:
    if os.environ.get("LEDGER_RELAY_REQUIRE_DB") == "1":
        raise RuntimeError("LEDGER_TEST_DATABASE_URL is required when LEDGER_RELAY_REQUIRE_DB=1")
    pytest.skip("LEDGER_TEST_DATABASE_URL not set; the relay tests need PostgreSQL", allow_module_level=True)

import httpx  # noqa: E402
from alembic.migration import MigrationContext  # noqa: E402
from alembic.operations import Operations  # noqa: E402
from sqlalchemy import create_engine, inspect, text  # noqa: E402
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine  # noqa: E402
from sqlalchemy.orm import Session  # noqa: E402
from sqlalchemy.pool import NullPool  # noqa: E402

from app.api.v1 import ledger_relay  # noqa: E402
from app.core.database import get_db  # noqa: E402
from app.core.rate_limit import SlidingWindowRateLimiter  # noqa: E402
from app.core.security import create_access_token  # noqa: E402
from app.main import app  # noqa: E402
from app.models import Role, User, UserRole  # noqa: E402

SYNC_URL = DB_URL.replace("postgresql://", "postgresql+psycopg2://", 1)
ASYNC_URL = DB_URL.replace("postgresql://", "postgresql+asyncpg://", 1)
MIGRATION = Path(__file__).resolve().parents[1] / "migrations" / "versions" / "015_ledger_relay.py"

ITEM_COLS = ["event_id", "item_id", "action", "description", "category",
             "gtin", "serial_number", "epc", "user", "datetime_utc"]
EVENT_COLS = ["event_id", "device_id", "seq", "user", "datetime_utc", "event_type", "value",
              "location_context", "command_context", "reader_id", "antenna_id", "avg_rssi_dbm",
              "read_count", "window_start_utc", "window_end_utc", "confidence", "notes"]


def _migration():
    spec = importlib.util.spec_from_file_location("migration_015", MIGRATION)
    mod = importlib.util.module_from_spec(spec)
    assert spec.loader
    spec.loader.exec_module(mod)
    return mod


def _run(engine, fn_name: str) -> None:
    mod = _migration()
    with engine.begin() as conn:
        with Operations.context(MigrationContext.configure(conn)):
            getattr(mod, fn_name)()


@pytest.fixture(scope="module")
def sync_engine():
    engine = create_engine(SYNC_URL, poolclass=NullPool)
    with engine.begin() as conn:
        conn.execute(text("DROP TABLE IF EXISTS ledger_rows, ledger_devices CASCADE"))
    # Only the tables the relay depends on; the rest of the schema is irrelevant here.
    tables = [Role.__table__, User.__table__, UserRole.__table__]
    User.metadata.create_all(engine, tables=tables)
    _run(engine, "upgrade")
    yield engine
    _run(engine, "downgrade")
    engine.dispose()


@pytest.fixture(autouse=True)
def clean(sync_engine):
    with sync_engine.begin() as conn:
        conn.execute(text("TRUNCATE ledger_rows, ledger_devices, user_roles, users RESTART IDENTITY CASCADE"))
    for limiter in (ledger_relay.push_limiter, ledger_relay.pull_limiter, ledger_relay.register_limiter):
        limiter._hits.clear()
    yield


@pytest_asyncio.fixture
async def client():
    engine = create_async_engine(ASYNC_URL, poolclass=NullPool)
    maker = async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)

    async def _db():
        async with maker() as session:
            try:
                yield session
                await session.commit()
            except Exception:
                await session.rollback()
                raise

    app.dependency_overrides[get_db] = _db
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as c:
        yield c
    app.dependency_overrides.pop(get_db, None)
    await engine.dispose()


def make_user(sync_engine, username: str) -> str:
    with Session(sync_engine) as s:
        u = User(email=f"{username}@example.edu", username=username, full_name=username,
                 hashed_password="x", is_active=True, is_superuser=False, email_verified=True)
        s.add(u)
        s.commit()
        return create_access_token(u.id, extra={"roles": [], "username": username})


def auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def event(device: str, seq: int, **kw) -> dict[str, str]:
    row = {c: "" for c in EVENT_COLS}
    row.update(event_id=f"{device}-{seq:06d}", device_id=device, seq=str(seq), user="ana",
               datetime_utc=f"2026-12-05T10:{seq // 60 % 60:02d}:{seq % 60:02d}Z",
               event_type="gtin", value="00012345678905", command_context="place",
               location_context="LOC-RFID-DESK")
    row.update(kw)
    return row


def item(device: str, seq: int, **kw) -> dict[str, str]:
    row = {c: "" for c in ITEM_COLS}
    row.update(event_id=f"{device}-I-{seq:06d}", item_id=f"ITM-{seq:04d}", action="add",
               description="Oscilloscope", user="ana", datetime_utc="2026-12-05T09:00:00Z")
    row.update(kw)
    return row


async def register(client, jwt: str, device: str) -> str:
    r = await client.post("/api/v1/ledger/devices", json={"device_id": device, "label": "phone"}, headers=auth(jwt))
    assert r.status_code == 201, r.text
    return r.json()["token"]


async def pull_all(client, token: str, page: int = 500) -> list[dict]:
    out, cursor = [], 0
    while True:
        r = await client.get(f"/api/v1/ledger/rows?since={cursor}&limit={page}", headers=auth(token))
        assert r.status_code == 200, r.text
        body = r.json()
        out += body["rows"]
        cursor = body["next_cursor"]
        if not body["has_more"]:
            return out


# -- registration and tokens ---------------------------------------------------

@pytest.mark.asyncio
async def test_registration_needs_a_signed_in_user(client):
    r = await client.post("/api/v1/ledger/devices", json={"device_id": "INVA1"})
    assert r.status_code == 401


@pytest.mark.asyncio
async def test_device_token_is_issued_once_and_stored_hashed(client, sync_engine):
    jwt = make_user(sync_engine, "ana")
    token = await register(client, jwt, "INVA1")
    assert token.startswith("ldt_") and len(token) > 40
    with sync_engine.connect() as conn:
        stored = conn.execute(text("SELECT token_hash FROM ledger_devices WHERE device_id='INVA1'")).scalar_one()
    assert stored == hashlib.sha256(token.encode()).hexdigest()
    assert token not in stored
    me = await client.get("/api/v1/ledger/devices/me", headers=auth(token))
    assert me.json()["device_id"] == "INVA1"


@pytest.mark.asyncio
async def test_a_device_id_cannot_change_hands(client, sync_engine):
    ana, ben = make_user(sync_engine, "ana"), make_user(sync_engine, "ben")
    await register(client, ana, "INVA1")
    r = await client.post("/api/v1/ledger/devices", json={"device_id": "INVA1"}, headers=auth(ben))
    assert r.status_code == 409


@pytest.mark.asyncio
async def test_re_registering_rotates_the_token(client, sync_engine):
    ana = make_user(sync_engine, "ana")
    old = await register(client, ana, "INVA1")
    new = await register(client, ana, "INVA1")
    assert old != new
    assert (await client.get("/api/v1/ledger/devices/me", headers=auth(old))).status_code == 401
    assert (await client.get("/api/v1/ledger/devices/me", headers=auth(new))).status_code == 200


@pytest.mark.asyncio
async def test_bad_device_ids_are_refused(client, sync_engine):
    ana = make_user(sync_engine, "ana")
    for bad in ("INV 1", "../x", "SBX-INV1"):
        r = await client.post("/api/v1/ledger/devices", json={"device_id": bad}, headers=auth(ana))
        assert r.status_code == 422, bad


@pytest.mark.asyncio
async def test_revoked_token_stops_and_rows_stay(client, sync_engine):
    ana = make_user(sync_engine, "ana")
    token = await register(client, ana, "INVA1")
    await client.post("/api/v1/ledger/rows", json={"events": [event("INVA1", 1)]}, headers=auth(token))
    r = await client.delete("/api/v1/ledger/devices/INVA1", headers=auth(ana))
    assert r.status_code == 204
    assert (await client.post("/api/v1/ledger/rows", json={"events": [event("INVA1", 2)]},
                              headers=auth(token))).status_code == 401
    assert len(await pull_all(client, ana)) == 1


@pytest.mark.asyncio
async def test_only_the_owner_revokes(client, sync_engine):
    ana, ben = make_user(sync_engine, "ana"), make_user(sync_engine, "ben")
    await register(client, ana, "INVA1")
    assert (await client.delete("/api/v1/ledger/devices/INVA1", headers=auth(ben))).status_code == 403


@pytest.mark.asyncio
async def test_a_device_revokes_its_own_token_and_no_other(client, sync_engine):
    ana = make_user(sync_engine, "ana")
    mine = await register(client, ana, "INVA1")
    other = await register(client, ana, "INVB2")
    assert (await client.delete("/api/v1/ledger/devices/INVB2", headers=auth(mine))).status_code == 403
    assert (await client.get("/api/v1/ledger/devices/me", headers=auth(other))).status_code == 200
    assert (await client.delete("/api/v1/ledger/devices/INVA1", headers=auth(mine))).status_code == 204
    assert (await client.get("/api/v1/ledger/devices/me", headers=auth(mine))).status_code == 401
    with sync_engine.connect() as conn:
        revoked = conn.execute(text("SELECT revoked_at FROM ledger_devices WHERE device_id='INVA1'")).scalar_one()
    assert revoked is not None


# -- push: own rows only, append-only, dedupe -----------------------------------

@pytest.mark.asyncio
async def test_push_then_pull_round_trips_rows_verbatim(client, sync_engine):
    ana = make_user(sync_engine, "ana")
    token = await register(client, ana, "INVA1")
    rows = {"items": [item("INVA1", 1)], "events": [event("INVA1", 1), event("INVA1", 2, notes="a, \"quoted\" note")]}
    r = await client.post("/api/v1/ledger/rows", json=rows, headers=auth(token))
    assert r.status_code == 200, r.text
    assert r.json()["accepted"] == 3
    got = await pull_all(client, token)
    assert [g["event_id"] for g in got] == ["INVA1-I-000001", "INVA1-000001", "INVA1-000002"]
    assert got[0]["kind"] == "items" and got[1]["kind"] == "log"
    assert got[0]["row"] == rows["items"][0]
    assert got[2]["row"] == rows["events"][1]


@pytest.mark.asyncio
async def test_values_come_back_byte_for_byte(client, sync_engine):
    """A desktop mirrors pulled rows into CSV; the relay must not touch a value."""
    ana = make_user(sync_engine, "ana")
    token = await register(client, ana, "INVA1")
    tricky = event("INVA1", 1, user="Zoë Ñúñez", notes='  two\nlines, "quoted", trailing  ',
                   value="  00614141123452 ", location_context="")
    await client.post("/api/v1/ledger/rows", json={"events": [tricky]}, headers=auth(token))
    got = (await pull_all(client, token))[0]["row"]
    assert got == tricky
    assert list(got) == sorted(tricky)          # stored as canonical JSON: keys sorted, values untouched
    for k, v in tricky.items():
        assert got[k].encode("utf-8") == v.encode("utf-8"), k


@pytest.mark.asyncio
async def test_a_device_cannot_push_another_devices_rows(client, sync_engine):
    ana = make_user(sync_engine, "ana")
    token = await register(client, ana, "INVA1")
    await register(client, ana, "INVB2")
    cases = [
        {"events": [event("INVA1", 1), event("INVB2", 1)]},                 # another device's event
        {"events": [event("INVA1", 2, device_id="INVB2")]},                 # id ours, device column not
        {"events": [event("INVB2", 3, device_id="INVA1")]},                 # device column ours, id not
        {"items": [item("INVB2", 1)]},                                      # another device's item
        {"events": [event("INVA11", 1)]},                                   # prefix of ours is not ours
    ]
    for body in cases:
        r = await client.post("/api/v1/ledger/rows", json=body, headers=auth(token))
        assert r.status_code == 403, body
    assert await pull_all(client, token) == []


@pytest.mark.asyncio
async def test_a_cloud_user_cannot_push(client, sync_engine):
    ana = make_user(sync_engine, "ana")
    r = await client.post("/api/v1/ledger/rows", json={"events": [event("INVA1", 1)]}, headers=auth(ana))
    assert r.status_code == 403


@pytest.mark.asyncio
async def test_resend_is_deduped_and_a_changed_row_is_a_collision(client, sync_engine):
    ana = make_user(sync_engine, "ana")
    token = await register(client, ana, "INVA1")
    first = [event("INVA1", 1), event("INVA1", 2)]
    assert (await client.post("/api/v1/ledger/rows", json={"events": first}, headers=auth(token))).json()["accepted"] == 2

    again = (await client.post("/api/v1/ledger/rows", json={"events": first + [event("INVA1", 3)]},
                               headers=auth(token))).json()
    assert again["accepted"] == 1 and again["duplicates"] == 2 and again["collisions"] == []

    changed = event("INVA1", 1, location_context="LOC-BACK-C4")
    r = (await client.post("/api/v1/ledger/rows", json={"events": [changed]}, headers=auth(token))).json()
    assert r["accepted"] == 0 and r["collisions"] == ["INVA1-000001"]
    held = {g["event_id"]: g["row"] for g in await pull_all(client, token)}
    assert held["INVA1-000001"]["location_context"] == "LOC-RFID-DESK"      # never overwritten
    assert len(held) == 3


@pytest.mark.asyncio
async def test_a_collision_inside_one_batch_keeps_the_first(client, sync_engine):
    ana = make_user(sync_engine, "ana")
    token = await register(client, ana, "INVA1")
    r = (await client.post("/api/v1/ledger/rows",
                           json={"events": [event("INVA1", 1), event("INVA1", 1, value="X")]},
                           headers=auth(token))).json()
    assert r["accepted"] == 1 and r["collisions"] == ["INVA1-000001"]


@pytest.mark.asyncio
async def test_rows_cannot_be_updated_or_deleted(client, sync_engine):
    ana = make_user(sync_engine, "ana")
    token = await register(client, ana, "INVA1")
    await client.post("/api/v1/ledger/rows", json={"events": [event("INVA1", 1)]}, headers=auth(token))
    for method in ("PUT", "PATCH", "DELETE"):
        r = await client.request(method, "/api/v1/ledger/rows", headers=auth(token))
        assert r.status_code == 405, method
    assert len(await pull_all(client, token)) == 1


@pytest.mark.asyncio
async def test_non_contract_columns_and_non_strings_are_refused(client, sync_engine):
    ana = make_user(sync_engine, "ana")
    token = await register(client, ana, "INVA1")
    bad = [{"events": [{**event("INVA1", 1), "status": "on-shelf"}]},
           {"events": [{**event("INVA1", 1), "seq": 1}]},
           {"events": "INVA1-000001"}]
    for body in bad:
        assert (await client.post("/api/v1/ledger/rows", json=body, headers=auth(token))).status_code == 422


# -- pull: cursor paging ------------------------------------------------------------

@pytest.mark.asyncio
async def test_cursor_paging_returns_every_row_once_in_order(client, sync_engine):
    ana = make_user(sync_engine, "ana")
    a = await register(client, ana, "INVA1")
    b = await register(client, ana, "INVB2")
    for i in range(1, 14):
        await client.post("/api/v1/ledger/rows", json={"events": [event("INVA1", i)]}, headers=auth(a))
        await client.post("/api/v1/ledger/rows", json={"events": [event("INVB2", i)]}, headers=auth(b))

    pages, cursor, seen = 0, 0, []
    while True:
        body = (await client.get(f"/api/v1/ledger/rows?since={cursor}&limit=10", headers=auth(a))).json()
        pages += 1
        seen += body["rows"]
        assert all(r["cursor"] > cursor for r in body["rows"])
        cursor = body["next_cursor"]
        if not body["has_more"]:
            break
    assert pages == 3
    assert len(seen) == 26 and len({r["event_id"] for r in seen}) == 26
    assert [r["cursor"] for r in seen] == sorted(r["cursor"] for r in seen)

    # Nothing new: the cursor stays where it is.
    tail = (await client.get(f"/api/v1/ledger/rows?since={cursor}", headers=auth(a))).json()
    assert tail == {"rows": [], "next_cursor": cursor, "has_more": False}

    # A new row arrives after the cursor and only it is returned.
    await client.post("/api/v1/ledger/rows", json={"events": [event("INVB2", 99)]}, headers=auth(b))
    later = (await client.get(f"/api/v1/ledger/rows?since={cursor}", headers=auth(a))).json()
    assert [r["event_id"] for r in later["rows"]] == ["INVB2-000099"]


@pytest.mark.asyncio
async def test_manifest_lists_devices_with_counts_and_last_seq(client, sync_engine):
    ana = make_user(sync_engine, "ana")
    a = await register(client, ana, "INVA1")
    await register(client, ana, "INVB2")
    await client.post("/api/v1/ledger/rows",
                      json={"items": [item("INVA1", 1)], "events": [event("INVA1", 1), event("INVA1", 7)]},
                      headers=auth(a))
    body = (await client.get("/api/v1/ledger/devices", headers=auth(a))).json()
    by_id = {d["device_id"]: d for d in body["devices"]}
    assert by_id["INVA1"]["files"]["log"]["rows"] == 2
    assert by_id["INVA1"]["files"]["log"]["last_seq"] == 7
    assert by_id["INVA1"]["files"]["items"]["rows"] == 1
    assert by_id["INVA1"]["registered_by"] == "ana"
    assert by_id["INVB2"]["files"] == {}


# -- limits ---------------------------------------------------------------------------

@pytest.mark.asyncio
async def test_body_over_the_cap_is_413(client, sync_engine):
    ana = make_user(sync_engine, "ana")
    token = await register(client, ana, "INVA1")
    big = json.dumps({"events": [event("INVA1", 1, notes="x" * 1900) for _ in range(600)]})
    assert len(big) > ledger_relay.MAX_BODY_BYTES
    r = await client.post("/api/v1/ledger/rows", content=big,
                          headers={**auth(token), "Content-Type": "application/json"})
    assert r.status_code == 413


@pytest.mark.asyncio
async def test_push_rate_limit_is_429(client, sync_engine, monkeypatch):
    monkeypatch.setattr(ledger_relay, "push_limiter", SlidingWindowRateLimiter(limit=2, window_seconds=60))
    ana = make_user(sync_engine, "ana")
    token = await register(client, ana, "INVA1")
    codes = [(await client.post("/api/v1/ledger/rows", json={"events": [event("INVA1", i)]},
                                headers=auth(token))).status_code for i in (1, 2, 3)]
    assert codes == [200, 200, 429]


# -- migration ------------------------------------------------------------------------

def test_migration_015_is_additive_and_reversible(sync_engine):
    mod = _migration()
    assert mod.revision == "015_ledger_relay"
    assert mod.down_revision == "014_item_ledger_id"
    before = set(inspect(sync_engine).get_table_names())
    assert {"ledger_rows", "ledger_devices"} <= before
    _run(sync_engine, "downgrade")
    after_down = set(inspect(sync_engine).get_table_names())
    assert after_down == before - {"ledger_rows", "ledger_devices"}       # nothing else touched
    _run(sync_engine, "upgrade")
    assert set(inspect(sync_engine).get_table_names()) == before
