"""Data access for inventory transactions: InventoryEvent, StockLevel, and Alert
entities. Uses ``joinedload``/``selectinload`` for related item/location/actor rows;
owner-scoping (where applicable) goes through ``owner_filter``. Writes flush, not commit
(see ``base``)."""
from datetime import datetime, timedelta, timezone
from decimal import Decimal

from sqlalchemy import select, func, and_
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload, joinedload

from app.core.sandbox import owner_filter
from app.models.transaction import InventoryEvent, StockLevel, Alert, AuditLog
from app.models.item import Item
from app.models.location import Location
from app.models.user import User
from app.repositories.base import BaseRepository


class InventoryEventRepository(BaseRepository[InventoryEvent]):
    """Inventory event history: paginated/filtered queries, recent activity, and
    consumption analytics (time series, top-consumed, counts since a cutoff)."""

    def __init__(self, session: AsyncSession) -> None:
        super().__init__(InventoryEvent, session)

    async def get_events_paginated(
        self,
        item_id: int | None = None,
        location_id: int | None = None,
        event_kind: str | None = None,
        start_date: datetime | None = None,
        end_date: datetime | None = None,
        actor_id: int | None = None,
        skip: int = 0,
        limit: int = 50,
    ) -> tuple[list[InventoryEvent], int]:
        q = (
            select(InventoryEvent)
            .options(
                joinedload(InventoryEvent.item),
                joinedload(InventoryEvent.from_location),
                joinedload(InventoryEvent.to_location),
                joinedload(InventoryEvent.actor),
            )
        )

        filters = []
        if item_id:
            filters.append(InventoryEvent.item_id == item_id)
        if location_id:
            filters.append(
                (InventoryEvent.to_location_id == location_id)
                | (InventoryEvent.from_location_id == location_id)
            )
        if event_kind:
            filters.append(InventoryEvent.event_kind == event_kind)
        if start_date:
            filters.append(InventoryEvent.occurred_at >= start_date)
        if end_date:
            filters.append(InventoryEvent.occurred_at <= end_date)
        if actor_id is not None:
            filters.append(InventoryEvent.actor_id == actor_id)

        if filters:
            q = q.where(and_(*filters))

        count_q = select(func.count()).select_from(q.subquery())
        total = (await self.session.execute(count_q)).scalar_one()

        events_result = await self.session.execute(
            q.order_by(InventoryEvent.occurred_at.desc()).offset(skip).limit(limit)
        )
        return list(events_result.scalars().unique().all()), total

    async def get_consumption_time_series(
        self, item_id: int, days: int = 90
    ) -> list[dict]:
        """Daily STOCK_OUT quantity for one item since a cutoff of now - ``days`` (UTC),
        grouped/ordered by day. Used for forecasting. Only days with STOCK_OUT events
        appear (no zero-fill for gaps); each row's summed qty is coerced to float."""
        cutoff = datetime.now(timezone.utc) - timedelta(days=days)
        result = await self.session.execute(
            select(
                func.date_trunc("day", InventoryEvent.occurred_at).label("day"),
                func.sum(InventoryEvent.quantity).label("qty"),
            )
            .where(
                InventoryEvent.item_id == item_id,
                InventoryEvent.event_kind == "STOCK_OUT",
                InventoryEvent.occurred_at >= cutoff,
            )
            .group_by("day")
            .order_by("day")
        )
        return [{"day": row.day.isoformat(), "qty": float(row.qty)} for row in result.all()]

    async def get_recent_activity(self, limit: int = 20, actor_id: int | None = None) -> list[InventoryEvent]:
        q = (
            select(InventoryEvent)
            .options(
                joinedload(InventoryEvent.item),
                joinedload(InventoryEvent.from_location),
                joinedload(InventoryEvent.to_location),
                joinedload(InventoryEvent.actor),
            )
        )
        if actor_id is not None:
            q = q.where(InventoryEvent.actor_id == actor_id)
        q = q.order_by(InventoryEvent.occurred_at.desc()).limit(limit)
        result = await self.session.execute(q)
        return list(result.scalars().unique().all())

    async def get_transactions_count_since(self, since: datetime, actor_id: int | None = None) -> int:
        q = select(func.count()).select_from(InventoryEvent).where(InventoryEvent.occurred_at >= since)
        if actor_id is not None:
            q = q.where(InventoryEvent.actor_id == actor_id)
        result = await self.session.execute(q)
        return result.scalar_one()

    async def get_transactions_count_between(
        self, start: datetime, end: datetime, actor_id: int | None = None
    ) -> int:
        """Events with start <= occurred_at < end."""
        q = select(func.count()).select_from(InventoryEvent).where(
            InventoryEvent.occurred_at >= start, InventoryEvent.occurred_at < end
        )
        if actor_id is not None:
            q = q.where(InventoryEvent.actor_id == actor_id)
        result = await self.session.execute(q)
        return result.scalar_one()

    async def get_first_event_at(self, actor_id: int | None = None) -> datetime | None:
        """When the earliest recorded event happened (None if there are none)."""
        q = select(func.min(InventoryEvent.occurred_at))
        if actor_id is not None:
            q = q.where(InventoryEvent.actor_id == actor_id)
        result = await self.session.execute(q)
        return result.scalar_one()

    async def get_top_consumed(self, days: int = 30, limit: int = 10, actor_id: int | None = None) -> list[dict]:
        cutoff = datetime.now(timezone.utc) - timedelta(days=days)
        q = (
            select(
                Item.id,
                Item.sku,
                Item.name,
                func.sum(InventoryEvent.quantity).label("total_consumed"),
            )
            .join(Item, InventoryEvent.item_id == Item.id)
            .where(
                InventoryEvent.event_kind == "STOCK_OUT",
                InventoryEvent.occurred_at >= cutoff,
            )
        )
        if actor_id is not None:
            q = q.where(InventoryEvent.actor_id == actor_id)
        q = q.group_by(Item.id, Item.sku, Item.name).order_by(func.sum(InventoryEvent.quantity).desc()).limit(limit)
        result = await self.session.execute(q)
        return [
            {"id": r.id, "sku": r.sku, "name": r.name, "total_consumed": float(r.total_consumed)}
            for r in result.all()
        ]


