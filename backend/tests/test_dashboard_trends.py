"""Dashboard KPI trends come from recorded data, or are not reported at all.

Runs against the Postgres at DATABASE_URL_SYNC (migrated to head) inside a
transaction that is rolled back; skips with a reason when it is unset. Every
query is scoped to a fresh sandbox user, so rows other tests leave behind do
not change the counts.
"""
from __future__ import annotations

import os
import uuid
from datetime import datetime, timedelta, timezone

import pytest
import pytest_asyncio

PG_URL = os.getenv("DATABASE_URL_SYNC", "")
pytestmark = pytest.mark.skipif(
    not PG_URL, reason="set DATABASE_URL_SYNC to a Postgres the migrations have been run against"
)

if PG_URL:
    from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine
    from sqlalchemy.pool import NullPool

    from app.api.v1.dashboard import _kpi_trends
    from app.models.item import Item
    from app.models.transaction import Alert, InventoryEvent
    from app.models.user import User
    from app.repositories.transaction_repo import AlertRepository, InventoryEventRepository

    ASYNC_URL = PG_URL.replace("postgresql+psycopg2://", "postgresql+asyncpg://", 1)

TODAY = datetime(2026, 6, 1, tzinfo=timezone.utc)
NOW = TODAY + timedelta(hours=12)


@pytest_asyncio.fixture
async def session():
    engine = create_async_engine(ASYNC_URL, poolclass=NullPool)
    async with engine.connect() as conn:
        trans = await conn.begin()
        s = AsyncSession(bind=conn, join_transaction_mode="create_savepoint", expire_on_commit=False)
        try:
            yield s
        finally:
            await s.close()
            await trans.rollback()
    await engine.dispose()


async def _owner_with_item(s) -> tuple[int, int]:
    tag = uuid.uuid4().hex[:10]
    user = User(email=f"trend_{tag}@example.edu", username=f"trend_{tag}", full_name="trend",
                hashed_password="x", is_active=True)
    s.add(user)
    await s.flush()
    item = Item(sku=f"TREND-{tag}".upper(), name="trend item", unit="pcs", owner_id=user.id)
    s.add(item)
    await s.flush()
    return user.id, item.id


async def _events(s, item_id: int, actor_id: int, *times: datetime) -> None:
    for t in times:
        s.add(InventoryEvent(event_kind="STOCK_IN", item_id=item_id, quantity=1, actor_id=actor_id, occurred_at=t))
    await s.flush()


async def _trends(s, owner_id: int, *, txn_today: int, active_alerts: int):
    trends = await _kpi_trends(
        InventoryEventRepository(s), AlertRepository(s), now=NOW, today_start=TODAY,
        txn_today=txn_today, active_alerts=active_alerts, actor_id=owner_id, owner_id=owner_id,
    )
    return {t.key: t for t in trends}


@pytest.mark.asyncio
async def test_no_history_means_no_trends(session):
    owner, _ = await _owner_with_item(session)
    assert await _trends(session, owner, txn_today=0, active_alerts=0) == {}


@pytest.mark.asyncio
async def test_history_that_starts_today_gives_no_trend(session):
    owner, item = await _owner_with_item(session)
    await _events(session, item, owner, TODAY + timedelta(hours=1))
    assert await _trends(session, owner, txn_today=1, active_alerts=0) == {}


@pytest.mark.asyncio
async def test_moves_compare_with_the_same_span_yesterday(session):
    owner, item = await _owner_with_item(session)
    yesterday = TODAY - timedelta(days=1)
    await _events(
        session, item, owner,
        TODAY - timedelta(days=10),             # history exists
        yesterday + timedelta(hours=1),         # in yesterday's 00:00-12:00
        yesterday + timedelta(hours=11),        # in yesterday's 00:00-12:00
        yesterday + timedelta(hours=13),        # after that span: not counted
        TODAY + timedelta(hours=1),
    )
    t = (await _trends(session, owner, txn_today=1, active_alerts=0))["transactions_today"]
    assert (t.current, t.previous) == (1, 2)
    assert t.window == "same_time_yesterday"
    assert t.previous_start == yesterday
    assert t.previous_end == NOW - timedelta(days=1)


@pytest.mark.asyncio
async def test_alerts_compare_with_those_open_seven_days_ago(session):
    owner, item = await _owner_with_item(session)
    await _events(session, item, owner, TODAY - timedelta(days=30))
    session.add_all([
        # open then and now
        Alert(item_id=item, alert_type="low_stock", message="a", created_at=TODAY - timedelta(days=20)),
        # open then, resolved since
        Alert(item_id=item, alert_type="low_stock", message="b", created_at=TODAY - timedelta(days=10),
              is_resolved=True, resolved_at=TODAY - timedelta(days=3)),
        # resolved before the comparison point
        Alert(item_id=item, alert_type="low_stock", message="c", created_at=TODAY - timedelta(days=15),
              is_resolved=True, resolved_at=TODAY - timedelta(days=9)),
        # opened since
        Alert(item_id=item, alert_type="low_stock", message="d", created_at=TODAY - timedelta(days=1)),
    ])
    await session.flush()
    t = (await _trends(session, owner, txn_today=0, active_alerts=2))["active_alerts"]
    assert (t.current, t.previous) == (2, 2)
    assert t.window == "7_days_ago"


@pytest.mark.asyncio
async def test_a_resolved_alert_without_a_resolution_time_hides_the_alert_trend(session):
    owner, item = await _owner_with_item(session)
    await _events(session, item, owner, TODAY - timedelta(days=30))
    session.add(Alert(item_id=item, alert_type="low_stock", message="x",
                      created_at=TODAY - timedelta(days=20), is_resolved=True, resolved_at=None))
    await session.flush()
    trends = await _trends(session, owner, txn_today=0, active_alerts=0)
    assert "active_alerts" not in trends
    assert "transactions_today" in trends


@pytest.mark.asyncio
async def test_stock_and_value_kpis_never_get_a_trend(session):
    owner, item = await _owner_with_item(session)
    await _events(session, item, owner, TODAY - timedelta(days=30))
    keys = set(await _trends(session, owner, txn_today=0, active_alerts=0))
    assert keys.isdisjoint({"total_skus", "items_low_stock", "total_inventory_value"})