class StockLevelRepository(BaseRepository[StockLevel]):
    """Per item/location stock quantities: upsert deltas and batch totals (no N+1)."""

    def __init__(self, session: AsyncSession) -> None:
        super().__init__(StockLevel, session)

    async def get_by_item_location(self, item_id: int, location_id: int) -> StockLevel | None:
        """The row as the database holds it now, not as an earlier read of this session left it."""
        result = await self.session.execute(
            select(StockLevel).where(
                StockLevel.item_id == item_id,
                StockLevel.location_id == location_id,
            ).execution_options(populate_existing=True)
        )
        return result.scalar_one_or_none()

    async def lock_item(self, item_id: int) -> dict[int, Decimal]:
        """Lock every stock row of an item until the transaction ends; location id -> quantity.

        Every writer (the inventory service, the ledger ingester) takes these
        locks first and in the same order, (item_id, location_id), so two
        writers of one item queue rather than deadlock, and each checks a
        source quantity against what is really there.
        """
        if self.session.bind.dialect.name != "postgresql":
            rows = await self.session.execute(
                select(StockLevel.location_id, StockLevel.quantity).where(StockLevel.item_id == item_id))
            return {loc: Decimal(q) for loc, q in rows.all()}
        rows = await self.session.execute(
            select(StockLevel).where(StockLevel.item_id == item_id)
            .order_by(StockLevel.location_id).with_for_update()
            .execution_options(populate_existing=True)
        )
        return {sl.location_id: Decimal(sl.quantity) for sl in rows.scalars().all()}

    async def upsert(self, item_id: int, location_id: int, delta: Decimal) -> StockLevel:
        """Add ``delta`` to a balance in one statement: never a read-then-write of an absolute value.

        A read followed by ``quantity = <what I read> + delta`` loses any
        change committed between the two (a ledger ingest, another request);
        ``quantity = stock_levels.quantity + delta`` cannot.
        """
        now = datetime.now(timezone.utc)
        if self.session.bind.dialect.name == "postgresql":
            from sqlalchemy.dialects.postgresql import insert as dialect_insert
        else:
            from sqlalchemy.dialects.sqlite import insert as dialect_insert  # type: ignore[assignment]
        stmt = dialect_insert(StockLevel).values(
            item_id=item_id, location_id=location_id, quantity=delta, last_event_at=now,
        )
        stmt = stmt.on_conflict_do_update(
            index_elements=[StockLevel.item_id, StockLevel.location_id],
            set_={"quantity": StockLevel.quantity + stmt.excluded.quantity, "last_event_at": now},
        ).returning(StockLevel.id)
        await self.session.flush()
        sid = (await self.session.execute(stmt)).scalar_one()
        sl = (await self.session.execute(
            select(StockLevel).where(StockLevel.id == sid).execution_options(populate_existing=True)
        )).scalar_one()
        return sl

    async def set_quantity(self, item_id: int, location_id: int, quantity: Decimal) -> StockLevel:
        """Set a balance to an absolute count (an adjustment). Call lock_item first."""
        sl = await self.get_by_item_location(item_id, location_id)
        if sl is None:
            return await self.upsert(item_id, location_id, quantity)
        sl.quantity = quantity
        sl.last_event_at = datetime.now(timezone.utc)
        await self.session.flush()
        return sl

    async def list_by_item(self, item_id: int) -> list[StockLevel]:
        """All StockLevel rows for an item, with location eagerly loaded."""
        result = await self.session.execute(
            select(StockLevel)
            .where(StockLevel.item_id == item_id)
            .options(selectinload(StockLevel.location))
        )
        return list(result.scalars().all())

    async def get_total_for_item(self, item_id: int) -> Decimal:
        result = await self.session.execute(
            select(func.coalesce(func.sum(StockLevel.quantity), 0))
            .where(StockLevel.item_id == item_id)
        )
        return Decimal(str(result.scalar_one()))

    async def get_totals_for_items(self, item_ids: list[int]) -> dict[int, Decimal]:
        """Batch fetch stock totals for multiple items — single SQL query, no N+1."""
        if not item_ids:
            return {}
        result = await self.session.execute(
            select(StockLevel.item_id, func.sum(StockLevel.quantity).label("total"))
            .where(StockLevel.item_id.in_(item_ids))
            .group_by(StockLevel.item_id)
        )
        rows = result.all()
        totals: dict[int, Decimal] = {row.item_id: Decimal(str(row.total)) for row in rows}
        # items with no stock rows → 0
        for iid in item_ids:
            totals.setdefault(iid, Decimal("0"))
        return totals

    async def get_item_counts_for_locations(self, location_ids: list[int]) -> dict[int, int]:
        """Batch fetch total item quantities per location — single SQL query, no N+1."""
        if not location_ids:
            return {}
        result = await self.session.execute(
            select(StockLevel.location_id, func.sum(StockLevel.quantity).label("total"))
            .where(StockLevel.location_id.in_(location_ids))
            .group_by(StockLevel.location_id)
        )
        rows = result.all()
        counts: dict[int, int] = {row.location_id: int(row.total) for row in rows}
        for lid in location_ids:
            counts.setdefault(lid, 0)
        return counts

    async def get_by_location(self, location_id: int) -> list[StockLevel]:
        result = await self.session.execute(
            select(StockLevel)
            .where(StockLevel.location_id == location_id)
            .options(joinedload(StockLevel.item))
        )
        return list(result.scalars().unique().all())


class AlertRepository(BaseRepository[Alert]):
    """Alert queries: active alerts and counts, owner-scoped by joining to the item."""

    def __init__(self, session: AsyncSession) -> None:
        super().__init__(Alert, session)

    async def get_active_alerts(self, skip: int = 0, limit: int = 50, owner_id: int | None = None) -> list[Alert]:
        q = select(Alert).where(Alert.is_resolved == False)  # noqa: E712
        f = owner_filter(Item.owner_id, owner_id)
        if f is not None:
            q = q.join(Item, Alert.item_id == Item.id).where(f)
        q = q.order_by(Alert.created_at.desc()).offset(skip).limit(limit)
        result = await self.session.execute(q)
        return list(result.scalars().all())

    async def count_active(self, owner_id: int | None = None) -> int:
        q = select(func.count()).select_from(Alert).where(Alert.is_resolved == False)  # noqa: E712
        f = owner_filter(Item.owner_id, owner_id)
        if f is not None:
            q = q.join(Item, Alert.item_id == Item.id).where(f)
        result = await self.session.execute(q)
        return result.scalar_one()

    async def count_active_at(self, at: datetime, owner_id: int | None = None) -> int | None:
        """How many alerts were open at ``at``, from created_at and resolved_at.

        An alert was open at ``at`` if it had been created by then and was not
        yet resolved. Returns None when that cannot be known: an alert created
        by then that is marked resolved but has no resolved_at.
        """
        f = owner_filter(Item.owner_id, owner_id)

        def scoped(q):
            if f is not None:
                q = q.join(Item, Alert.item_id == Item.id).where(f)
            return q

        unknown = scoped(select(func.count()).select_from(Alert).where(
            Alert.created_at <= at,
            Alert.is_resolved == True,  # noqa: E712
            Alert.resolved_at.is_(None),
        ))
        if (await self.session.execute(unknown)).scalar_one():
            return None

        open_then = scoped(select(func.count()).select_from(Alert).where(
            Alert.created_at <= at,
            (Alert.is_resolved == False) | (Alert.resolved_at > at),  # noqa: E712
        ))
        return (await self.session.execute(open_then)).scalar_one()

    async def get_for_item(self, item_id: int) -> list[Alert]:
        result = await self.session.execute(
            select(Alert)
            .where(Alert.item_id == item_id, Alert.is_resolved == False)  # noqa: E712
            .order_by(Alert.created_at.desc())
        )
        return list(result.scalars().all())
