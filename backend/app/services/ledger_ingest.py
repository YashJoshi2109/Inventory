"""Ledger -> cloud: apply the rows phones and laptops push to Postgres stock.

The cloud app is one device among several (manual section 1). Since migration
017 it publishes its own writes to the relay; this module is the other half:
it reads the rows the OTHER devices published and applies them to the cloud's
inventory, so a shelf move scanned on a phone in the basement shows up on the
cloud's Inventory page as a transfer.

Rules, each with a test in tests/test_ledger_ingest.py:

* **Exactly once.** Every inventory event the ingester writes carries the
  ledger row's own envelope (``device_id``/``seq``/``event_id``, migration
  013), and ``inventory_events.event_id`` is unique, so a row can never be
  applied twice, whoever retries. ``ledger_ingest`` records what was done with
  each row, keyed by the same event_id. Runs are serialised by a transaction
  advisory lock, so two Cloud Run instances ingesting at once take turns.
* **No echo.** Everything is written with ``ledger.ingesting = on`` and with
  ``source = 'ledger'``; the outbox triggers (migration 018) enqueue neither,
  so a device's row never returns to the relay dressed as a cloud row. Only the
  resulting stock snapshot is published: it says what the cloud now holds.
* **Never guess.** The decisions are pure functions in ledger_mapping.py.
  Anything they cannot decide -- an unknown item or shelf, several shelves to
  choose from, too little stock, two devices disagreeing inside the ambiguity
  window -- is held on the review list. Resolving a conflict appends ``void``
  correction rows from the cloud device, so every device converges on the same
  answer.
* **Off by default.** The admin switch (``ledger_settings``) chooses off,
  dry run or on; ``LEDGER_INGEST_ENABLED=force-off`` overrides it. A dry run
  does all of the work inside a savepoint, reports it and rolls it back.
"""
from __future__ import annotations

import json
import logging
from dataclasses import asdict, dataclass, field
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from enum import StrEnum
from typing import Any, Mapping

from sqlalchemy import delete, select, text, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.core.ledger_envelope import format_event_id, parse_event_id
from app.models.item import Category, Item, ItemBarcode
from app.models.ledger import (
    LedgerIngest,
    LedgerLocationMap,
    LedgerReversal,
    LedgerReview,
    LedgerRow,
    LedgerSetting,
)
from app.models.location import Location, LocationBarcode
from app.models.transaction import AuditLog, InventoryEvent
from app.models.user import User
from app.repositories.transaction_repo import StockLevelRepository
from app.services import ledger_publisher as pub
from app.services.ledger_mapping import (
    Applied,
    Claim,
    Hold,
    HoldKind,
    Intent,
    Kind,
    Move,
    NoOp,
    OpenCheckout,
    Skip,
    Verb,
    apply_context,
    classify_item_row,
    classify_log_row,
    find_rivals,
    outcome_of,
    plan_amend,
    plan_move,
    plan_reversal,
)
from app.services.ledger_view import voided_ids

log = logging.getLogger(__name__)

# pg_advisory_xact_lock key ("LING"): one ingest at a time, across instances.
INGEST_LOCK = 0x4C494E47
LEDGER_SOURCE = pub.LEDGER_SOURCE_PREFIX
RESOLUTION_SOURCE = f"{pub.LEDGER_SOURCE_PREFIX}-resolution"
# Most rows held for an unknown item or shelf retried per run.
RETRY_BATCH = 200
# Most "would change" lines a dry-run report keeps.
MAX_CHANGES_REPORTED = 200
MAX_ERRORS_REPORTED = 20
# inventory_events envelope widths (migration 013).
PG_DEVICE_ID_MAX = 32
PG_EVENT_ID_MAX = 64
# Hold kinds a later run may settle by itself: the item or the shelf appears.
AUTO_RETRY_KINDS = (HoldKind.UNKNOWN_ITEM.value, HoldKind.UNKNOWN_LOCATION.value, HoldKind.FUTURE_DATED.value)
WAITING_FOR_TARGET = "waiting for the row it corrects to arrive"
# Rows dated further ahead than this are set aside by status on every device
# (ledger/docs/ROW_SHAPES.md, "Not in the ledger"); the ingester holds them.
FUTURE_ROW_SLACK = timedelta(minutes=5)

KEY_MODE = "ingest_mode"
KEY_CURSOR = "ingest_cursor"
KEY_LAST_RUN = "ingest_last_run"
KEY_LAST_DRY_RUN = "ingest_last_dry_run"
KEY_CLOUD_CHECKED = "ingest_cloud_checked"


class Mode(StrEnum):
    OFF = "off"
    DRY_RUN = "dry_run"
    ON = "on"


FORCE_OFF = "force-off"
ENV_DEFAULTS = {"false": Mode.OFF, "dry_run": Mode.DRY_RUN, "true": Mode.ON, FORCE_OFF: Mode.OFF}


class IngestForcedOff(Exception):
    """The deployment's LEDGER_INGEST_ENABLED=force-off keeps ingest off."""


class HistoryChoiceRequired(Exception):
    """Switching On with rows waiting needs the admin to say whether to apply them."""


class ReviewError(Exception):
    """A review action that cannot be carried out as asked. The message says why."""


def env_setting() -> str:
    value = (settings.LEDGER_INGEST_ENABLED or "false").strip().lower()
    if value not in ENV_DEFAULTS:
        raise ValueError(f"LEDGER_INGEST_ENABLED={value!r}; expected one of {sorted(ENV_DEFAULTS)}")
    return value


# -- settings ---------------------------------------------------------------------

async def _get(session: AsyncSession, key: str) -> LedgerSetting | None:
    return (await session.execute(select(LedgerSetting).where(LedgerSetting.key == key))).scalar_one_or_none()


async def _put(session: AsyncSession, key: str, value: Any, user_id: int | None = None) -> None:
    now = datetime.now(timezone.utc)
    body = json.dumps(value, sort_keys=True, default=str)
    await session.execute(
        pg_insert(LedgerSetting).values(key=key, value=body, changed_by=user_id, changed_at=now)
        .on_conflict_do_update(index_elements=["key"],
                               set_={"value": body, "changed_by": user_id, "changed_at": now})
    )


@dataclass
class IngestState:
    mode: Mode
    forced_off: bool
    env_default: str
    changed_by: str | None
    changed_at: datetime | None
    last_run: dict[str, Any] | None
    last_dry_run: dict[str, Any] | None
    open_reviews: int
    held_rows: int
    # False until two-way sync has first been switched on (no cursor yet).
    started: bool
    # Device rows recorded before that, which the first enable may include or skip.
    history_rows: int

    @property
    def enabled(self) -> bool:
        return self.mode is Mode.ON


async def ingest_state(session: AsyncSession) -> IngestState:
    env = env_setting()
    stored = await _get(session, KEY_MODE)
    mode = Mode(json.loads(stored.value)["mode"]) if stored else ENV_DEFAULTS[env]
    if env == FORCE_OFF:
        mode = Mode.OFF
    who = None
    if stored is not None and stored.changed_by is not None:
        who = (await session.execute(select(User.username).where(User.id == stored.changed_by))).scalar_one_or_none()
    last = await _get(session, KEY_LAST_RUN)
    dry = await _get(session, KEY_LAST_DRY_RUN)
    counts = (await session.execute(text("""
        SELECT (SELECT count(*) FROM ledger_review WHERE status = 'open'),
               (SELECT count(*) FROM ledger_ingest WHERE outcome = 'held')
    """))).one()
    started = await _cursor(session) is not None
    # Rows the next switch to On would have to decide about.
    history = 0 if mode is Mode.ON or await pub.cloud_device(session) is None else await pending_rows(session)
    return IngestState(
        mode=mode, forced_off=env == FORCE_OFF, env_default=env,
        changed_by=who, changed_at=stored.changed_at if stored else None,
        last_run=json.loads(last.value) if last else None,
        last_dry_run=json.loads(dry.value) if dry else None,
        open_reviews=counts[0], held_rows=counts[1], started=started, history_rows=history,
    )


async def set_mode(session: AsyncSession, mode: Mode, user: User, *,
                   include_history: bool | None = None) -> IngestState:
    """The admin switch. Every change is written to the audit log with before and after.

    Whenever it is switched On from Off or Dry run while device rows are
    waiting (all of them before the first time; those pushed while it was off
    after that), the admin must choose: ``include_history`` True applies them,
    False skips them and starts from the next row. Asked for nothing, it
    refuses rather than apply a backlog nobody chose to apply.
    """
    before = await ingest_state(session)
    if before.forced_off and mode is not Mode.OFF:
        raise IngestForcedOff("LEDGER_INGEST_ENABLED=force-off on this deployment keeps ledger ingest off")
    cloud = await pub.cloud_device(session)
    turning_on = mode is Mode.ON and before.mode is not Mode.ON and cloud is not None
    if turning_on and cloud is not None:
        waiting = await pending_rows(session)
        if waiting and include_history is None:
            raise HistoryChoiceRequired(
                f"{waiting} scan(s) are waiting in the relay; choose whether to apply them (include_history)")
        if not include_history:
            await _put(session, KEY_CURSOR, {"relay_id": await _relay_head(session, cloud.device_id)}, user.id)
        elif not before.started:
            await _put(session, KEY_CURSOR, {"relay_id": 0}, user.id)
    await _put(session, KEY_MODE, {"mode": mode.value}, user.id)
    session.add(AuditLog(
        actor_id=user.id, actor_username=user.username, action="ledger.ingest_mode",
        resource_type="ledger_settings", resource_id=KEY_MODE,
        before_snapshot=json.dumps({"mode": before.mode.value}),
        after_snapshot=json.dumps({"mode": mode.value, "include_history": bool(include_history)}
                                  if turning_on else {"mode": mode.value}),
    ))
    await session.flush()
    log.info("ledger ingest mode %s -> %s by user %s", before.mode.value, mode.value, user.id)
    return await ingest_state(session)


# -- the report -------------------------------------------------------------------

@dataclass
class IngestReport:
    dry_run: bool
    started_at: str
    finished_at: str = ""
    rows_seen: int = 0
    # Device rows past the cursor when the run started (a dry run reads them all).
    rows_total: int = 0
    applied: int = 0
    noop: int = 0
    held: int = 0
    skipped: int = 0
    reversed: int = 0
    voided: int = 0
    waiting: int = 0
    items_created: int = 0
    items_revised: int = 0
    reviews_opened: int = 0
    retried: int = 0
    cursor: int = 0
    errors: list[str] = field(default_factory=list)
    changes: list[str] = field(default_factory=list)

    def note(self, line: str) -> None:
        if len(self.changes) < MAX_CHANGES_REPORTED:
            self.changes.append(line)

    def as_dict(self) -> dict[str, Any]:
        return asdict(self)


# -- facts the decisions need -------------------------------------------------------

@dataclass(frozen=True)
class RowRef:
    """The relay row being handled."""
    relay_id: int
    event_id: str
    device_id: str
    kind: str


@dataclass(frozen=True)
class Chain:
    """A scan and the corrections applied on top of it, as one move (``_Ingester.chain``)."""
    net: Applied
    item_id: int
    # False when an amend took the units back off the shelf the scan put them on.
    placed: bool
    # inventory_events.id of its newest event, to undo several chains newest first.
    last_event_pk: int


class _Ingester:
    def __init__(self, session: AsyncSession, cloud: str, report: IngestReport):
        self.s = session
        self.cloud = cloud
        self.report = report
        self.window = settings.LEDGER_AMBIGUITY_SECONDS
        self._locations: dict[str, int] | None = None
        self._codes: dict[int, str] = {}
        self.stock = StockLevelRepository(session)

    # -- lookups --

    async def locations(self) -> dict[str, int]:
        """Ledger location code (and printed label) -> real cloud location id."""
        if self._locations is None:
            mapping = {lid: code for lid, code in (await self.s.execute(
                select(LedgerLocationMap.location_id, LedgerLocationMap.ledger_code))).all()}
            out: dict[str, int] = {}
            rows = (await self.s.execute(
                select(Location.id, Location.code)
                .where(Location.owner_id.is_(None), Location.is_active.is_(True))
            )).all()
            for lid, code in rows:
                default = pub.ledger_location_code(code)
                published = mapping.get(lid) or default
                self._codes[lid] = published
                for key in {published, default, (code or "").strip().upper()}:
                    if key:
                        out.setdefault(key, lid)
            for lid, value in (await self.s.execute(
                select(LocationBarcode.location_id, LocationBarcode.barcode_value)
                .where(LocationBarcode.location_id.in_([r[0] for r in rows] or [0]))
            )).all():
                v = (value or "").strip().upper()
                if v:
                    out.setdefault(v, lid)
            self._locations = out
        return self._locations

    async def location(self, code: str) -> int | None:
        if not code:
            return None
        return (await self.locations()).get(code.strip().upper())

    def code_of(self, location_id: int | None) -> str:
        return self._codes.get(location_id or 0, "")

    async def item(self, value: str) -> Item | None:
        """The real cloud item a scanned value names: its ledger id, a barcode, or the GTIN in any length."""
        v = (value or "").strip().upper()
        if not v:
            return None
        found = (await self.s.execute(
            select(Item).where(Item.ledger_item_id == v, Item.owner_id.is_(None)))).scalar_one_or_none()
        if found is not None:
            return found
        found = (await self.s.execute(
            select(Item).join(ItemBarcode, ItemBarcode.item_id == Item.id)
            .where(text("upper(item_barcodes.barcode_value) = :v").bindparams(v=v), Item.owner_id.is_(None))
        )).scalars().first()
        if found is not None:
            return found
        g = pub.gtin14(v)
        if g is None:
            return None
        for item, code in (await self.s.execute(
            select(Item, ItemBarcode.barcode_value).join(ItemBarcode, ItemBarcode.item_id == Item.id)
            .where(Item.owner_id.is_(None), text("item_barcodes.barcode_value ~ '^[0-9]{8,14}$'"))
        )).all():
            if pub.gtin14(code) == g:
                return item
        return None

    async def stock_of(self, item_id: int) -> dict[int, Decimal]:
        """The item's balances, locked in the order every writer locks them (StockLevelRepository.lock_item)."""
        return await self.stock.lock_item(item_id)

    async def returned_of(self, checkout_event_id: str) -> Decimal:
        """Units the applied returns of one check-out have brought back so far."""
        return Decimal((await self.s.execute(text("""
            SELECT coalesce(sum(quantity), 0) FROM ledger_ingest
             WHERE returns_event_id = :e AND outcome = 'applied'"""), {"e": checkout_event_id})).scalar_one())

    async def open_checkout(self, item_id: int) -> OpenCheckout | None:
        """The item's latest check-out (a stock-out with a borrower) with units still out, not undone.

        ``quantity`` is what is still out: a check-out of 2 with one unit
        returned stays open for the other.
        """
        row = (await self.s.execute(text("""
            SELECT e.event_id, e.from_location_id, e.quantity - coalesce(
                     (SELECT sum(g.quantity) FROM ledger_ingest g
                       WHERE g.returns_event_id = e.event_id AND g.outcome = 'applied'), 0) AS still_out
              FROM inventory_events e
             WHERE e.item_id = :i AND e.event_kind = 'STOCK_OUT' AND e.borrower IS NOT NULL
               AND NOT EXISTS (SELECT 1 FROM ledger_reversals r WHERE r.target_event_id = e.event_id)
             ORDER BY e.id DESC"""), {"i": item_id})).all()
        for event_id, loc, still_out in row:
            if Decimal(still_out) > 0:
                return OpenCheckout(event_id, loc, Decimal(still_out))
        return None

    async def is_undone(self, target: str) -> bool:
        return (await self.s.execute(select(LedgerReversal.target_event_id).where(
            LedgerReversal.target_event_id == target))).scalar_one_or_none() is not None

    async def claim_reversal(self, target: str, by: str) -> bool:
        """Mark ``target`` undone by ``by``; False when something already undid it."""
        got = (await self.s.execute(
            pg_insert(LedgerReversal).values(target_event_id=target, reversal_event_id=by)
            .on_conflict_do_nothing(index_elements=["target_event_id"])
            .returning(LedgerReversal.target_event_id))).scalar_one_or_none()
        return got is not None

    async def record(self, ref: RowRef, outcome: str, reason: str = "", *, intent: Intent | None = None,
                     item_id: int | None = None, location_id: int | None = None,
                     from_location_id: int | None = None, pg_event_id: str | None = None,
                     review_id: int | None = None, target: str | None = None,
                     quantity: Decimal | None = None, returns: str | None = None) -> None:
        values = dict(
            event_id=ref.event_id, relay_id=ref.relay_id, device_id=ref.device_id, kind=ref.kind,
            outcome=outcome, reason=reason[:2000], item_id=item_id, location_id=location_id,
            from_location_id=from_location_id, pg_event_id=pg_event_id, review_id=review_id,
            target_event_id=target or (intent.target if intent and intent.target else None),
            occurred_at=intent.at if intent else None,
            command=intent.verb.value if intent else "",
            returns_event_id=returns,
            location_code=intent.location if intent else "",
            actor=(intent.user if intent else "")[:100],
            quantity=quantity if quantity is not None else (intent.quantity if intent else None),
            processed_at=datetime.now(timezone.utc),
        )
        update_cols = {k: v for k, v in values.items() if k != "event_id"}
        await self.s.execute(pg_insert(LedgerIngest).values(**values)
                             .on_conflict_do_update(index_elements=["event_id"], set_=update_cols))
        counter = {"applied": "applied", "noop": "noop", "skipped": "skipped", "reversed": "reversed",
                   "voided": "voided"}.get(outcome)
        if counter:
            setattr(self.report, counter, getattr(self.report, counter) + 1)
        elif outcome == "held":
            if review_id is None:
                self.report.waiting += 1
            else:
                self.report.held += 1

    async def open_review(self, kind: str, item_id: int | None, event_ids: list[str], detail: str) -> int:
        review = LedgerReview(kind=kind, item_id=item_id, event_ids=json.dumps(event_ids), detail=detail[:2000])
        self.s.add(review)
        await self.s.flush()
        self.report.reviews_opened += 1
        self.report.note(f"needs review ({kind}): {', '.join(event_ids)} -- {detail}")
        log.info("ledger review %s opened: kind=%s events=%s", review.id, kind, event_ids)
        return review.id

    async def hold(self, ref: RowRef, intent: Intent | None, h: Hold, item_id: int | None = None) -> None:
        """Hold a row for review. Held again for the same reason, it keeps its open review."""
        prev = await self.target_record(ref.event_id)
        old = prev.review_id if prev is not None and prev.outcome == "held" else None
        review = await self.s.get(LedgerReview, old) if old is not None else None
        if review is not None and review.status == "open" and review.kind == h.kind.value:
            review.detail = h.reason[:2000]
            rid = review.id
        else:
            rid = await self.open_review(h.kind.value, item_id, [ref.event_id], h.reason)
        await self.record(ref, "held", h.reason, intent=intent, item_id=item_id, review_id=rid)
        if old is not None and old != rid:
            await self.close_if_settled(old, f"{ref.event_id} is now held as {h.kind.value}")

    # -- writing --

    async def write(self, move: Move, item: Item, *, event_id: str, device_id: str, seq: int,
                    at: datetime, user: str, source: str, note: str) -> InventoryEvent:
        ev = InventoryEvent(
            event_kind=move.kind.value, item_id=item.id,
            from_location_id=move.from_location, to_location_id=move.to_location,
            quantity=move.quantity, unit_cost_snapshot=item.unit_cost,
            borrower=move.borrower, notes=note[:2000], actor_id=None, source=source,
            device_id=device_id, seq=seq, event_id=event_id, occurred_at=at,
            requires_override=False,
        )
        self.s.add(ev)
        if not move.records_only:
            if move.from_location is not None:
                await self.stock.upsert(item.id, move.from_location, -move.quantity)
            if move.to_location is not None:
                await self.stock.upsert(item.id, move.to_location, move.quantity)
        await self.s.flush()
        where = " -> ".join(c for c in (self.code_of(move.from_location), self.code_of(move.to_location)) if c)
        self.report.note(f"{event_id}: {move.kind.value} {pub.qty(move.quantity)} x {item.sku} {where}".rstrip())
        return ev

    # -- claims for the ambiguity window --

    async def claims_near(self, item_id: int, at: datetime) -> list[Claim]:
        lo, hi = at - timedelta(seconds=self.window), at + timedelta(seconds=self.window)
        out: list[Claim] = []
        for eid, dev, when, cmd, loc, actor in (await self.s.execute(
            select(LedgerIngest.event_id, LedgerIngest.device_id, LedgerIngest.occurred_at,
                   LedgerIngest.command, LedgerIngest.location_code, LedgerIngest.actor)
            .where(LedgerIngest.item_id == item_id, LedgerIngest.occurred_at.between(lo, hi),
                   LedgerIngest.outcome.in_(("applied", "noop", "held")), LedgerIngest.command != "")
        )).all():
            oc = outcome_of(cmd, loc, actor)
            if oc is not None and when is not None:
                out.append(Claim(eid, dev, when, oc))
        for eid, when, row_json in (await self.s.execute(text("""
            SELECT e.event_id, e.occurred_at, o.row_json FROM inventory_events e
              JOIN ledger_outbox o ON o.source = 'event' AND o.source_id = e.id AND o.kind = 'log'
             WHERE e.item_id = :i AND e.device_id = :cloud AND e.occurred_at BETWEEN :lo AND :hi
        """), {"i": item_id, "cloud": self.cloud, "lo": lo, "hi": hi})).all():
            row = json.loads(row_json)
            oc = outcome_of(row.get("command_context", ""), row.get("location_context", ""), row.get("user", ""))
            if oc is not None:
                out.append(Claim(eid, self.cloud, when, oc))
        return out

    async def review_of(self, event_ids: list[str]) -> LedgerReview | None:
        """An open conflict review that already holds any of these events."""
        for review in (await self.s.execute(
            select(LedgerReview).where(LedgerReview.status == "open", LedgerReview.kind == HoldKind.CONFLICT.value)
        )).scalars():
            if set(json.loads(review.event_ids)) & set(event_ids):
                return review
        return None

    async def conflict(self, ref: RowRef, intent: Intent, item: Item, rivals: list[Claim]) -> None:
        ids = [ref.event_id] + [r.event_id for r in rivals]
        detail = (f"{intent.verb.value} {intent.location or ''} by {intent.user or '?'} on {ref.device_id} "
                  f"against " + "; ".join(f"{r.outcome[0]} {r.outcome[1]} on {r.device_id}" for r in rivals)
                  + f" within {self.window} s")
        existing = await self.review_of(ids)
        if existing is not None:
            merged = list(dict.fromkeys(json.loads(existing.event_ids) + ids))
            existing.event_ids = json.dumps(merged)
            rid = existing.id
        else:
            rid = await self.open_review(HoldKind.CONFLICT.value, item.id, ids, detail)
        await self.record(ref, "held", detail, intent=intent, item_id=item.id, review_id=rid)
        # An applied rival stays applied, and is now part of the review.
        await self.s.execute(update(LedgerIngest).where(
            LedgerIngest.event_id.in_([r.event_id for r in rivals]), LedgerIngest.review_id.is_(None),
        ).values(review_id=rid))

    async def settle_conflicts(self, item_id: int, at: datetime, by: str) -> None:
        """A later, unambiguous claim settles an item's open conflict, as it does in core/status.ts."""
        for review in (await self.s.execute(select(LedgerReview).where(
            LedgerReview.status == "open", LedgerReview.kind == HoldKind.CONFLICT.value,
            LedgerReview.item_id == item_id,
        ))).scalars().all():
            latest = (await self.s.execute(select(LedgerIngest.occurred_at).where(
                LedgerIngest.event_id.in_(json.loads(review.event_ids))).order_by(
                LedgerIngest.occurred_at.desc()).limit(1))).scalar_one_or_none()
            if latest is not None and (at - latest).total_seconds() > self.window:
                await self.s.execute(update(LedgerIngest).where(
                    LedgerIngest.review_id == review.id, LedgerIngest.outcome == "held",
                ).values(outcome="skipped", reason=f"settled by the later event {by}"))
                review.status = "resolved"
                review.resolved_at = datetime.now(timezone.utc)
                review.resolution = json.dumps({"settled_by": by})
                self.report.note(f"conflict {review.id} settled by the later event {by}")

    # -- one row --

    def from_the_future(self, intent: Intent) -> Hold | None:
        """A row dated after now (a clock running ahead): held, as status sets it aside on every device."""
        if intent.at > datetime.now(timezone.utc) + FUTURE_ROW_SLACK:
            return Hold(HoldKind.FUTURE_DATED,
                        f"dated {pub.utc(intent.at)}, after now: a clock running ahead; retried as time passes")
        return None

    async def handle(self, ref: RowRef, row: Mapping[str, str]) -> None:
        if ref.kind == "items":
            intent = classify_item_row(row, ref.device_id)
            if isinstance(intent, Hold):
                await self.hold(ref, None, intent)
                return
            future = self.from_the_future(intent)
            if future is not None:
                await self.hold(ref, intent, future)
                return
            await self.item_row(ref, intent)
            return
        parsed = classify_log_row(row)
        if isinstance(parsed, Skip):
            await self.record(ref, "skipped", parsed.reason)
            return
        if isinstance(parsed, Hold):
            await self.hold(ref, None, parsed)
            return
        future = self.from_the_future(parsed)
        if future is not None:
            await self.hold(ref, parsed, future)
            return
        if parsed.verb is Verb.VOID:
            await self.void(ref, parsed)
        elif parsed.verb is Verb.AMEND:
            await self.amend(ref, parsed)
        elif parsed.verb is Verb.CONFIRM:
            await self.confirm(ref, parsed)
        else:
            await self.scan(ref, parsed)
        await self.corrections_waiting_for(ref)

    async def corrections_waiting_for(self, ref: RowRef) -> None:
        """A void, amend or confirmation that arrived before this row is handled now."""
        for eid, relay_id, device, kind in (await self.s.execute(
            select(LedgerIngest.event_id, LedgerIngest.relay_id, LedgerIngest.device_id, LedgerIngest.kind)
            .where(LedgerIngest.target_event_id == ref.event_id, LedgerIngest.outcome == "held",
                   LedgerIngest.review_id.is_(None))
        )).all():
            raw = (await self.s.execute(select(LedgerRow.row_json).where(LedgerRow.id == relay_id))).scalar_one()
            await self.handle(RowRef(relay_id, eid, device, kind), json.loads(raw))

    def envelope(self, ref: RowRef, row_seq: str = "") -> tuple[str, int] | Hold:
        if len(ref.device_id) > PG_DEVICE_ID_MAX or len(ref.event_id) > PG_EVENT_ID_MAX:
            return Hold(HoldKind.MALFORMED, "the device or event id is longer than the cloud's envelope holds")
        parsed = parse_event_id(ref.event_id)
        if parsed is not None and parsed.device_id == ref.device_id:
            return ref.device_id, parsed.seq
        if row_seq.isdigit():
            return ref.device_id, int(row_seq)
        return Hold(HoldKind.MALFORMED, f"{ref.event_id} carries no sequence number")

    async def scan(self, ref: RowRef, intent: Intent, *, check_conflicts: bool = True) -> None:
        """A placement, check-out, return, count or missing, written under the row's own id."""
        item = await self.item(intent.value)
        if item is None:
            await self.hold(ref, intent, Hold(HoldKind.UNKNOWN_ITEM,
                                              f"{intent.value} names no item in the cloud's real inventory"))
            return
        if not item.is_active:
            await self.hold(ref, intent, Hold(HoldKind.RETIRED_ITEM, f"{item.sku} is retired in the cloud"), item.id)
            return
        loc = await self.location(intent.location) if intent.location else None
        if intent.location and loc is None:
            await self.hold(ref, intent, Hold(HoldKind.UNKNOWN_LOCATION,
                                              f"{intent.location} is no cloud location and no shelf ruling names it"),
                            item.id)
            return
        claim_oc = outcome_of(intent.verb.value, intent.location, intent.user)
        if check_conflicts and claim_oc is not None:
            rivals = find_rivals(Claim(ref.event_id, ref.device_id, intent.at, claim_oc),
                                 await self.claims_near(item.id, intent.at), self.window)
            if rivals:
                await self.conflict(ref, intent, item, rivals)
                return
        loan = await self.open_checkout(item.id) if intent.verb in (Verb.RETURN, Verb.PLACE) else None
        plan = plan_move(intent.verb, intent.quantity, await self.stock_of(item.id), loc, loan, intent.user)
        if isinstance(plan, Hold):
            await self.hold(ref, intent, plan, item.id)
            return
        if isinstance(plan, NoOp):
            await self.record(ref, "noop", plan.reason, intent=intent, item_id=item.id, location_id=loc)
            await self.settle_conflicts(item.id, intent.at, ref.event_id)
            return
        env = self.envelope(ref)
        if isinstance(env, Hold):
            await self.hold(ref, intent, env, item.id)
            return
        await self.write(plan, item, event_id=ref.event_id, device_id=env[0], seq=env[1], at=intent.at,
                         user=intent.user, source=LEDGER_SOURCE,
                         note=f"from ledger device {ref.device_id}: {intent.verb.value} by {intent.user or 'unknown'}")
        await self.record(ref, "applied", f"{plan.kind.value} {pub.qty(plan.quantity)}", intent=intent,
                          item_id=item.id, location_id=plan.to_location, from_location_id=plan.from_location,
                          pg_event_id=ref.event_id, quantity=plan.quantity, returns=plan.returns)
        await self.settle_conflicts(item.id, intent.at, ref.event_id)

    async def applied_event(self, event_id: str) -> InventoryEvent | None:
        return (await self.s.execute(select(InventoryEvent).where(InventoryEvent.event_id == event_id))
                ).scalar_one_or_none()

    async def target_record(self, event_id: str) -> LedgerIngest | None:
        return (await self.s.execute(select(LedgerIngest).where(LedgerIngest.event_id == event_id))
                ).scalar_one_or_none()

    async def chain(self, target: str) -> Chain | None:
        """What a scan and the corrections applied on top of it have done to stock, as one move.

        The scan itself when it was applied, or the re-reading that applied it
        (an amend or confirmation of a scan that was held or unplaced), then
        every amend applied since, in order. Each amend moved the same units
        from the shelf the one before it left them on, so the chain is one move
        from its first event's origin to the last amend's shelf; None when
        nothing of it is applied.
        """
        members = (await self.s.execute(
            select(LedgerIngest, InventoryEvent)
            .join(InventoryEvent, InventoryEvent.event_id == LedgerIngest.pg_event_id)
            .where(LedgerIngest.outcome == "applied",
                   (LedgerIngest.event_id == target)
                   | ((LedgerIngest.target_event_id == target)
                      & LedgerIngest.command.notin_((Verb.VOID.value, Verb.RETURN.value))))
            .order_by(InventoryEvent.id)
        )).all()
        if not members:
            return None
        first = members[0][1]
        to = first.to_location_id
        for rec, _ev in members[1:]:
            if rec.command == Verb.AMEND.value:
                to = rec.location_id if rec.location_code else None
        return Chain(Applied(first.event_kind, first.quantity, first.from_location_id, to), first.item_id,
                     placed=to is not None or first.event_kind not in (Kind.STOCK_IN, Kind.TRANSFER),
                     last_event_pk=members[-1][1].id)

    async def void(self, ref: RowRef, intent: Intent) -> None:
        """Bring what a void decides about into line with the corrections rule every device uses.

        core/corrections.ts reads voids newest first: a voided void voids
        nothing, and a row is voided while any void of it still counts. The
        cloud does not track that incrementally; it follows the void (and any
        voids of voids) down to the row whose stock it decides about, computes
        whether every device now treats that row as voided, and undoes it or
        brings it back to match, under this void's own id.
        """
        root = await self.root_of(intent.target)
        if root is None:
            await self.record(ref, "held", WAITING_FOR_TARGET, intent=intent)
            return
        desired = root in await self.voided_now()
        undone = await self.is_undone(root)
        if desired == undone:
            await self.record(ref, "noop", f"{root} is already {'voided' if undone else 'counted'} as every "
                              "device derives it", intent=intent)
            return
        if desired:
            await self.undo(ref, intent, root)
        else:
            await self.redo(ref, intent, root)

    async def root_of(self, target: str) -> str | None:
        """Follow voids of voids down to the row they decide about; None while a link has not arrived."""
        seen: set[str] = set()
        while target not in seen:
            seen.add(target)
            raw = (await self.s.execute(select(LedgerRow.row_json).where(LedgerRow.event_id == target))
                   ).scalar_one_or_none()
            if raw is None:
                return target if await self.applied_event(target) is not None else None
            row = json.loads(raw)
            if row.get("event_type") != "correction" or row.get("command_context") != Verb.VOID.value:
                return target
            target = (row.get("value") or "").strip()
        return None                                  # a cycle of voids decides nothing

    async def voided_now(self) -> set[str]:
        """The rows every device treats as voided: every void in the relay and every one the cloud owes it."""
        rows = [json.loads(r) for (r,) in (await self.s.execute(text("""
            SELECT row_json FROM ledger_rows
             WHERE kind = 'log' AND (row_json::jsonb) ->> 'event_type' = 'correction'"""))).all()]
        for (snap,) in (await self.s.execute(text(
                "SELECT snapshot FROM ledger_outbox WHERE op = 'raw' AND published_at IS NULL"))).all():
            rows.append(json.loads(snap)["row"])
        return voided_ids(rows)

    async def undo(self, ref: RowRef, intent: Intent, root: str) -> None:
        target = await self.target_record(root)
        if target is None:
            cloud_ev = await self.applied_event(root)
            if cloud_ev is None:
                await self.record(ref, "held", WAITING_FOR_TARGET, intent=intent)
                return
            await self.reverse(ref, intent, root, cloud_ev.item_id,
                               Applied(cloud_ev.event_kind, cloud_ev.quantity, cloud_ev.from_location_id,
                                       cloud_ev.to_location_id))
            return
        chain = await self.chain(root)
        if chain is not None:
            if not chain.placed:
                await self.claim_reversal(root, ref.event_id)
                await self.record(ref, "noop", f"{root} was already un-placed by an amend", intent=intent)
            elif await self.reverse(ref, intent, root, chain.item_id, chain.net):
                target.outcome, target.reason = "reversed", f"voided by {ref.event_id}"
            return
        await self.claim_reversal(root, ref.event_id)
        if target.outcome == "held":
            target.outcome, target.reason = "voided", f"voided by {ref.event_id} before it was applied"
            await self.record(ref, "noop", f"{root} had not been applied", intent=intent)
            if target.review_id is not None:
                await self.close_if_settled(target.review_id, f"voided by {ref.event_id}")
            return
        await self.record(ref, "noop", f"{root} was {target.outcome}: nothing to undo", intent=intent)

    async def redo(self, ref: RowRef, intent: Intent, root: str) -> None:
        """``root`` counts again (the void that undid it was voided): take the undo back, under this void's id."""
        undoer = (await self.s.execute(select(LedgerReversal.reversal_event_id).where(
            LedgerReversal.target_event_id == root))).scalar_one()
        target = await self.target_record(root)
        undo_ev = await self.applied_event(undoer)
        if undo_ev is not None and undo_ev.item_id is not None:
            item = (await self.s.execute(select(Item).where(Item.id == undo_ev.item_id))).scalar_one()
            plan = plan_reversal(Applied(undo_ev.event_kind, undo_ev.quantity, undo_ev.from_location_id,
                                         undo_ev.to_location_id), await self.stock_of(item.id))
            if isinstance(plan, Hold):
                await self.hold(ref, intent, plan, item.id)
                return
            if isinstance(plan, Move):
                env = self.envelope(ref)
                if isinstance(env, Hold):
                    await self.hold(ref, intent, env, item.id)
                    return
                await self.write(plan, item, event_id=ref.event_id, device_id=env[0], seq=env[1], at=intent.at,
                                 user=intent.user, source=LEDGER_SOURCE,
                                 note=f"from ledger device {ref.device_id}: {root} counts again")
                await self.record(ref, "applied", f"{root} counts again", intent=intent, item_id=item.id,
                                  pg_event_id=ref.event_id, quantity=plan.quantity)
            else:
                await self.record(ref, "noop", f"{root} counts again; its undo moved nothing", intent=intent)
        await self.s.execute(delete(LedgerReversal).where(LedgerReversal.target_event_id == root))
        why = f"counts again: {ref.event_id} voided the void that undid it"
        if target is None:
            if undo_ev is None:
                await self.record(ref, "noop", why, intent=intent)
            return
        if target.outcome == "reversed":
            target.outcome, target.reason = "applied", why
        elif target.outcome == "voided":
            target.outcome, target.reason, target.review_id = "held", why, None
            raw = (await self.s.execute(select(LedgerRow.row_json).where(LedgerRow.id == target.relay_id))
                   ).scalar_one()
            await self.handle(RowRef(target.relay_id, target.event_id, target.device_id, target.kind), json.loads(raw))
        if undo_ev is None:
            await self.record(ref, "noop", why, intent=intent)

    async def reverse(self, ref: RowRef, intent: Intent, target: str, item_id: int, applied: Applied) -> bool:
        """Undo ``applied`` under the void's id, once: a second void of the same target is a no-op."""
        if await self.is_undone(target):
            await self.record(ref, "noop", f"{target} was already undone", intent=intent, item_id=item_id)
            return False
        item = (await self.s.execute(select(Item).where(Item.id == item_id))).scalar_one()
        back = await self.returned_of(target)
        if back > 0:
            # Returned units are already on a shelf: undoing the check-out
            # puts back only what is still out, never a unit twice.
            if back >= applied.quantity:
                await self.claim_reversal(target, ref.event_id)
                await self.record(ref, "noop", f"every unit of {target} was returned: they are already back",
                                  intent=intent, item_id=item.id)
                return True
            applied = Applied(applied.kind, applied.quantity - back, applied.from_location, applied.to_location)
        plan = plan_reversal(applied, await self.stock_of(item.id))
        if isinstance(plan, Hold):
            await self.hold(ref, intent, plan, item.id)
            return False
        if isinstance(plan, NoOp):
            await self.claim_reversal(target, ref.event_id)
            await self.record(ref, "noop", plan.reason, intent=intent, item_id=item.id)
            return True
        env = self.envelope(ref)
        if isinstance(env, Hold):
            await self.hold(ref, intent, env, item.id)
            return False
        if not await self.claim_reversal(target, ref.event_id):
            await self.record(ref, "noop", f"{target} was already undone", intent=intent, item_id=item.id)
            return False
        await self.write(plan, item, event_id=ref.event_id, device_id=env[0], seq=env[1], at=intent.at,
                         user=intent.user, source=LEDGER_SOURCE,
                         note=f"from ledger device {ref.device_id}: void of {target} by {intent.user or 'admin'}")
        await self.record(ref, "applied", f"reverses {target}", intent=intent, item_id=item.id,
                          location_id=plan.to_location, from_location_id=plan.from_location,
                          pg_event_id=ref.event_id, quantity=plan.quantity)
        return True

    async def amend(self, ref: RowRef, intent: Intent) -> None:
        target = await self.target_record(intent.target)
        if target is None:
            await self.record(ref, "held", WAITING_FOR_TARGET, intent=intent)
            return
        if target.outcome in ("reversed", "voided") or await self.is_undone(intent.target):
            await self.record(ref, "noop", f"{intent.target} was voided: nothing to amend", intent=intent)
            return
        chain = await self.chain(intent.target)
        if chain is not None:
            await self.amend_applied(ref, intent, chain)
            return
        if target.outcome == "held" and target.review_id is not None:
            review = await self.s.get(LedgerReview, target.review_id)
            if review is not None and review.kind == HoldKind.CONFLICT.value:
                # The conflict decides whether the scan applies at all; the
                # amend waits for that and is applied on top of the result.
                await self.record(ref, "held", WAITING_FOR_TARGET, intent=intent)
                return
        if target.outcome in ("held", "skipped"):
            await self.reread(ref, intent, target, f"superseded by amend {ref.event_id}")
            return
        await self.record(ref, "noop", f"{intent.target} was {target.outcome}: nothing to amend", intent=intent)

    async def amend_applied(self, ref: RowRef, intent: Intent, chain: Chain) -> None:
        """Re-point an applied scan, from wherever its last correction left the units."""
        if intent.command and intent.command not in ("place", "count"):
            await self.hold(ref, intent, Hold(HoldKind.UNSUPPORTED,
                                              f"an amend to {intent.command!r} needs a person"), chain.item_id)
            return
        if not chain.placed:
            await self.hold(ref, intent, Hold(HoldKind.UNSUPPORTED,
                                              "re-placing a scan an amend un-placed needs a person"), chain.item_id)
            return
        new_loc = await self.location(intent.location) if intent.location else None
        if intent.location and new_loc is None:
            await self.hold(ref, intent, Hold(HoldKind.UNKNOWN_LOCATION,
                                              f"{intent.location} is no cloud location"), chain.item_id)
            return
        item = (await self.s.execute(select(Item).where(Item.id == chain.item_id))).scalar_one()
        plan = plan_amend(chain.net, new_loc, await self.stock_of(item.id))
        if isinstance(plan, Hold):
            await self.hold(ref, intent, plan, item.id)
            return
        if isinstance(plan, NoOp):
            await self.record(ref, "noop", plan.reason, intent=intent, item_id=item.id)
            return
        env = self.envelope(ref)
        if isinstance(env, Hold):
            await self.hold(ref, intent, env, item.id)
            return
        await self.write(plan, item, event_id=ref.event_id, device_id=env[0], seq=env[1], at=intent.at,
                         user=intent.user, source=LEDGER_SOURCE,
                         note=f"from ledger device {ref.device_id}: amend of {intent.target}")
        await self.record(ref, "applied", f"amends {intent.target}", intent=intent, item_id=item.id,
                          location_id=new_loc, from_location_id=plan.from_location,
                          pg_event_id=ref.event_id, quantity=plan.quantity)

    async def confirm(self, ref: RowRef, intent: Intent) -> None:
        target = await self.target_record(intent.target)
        if target is None:
            await self.record(ref, "held", WAITING_FOR_TARGET, intent=intent)
            return
        if target.outcome == "skipped" and target.command == "":
            await self.reread(ref, intent, target, f"placed by confirmation {ref.event_id}")
            return
        await self.record(ref, "noop", f"{intent.target} was already {target.outcome}", intent=intent)

    async def reread(self, ref: RowRef, intent: Intent, target: LedgerIngest, why: str) -> None:
        """Apply an earlier scan as a correction or confirmation now reads it, under the correction's id."""
        raw = (await self.s.execute(select(LedgerRow.row_json).where(LedgerRow.id == target.relay_id))).scalar_one()
        original: dict[str, str] = json.loads(raw)
        if original.get("event_type") in ("correction", "confirmation", "command", "location", "observation"):
            await self.record(ref, "noop", f"{intent.target} carries no scan to re-read", intent=intent)
            return
        # The corrected scan is applied under the correction's own id: the
        # original keeps its record, and the correction is what moved stock.
        corrected = classify_log_row(apply_context(original, intent))
        if isinstance(corrected, Skip):
            await self.record(ref, "skipped", corrected.reason, intent=intent)
            return
        if isinstance(corrected, Hold):
            await self.hold(ref, intent, corrected)
            return
        held_review = target.review_id if target.outcome == "held" else None
        target.outcome, target.reason = "skipped", why
        await self.scan(ref, Intent(corrected.verb, ref.event_id, ref.device_id, corrected.user, corrected.at,
                                    value=corrected.value, location=corrected.location,
                                    quantity=corrected.quantity, target=intent.target))
        if held_review is not None:
            await self.close_if_settled(held_review, why)

    async def close_if_settled(self, review_id: int, why: str) -> None:
        still = (await self.s.execute(text(
            "SELECT count(*) FROM ledger_ingest WHERE review_id = :r AND outcome = 'held'"),
            {"r": review_id})).scalar_one()
        if still == 0:
            await self.s.execute(update(LedgerReview).where(
                LedgerReview.id == review_id, LedgerReview.status == "open",
            ).values(status="resolved", resolved_at=datetime.now(timezone.utc),
                     resolution=json.dumps({"settled": why})))

    # -- item rows --

    async def category_id(self, name: str) -> int | None:
        n = (name or "").strip()
        if not n:
            return None
        cid = (await self.s.execute(select(Category.id).where(
            Category.name == n, Category.owner_id.is_(None)))).scalar_one_or_none()
        if cid is None:
            cat = Category(name=n)
            self.s.add(cat)
            await self.s.flush()
            cid = cat.id
        return cid

    async def identifiers_owner(self, values: list[str]) -> tuple[Item, str] | None:
        """An existing real item already carrying one of these identifiers, and which."""
        for v in values:
            found = await self.item(v)
            if found is not None:
                return found, v
        return None

    async def item_row(self, ref: RowRef, intent: Intent) -> None:
        row = intent.item
        ids = {k: (row.get(k) or "").strip().upper() for k in ("gtin", "serial_number", "epc")}
        existing = (await self.s.execute(select(Item).where(Item.ledger_item_id == intent.value))).scalar_one_or_none()
        if existing is not None and existing.owner_id is not None:
            await self.hold(ref, intent, Hold(HoldKind.ID_COLLISION, f"{intent.value} is a sandbox item's id"))
            return
        if intent.verb is Verb.ITEM_ADD:
            if existing is not None:
                if existing.ledger_origin == ref.device_id:
                    await self.record(ref, "noop", "already registered", intent=intent, item_id=existing.id)
                else:
                    await self.hold(ref, intent, Hold(
                        HoldKind.ID_COLLISION,
                        f"{intent.value} already names cloud item {existing.sku}, created elsewhere"), existing.id)
                return
            unit_ids = [v for v in (ids["serial_number"], ids["epc"]) if v]
            clash = await self.identifiers_owner(unit_ids + ([ids["gtin"]] if ids["gtin"] else []))
            if clash is not None:
                other, value = clash
                await self.hold(ref, intent, Hold(
                    HoldKind.POSSIBLE_DUPLICATE,
                    f"{value} already identifies cloud item {other.sku}: the same unit, or another one?"), other.id)
                return
            await self.create_item(ref, intent, ids)
            return
        if existing is None:
            await self.hold(ref, intent, Hold(HoldKind.UNKNOWN_ITEM, f"{intent.value} is not a cloud item"))
            return
        await self.revise_item(ref, intent, existing, ids)

    async def create_item(self, ref: RowRef, intent: Intent, ids: dict[str, str]) -> None:
        row = intent.item
        sku = intent.value[:50]
        n = 1
        while (await self.s.execute(select(Item.id).where(Item.sku == sku))).scalar_one_or_none() is not None:
            n += 1
            sku = f"{intent.value[:46]}-{n}"
        item = Item(sku=sku, ledger_item_id=intent.value, ledger_origin=ref.device_id,
                    name=(row.get("description") or intent.value).strip()[:255],
                    category_id=await self.category_id(row.get("category", "")),
                    notes=f"registered offline on ledger device {ref.device_id} by {intent.user or 'unknown'}")
        self.s.add(item)
        await self.s.flush()
        primary = True
        for column, btype in (("gtin", "gtin"), ("serial_number", "code128"), ("epc", "rfid_epc")):
            if ids[column]:
                self.s.add(ItemBarcode(item_id=item.id, barcode_type=btype, barcode_value=ids[column],
                                       is_primary=primary))
                primary = False
        await self.s.flush()
        self.report.items_created += 1
        self.report.note(f"{ref.event_id}: new item {sku} ({item.name}) from {ref.device_id}")
        await self.record(ref, "applied", f"created item {sku}", intent=intent, item_id=item.id)

    async def revise_item(self, ref: RowRef, intent: Intent, item: Item, ids: dict[str, str]) -> None:
        """A device's revise or retire of an item (manual section 2.1: admin-PIN-gated on the device).

        The cloud cannot see the PIN, so it applies one only to an item that
        same device registered; an item created in the cloud, or by another
        device, waits for a cloud admin. A blank column never clears what the
        cloud holds, and a revise never re-activates a retired item: that is a
        cloud admin's decision too.
        """
        row = intent.item
        if item.ledger_origin != ref.device_id:
            await self.hold(ref, intent, Hold(
                HoldKind.FOREIGN_ITEM,
                f"{item.sku} was not registered on {ref.device_id}; a cloud admin decides on this "
                f"{intent.verb.value}"), item.id)
            return
        if intent.verb is Verb.ITEM_RETIRE:
            changed = item.is_active
            item.is_active = False
        else:
            if not item.is_active:
                await self.hold(ref, intent, Hold(HoldKind.RETIRED_ITEM,
                                                  f"{item.sku} is retired; re-activating it is a cloud admin's call"),
                                item.id)
                return
            name = (row.get("description") or "").strip()[:255]
            cid = await self.category_id(row.get("category", "")) if (row.get("category") or "").strip() else None
            changed = (bool(name) and name != item.name) or (cid is not None and cid != item.category_id)
            item.name = name or item.name
            if cid is not None:
                item.category_id = cid
            have = {v.upper() for v in (await self.s.execute(select(ItemBarcode.barcode_value).where(
                ItemBarcode.item_id == item.id))).scalars()}
            for column, btype in (("gtin", "gtin"), ("serial_number", "code128"), ("epc", "rfid_epc")):
                v = ids[column]
                if not v or v in have:
                    continue
                owner = await self.item(v)
                if owner is not None and owner.id != item.id:
                    await self.hold(ref, intent, Hold(HoldKind.POSSIBLE_DUPLICATE,
                                                      f"{v} already identifies cloud item {owner.sku}"), item.id)
                    return
                self.s.add(ItemBarcode(item_id=item.id, barcode_type=btype, barcode_value=v, is_primary=False))
                changed = True
        await self.s.flush()
        if not changed:
            await self.record(ref, "noop", "nothing the cloud holds changed", intent=intent, item_id=item.id)
            return
        self.report.items_revised += 1
        self.report.note(f"{ref.event_id}: {intent.verb.value} {item.sku}")
        await self.record(ref, "applied", f"{intent.verb.value} {item.sku}", intent=intent, item_id=item.id)



# -- a run ------------------------------------------------------------------------------

async def _set_ingesting(session: AsyncSession, on: bool) -> None:
    await session.execute(text("SELECT set_config('ledger.ingesting', :v, true)"), {"v": "on" if on else "off"})


async def _cursor(session: AsyncSession) -> int | None:
    """The last relay row taken, or None before two-way sync was first enabled."""
    got = await _get(session, KEY_CURSOR)
    return int(json.loads(got.value)["relay_id"]) if got else None


async def _relay_head(session: AsyncSession, cloud: str) -> int:
    return int((await session.execute(text(
        "SELECT coalesce(max(id), 0) FROM ledger_rows WHERE device_id <> :d"), {"d": cloud})).scalar_one())


async def pending_rows(session: AsyncSession) -> int:
    """Device rows past the cursor (all of them before the first enable)."""
    cloud = await pub.cloud_device_id(session)
    return int((await session.execute(text(
        "SELECT count(*) FROM ledger_rows WHERE id > :c AND device_id <> :d"),
        {"c": await _cursor(session) or 0, "d": cloud})).scalar_one())


async def has_work(session: AsyncSession) -> bool:
    """Rows from other devices past the cursor, or held rows to retry. Cheap index probes."""
    cloud = await pub.cloud_device_id(session)
    return bool((await session.execute(text("""
        SELECT EXISTS (SELECT 1 FROM ledger_rows WHERE id > :c AND device_id <> :d)
            OR EXISTS (SELECT 1 FROM ledger_ingest g JOIN ledger_review r ON r.id = g.review_id
                        WHERE g.outcome = 'held' AND r.status = 'open' AND r.kind = ANY(:kinds))
    """), {"c": await _cursor(session) or 0, "d": cloud, "kinds": list(AUTO_RETRY_KINDS)})).scalar_one())


# SQLSTATEs that say "try again", not "this row is wrong": serialization
# failure, deadlock, lock not available, statement or lock timeout, and the
# connection-exception class.
TRANSIENT_SQLSTATES = frozenset({"40001", "40P01", "55P03", "57014"})
TRANSIENT_SQLSTATE_CLASSES = ("08",)


class TransientIngestError(Exception):
    """The database asked for a retry. The run stops; the next one takes the same rows."""


def is_transient(exc: BaseException) -> bool:
    if isinstance(exc, DBAPIError):
        if exc.connection_invalidated:
            return True
        code = getattr(exc.orig, "sqlstate", None) or getattr(exc.orig, "pgcode", None) or ""
        return code in TRANSIENT_SQLSTATES or code.startswith(TRANSIENT_SQLSTATE_CLASSES)
    return isinstance(exc, (ConnectionError, TimeoutError))


async def _handle_one(ing: _Ingester, ref: RowRef, raw: str) -> None:
    """One row in a savepoint. Whatever is wrong with the row is held for review with its cause.

    Deliberately broad: this is the boundary that keeps one bad row (a date
    that overflows, unreadable JSON, a value nothing anticipated) from failing
    the run, which would leave the cursor where it is and every later push and
    pull retrying the same row forever. A transient database error is not the
    row's fault: it is raised as TransientIngestError, the run's transaction
    rolls back, and the next run takes the same rows again.
    """
    try:
        async with ing.s.begin_nested():
            row = json.loads(raw)
            if not isinstance(row, dict):
                raise ValueError("the relay row is not a JSON object")
            await ing.handle(ref, row)
    except Exception as exc:  # noqa: BLE001 -- the per-row isolation boundary, see the docstring
        if is_transient(exc):
            log.warning("ledger ingest of %s (relay row %s) hit a transient error; the next run retries: %s",
                        ref.event_id, ref.relay_id, exc)
            raise TransientIngestError(str(exc)) from exc
        log.exception("ledger ingest of %s (relay row %s) failed", ref.event_id, ref.relay_id)
        if len(ing.report.errors) < MAX_ERRORS_REPORTED:
            ing.report.errors.append(f"{ref.event_id}: {type(exc).__name__}: {exc}")
        async with ing.s.begin_nested():
            await ing.hold(ref, None, Hold(HoldKind.MALFORMED, f"could not be applied: {type(exc).__name__}: {exc}"))


async def _run(session: AsyncSession, report: IngestReport, limit: int, *, every_page: bool) -> None:
    cloud = await pub.cloud_device_id(session)
    ing = _Ingester(session, cloud, report)
    # Rows held for an unknown item or shelf, least recently tried first, so
    # every held row gets its turn however many there are.
    retry = (await session.execute(text("""
        SELECT g.relay_id FROM ledger_ingest g JOIN ledger_review r ON r.id = g.review_id
         WHERE g.outcome = 'held' AND r.status = 'open' AND r.kind = ANY(:kinds)
         ORDER BY g.processed_at LIMIT :n
    """), {"kinds": list(AUTO_RETRY_KINDS), "n": RETRY_BATCH})).scalars().all()
    for r in (await session.execute(select(LedgerRow).where(LedgerRow.id.in_(retry)))).scalars().all() if retry else []:
        report.retried += 1
        await _handle_one(ing, RowRef(r.id, r.event_id, r.device_id, r.kind), r.row_json)
    start = await _cursor(session)
    cursor = 0 if start is None else start
    report.rows_total = await pending_rows(session)
    while True:
        fresh = (await session.execute(
            select(LedgerRow).where(LedgerRow.id > cursor, LedgerRow.device_id != cloud)
            .order_by(LedgerRow.id).limit(limit))).scalars().all()
        if not fresh:
            break
        done = {eid for (eid,) in (await session.execute(select(LedgerIngest.event_id).where(
            LedgerIngest.event_id.in_([r.event_id for r in fresh]), LedgerIngest.outcome != "held"))).all()}
        # Item rows first: a scan of an item registered in the same push must find it.
        for r in sorted(fresh, key=lambda r: (r.kind != "items", r.id)):
            report.rows_seen += 1
            if r.event_id not in done:
                await _handle_one(ing, RowRef(r.id, r.event_id, r.device_id, r.kind), r.row_json)
        cursor = fresh[-1].id
        if not every_page:
            break
    report.cursor = cursor
    if cursor != start:
        await _put(session, KEY_CURSOR, {"relay_id": cursor})
    try:
        async with session.begin_nested():
            await _check_cloud_races(ing)
    except Exception as exc:  # noqa: BLE001 -- a race check that fails is retried next run; rows stay applied
        if is_transient(exc):
            raise TransientIngestError(str(exc)) from exc
        log.exception("ledger ingest: checking cloud writes for conflicts failed; retried next run")


async def _check_cloud_races(ing: _Ingester) -> None:
    """A cloud write that contradicts a device row inside the window, the cloud write coming second."""
    got = await _get(ing.s, KEY_CLOUD_CHECKED)
    since = int(json.loads(got.value)["outbox_id"]) if got else 0
    rows = (await ing.s.execute(text("""
        SELECT o.id, e.item_id, e.event_id, e.occurred_at, o.row_json FROM ledger_outbox o
          JOIN inventory_events e ON o.source = 'event' AND e.id = o.source_id
         WHERE o.id > :since AND o.kind = 'log' ORDER BY o.id
    """), {"since": since})).all()
    last = since
    for oid, item_id, eid, at, row_json in rows:
        last = oid
        row = json.loads(row_json)
        oc = outcome_of(row.get("command_context", ""), row.get("location_context", ""), row.get("user", ""))
        if oc is None:
            continue
        rivals = find_rivals(Claim(eid, ing.cloud, at, oc), await ing.claims_near(item_id, at), ing.window)
        if not rivals or await ing.review_of([eid] + [r.event_id for r in rivals]) is not None:
            continue
        ids = [eid] + [r.event_id for r in rivals]
        rid = await ing.open_review(HoldKind.CONFLICT.value, item_id, ids,
                                    f"a cloud {oc[0]} {oc[1]} contradicts "
                                    + "; ".join(f"{r.outcome[0]} {r.outcome[1]} on {r.device_id}" for r in rivals)
                                    + f" within {ing.window} s")
        await ing.s.execute(update(LedgerIngest).where(
            LedgerIngest.event_id.in_([r.event_id for r in rivals]), LedgerIngest.review_id.is_(None),
        ).values(review_id=rid))
    if last != since:
        await _put(ing.s, KEY_CLOUD_CHECKED, {"outbox_id": last})


async def ingest(session: AsyncSession, *, dry_run: bool, limit: int | None = None,
                 wait: bool = True) -> IngestReport | None:
    """Apply (or, dry, only report) what other devices pushed since the last run.

    Runs in the caller's transaction, under the ingest lock. ``wait=False``
    (what a push or pull uses) returns None at once when another run holds the
    lock, rather than tying up a request and its connections behind it.

    A run that applies takes one page of rows (``LEDGER_INGEST_BATCH``) and
    leaves the rest for the next run; a dry run reads every page, since it
    advances nothing, and reports the total. Before two-way sync has been
    enabled there is no cursor: a dry run then reads the whole relay, and a run
    that applies starts from the rows that arrive after it (set_mode can
    choose to include the history instead).

    The cloud device must be registered (the first backfill): until the cloud
    publishes, a device's rows have no shared inventory to act on.
    """
    report = IngestReport(dry_run=dry_run, started_at=pub.utc(datetime.now(timezone.utc)))
    cloud = await pub.cloud_device(session)
    if cloud is None:
        report.errors.append("the cloud device is not registered yet: run the backfill first")
        return report
    if wait:
        await session.execute(text("SELECT pg_advisory_xact_lock(:k)"), {"k": INGEST_LOCK})
    elif not (await session.execute(text("SELECT pg_try_advisory_xact_lock(:k)"), {"k": INGEST_LOCK})).scalar_one():
        log.info("ledger ingest skipped: another run holds the lock")
        return None
    n = limit or settings.LEDGER_INGEST_BATCH
    if dry_run:
        savepoint = await session.begin_nested()
        try:
            await _set_ingesting(session, True)
            await _run(session, report, n, every_page=True)
        finally:
            await savepoint.rollback()
        report.finished_at = pub.utc(datetime.now(timezone.utc))
        await _put(session, KEY_LAST_DRY_RUN, report.as_dict())
        return report
    if await _cursor(session) is None:
        await _put(session, KEY_CURSOR, {"relay_id": await _relay_head(session, cloud.device_id)})
    await _set_ingesting(session, True)
    await _run(session, report, n, every_page=False)
    await _set_ingesting(session, False)
    report.finished_at = pub.utc(datetime.now(timezone.utc))
    await _put(session, KEY_LAST_RUN, {k: v for k, v in report.as_dict().items() if k != "changes"})
    log.info("ledger ingest: seen=%s applied=%s held=%s skipped=%s errors=%s cursor=%s",
             report.rows_seen, report.applied, report.held, report.skipped, len(report.errors), report.cursor)
    return report


async def _deliver_after(session: AsyncSession) -> None:
    """Publish the new balances now, in a savepoint: a delivery failure never undoes what was applied.

    The rows stay owed in the outbox, and the next pull or delivery sends them.
    """
    try:
        async with session.begin_nested():
            await pub.deliver(session)
    except Exception as exc:  # noqa: BLE001 -- the outbox keeps the debt; the next pull delivers it
        log.exception("ledger delivery after ingest failed; the rows stay owed: %s", exc)


async def run_configured(session: AsyncSession, *, trigger: str) -> IngestReport | None:
    """What a push or pull triggers: the admin's mode, or nothing when off, idle or busy.

    A dry run is redone in full each time (it advances nothing), so it runs on
    a push, when there is something new to report on, and never on the pulls
    every device makes every half minute. Never waits for another run's lock.
    """
    state = await ingest_state(session)
    if state.mode is Mode.OFF or (state.mode is Mode.DRY_RUN and trigger != "push"):
        return None
    if not await has_work(session):
        return None
    report = await ingest(session, dry_run=state.mode is Mode.DRY_RUN, wait=False)
    if report is not None and not report.dry_run:
        await _deliver_after(session)
    return report


async def run_now(session: AsyncSession, *, dry_run: bool, user: User) -> IngestReport:
    """An admin's "apply now" or "dry run now": waits for the lock, and is audited."""
    state = await ingest_state(session)
    if not dry_run and state.forced_off:
        raise IngestForcedOff("LEDGER_INGEST_ENABLED=force-off on this deployment keeps ledger ingest off")
    if not dry_run and state.mode is not Mode.ON:
        raise ReviewError(f"two-way sync is {state.mode.value}; only a dry run is allowed")
    report = await ingest(session, dry_run=dry_run)
    if report is None:
        raise RuntimeError("an ingest that waits for the lock always runs")
    if not dry_run:
        await _deliver_after(session)
    _audit(session, user, "ledger.ingest_run", KEY_LAST_DRY_RUN if dry_run else KEY_LAST_RUN,
           {"dry_run": dry_run, "applied": report.applied, "held": report.held, "rows_seen": report.rows_seen})
    await session.flush()
    return report


# -- the review list ----------------------------------------------------------------------

async def _mint_cloud_void(session: AsyncSession, cloud: str, target: str, user: User, why: str,
                           review_id: int) -> str:
    """Append a void row from the cloud device, owed to the relay through the outbox."""
    seq = (await session.execute(text("SELECT nextval('inventory_event_seq')"))).scalar_one()
    eid = format_event_id(cloud, seq)
    row = {c: "" for c in pub.EVENT_COLUMNS}
    row.update({"event_id": eid, "device_id": cloud, "seq": str(seq), "user": user.username,
                "datetime_utc": pub.utc(datetime.now(timezone.utc)), "event_type": "correction",
                "value": target, "command_context": "void", "notes": why[:500]})
    await session.execute(text("""INSERT INTO ledger_outbox (source, source_id, op, snapshot)
                                  VALUES ('ledger', :r, 'raw', :s)"""),
                          {"r": review_id, "s": json.dumps({"kind": "log", "row": row})})
    return eid


async def _review(session: AsyncSession, review_id: int) -> LedgerReview:
    review = (await session.execute(select(LedgerReview).where(LedgerReview.id == review_id)
                                    .with_for_update())).scalar_one_or_none()
    if review is None:
        raise ReviewError("no such review")
    if review.status != "open":
        raise ReviewError(f"review {review_id} is already {review.status}")
    return review


async def _require_on(session: AsyncSession, action: str) -> None:
    """Writes to stock from the review list need the switch On, and never pass force-off."""
    state = await ingest_state(session)
    if state.forced_off:
        raise IngestForcedOff(f"LEDGER_INGEST_ENABLED=force-off on this deployment: {action} would change stock")
    if state.mode is not Mode.ON:
        raise ReviewError(f"two-way sync is {state.mode.value}: switch it On before you {action}")


def _audit(session: AsyncSession, user: User, action: str, resource_id: str, after: dict[str, Any]) -> None:
    session.add(AuditLog(actor_id=user.id, actor_username=user.username, action=action,
                         resource_type="ledger_review" if action.startswith("ledger.review") else "ledger_settings",
                         resource_id=resource_id, after_snapshot=json.dumps(after, default=str)[:4000]))


async def resolve_conflict(session: AsyncSession, review_id: int, keep: str, user: User) -> dict[str, Any]:
    """Keep one side of a conflict: void every other, undo what was applied of them, apply the kept one.

    All in the caller's transaction: if any undo is impossible (the units have
    moved on since), nothing is changed and the reason is raised. Needs the
    switch On (it writes stock); an event already undone is not undone again.
    """
    await _require_on(session, "resolve a conflict")
    await session.execute(text("SELECT pg_advisory_xact_lock(:k)"), {"k": INGEST_LOCK})
    review = await _review(session, review_id)
    if review.kind != HoldKind.CONFLICT.value:
        raise ReviewError("only a conflict is resolved by keeping one side; retry or dismiss the others")
    ids: list[str] = json.loads(review.event_ids)
    if keep not in ids:
        raise ReviewError(f"{keep} is not one of this conflict's events")
    cloud = await pub.cloud_device_id(session)
    report = IngestReport(dry_run=False, started_at=pub.utc(datetime.now(timezone.utc)))
    ing = _Ingester(session, cloud, report)
    await _set_ingesting(session, True)
    why = f"conflict {review_id} resolved in the cloud app by {user.username}: kept {keep}"
    voids: list[str] = []
    # (loser, its record, what to undo, item, newest event of it)
    losers: list[tuple[str, LedgerIngest | None, Applied | None, int | None, int]] = []
    for loser in (i for i in ids if i != keep):
        rec = await ing.target_record(loser)
        if await ing.is_undone(loser):
            losers.append((loser, rec, None, None, 0))
            continue
        if rec is None:
            ev = await ing.applied_event(loser)            # a cloud event: its own id
            losers.append((loser, rec,
                           Applied(ev.event_kind, ev.quantity, ev.from_location_id, ev.to_location_id)
                           if ev is not None else None,
                           ev.item_id if ev is not None else None, ev.id if ev is not None else 0))
            continue
        chain = await ing.chain(loser)
        if chain is None or not chain.placed:
            losers.append((loser, rec, None, None, 0))
        else:
            losers.append((loser, rec, chain.net, chain.item_id, chain.last_event_pk))
    # Undo the newest first: a later move took the units an earlier one put
    # down, so the earlier one can only be undone once the later one has been.
    losers.sort(key=lambda t: t[4], reverse=True)
    for loser, rec, applied, item_id, _ in losers:
        void_id = await _mint_cloud_void(session, cloud, loser, user, why, review_id)
        voids.append(void_id)
        if applied is not None and item_id is not None:
            plan = plan_reversal(applied, await ing.stock_of(item_id))
            if isinstance(plan, Hold):
                raise ReviewError(f"cannot undo {loser}: {plan.reason}")
            await ing.claim_reversal(loser, void_id)
            if isinstance(plan, Move):
                item = (await session.execute(select(Item).where(Item.id == item_id))).scalar_one()
                seq = parse_event_id(void_id)
                if seq is None:
                    raise ValueError(f"minted an unparsable event id {void_id}")
                await ing.write(plan, item, event_id=void_id, device_id=cloud, seq=seq.seq,
                                at=datetime.now(timezone.utc), user=user.username, source=RESOLUTION_SOURCE,
                                note=f"undoes {loser}: {why}")
        if rec is not None:
            rec.outcome = "reversed" if applied is not None else "voided"
            rec.reason = why
    kept = await ing.target_record(keep)
    if kept is not None and kept.outcome == "held":
        raw = (await session.execute(select(LedgerRow.row_json).where(LedgerRow.id == kept.relay_id))).scalar_one()
        intent = classify_log_row(json.loads(raw))
        kept_ref = RowRef(kept.relay_id, kept.event_id, kept.device_id, kept.kind)
        if isinstance(intent, Intent):
            await ing.scan(kept_ref, intent, check_conflicts=False)
            await ing.corrections_waiting_for(kept_ref)
    await _set_ingesting(session, False)
    review.status, review.resolved_by = "resolved", user.id
    review.resolved_at = datetime.now(timezone.utc)
    review.resolution = json.dumps({"kept": keep, "voids": voids})
    _audit(session, user, "ledger.review_resolve", str(review_id), {"kept": keep, "voids": voids})
    await session.flush()
    await _deliver_after(session)
    return {"review_id": review_id, "kept": keep, "voids": voids, "changes": report.changes}


async def retry_review(session: AsyncSession, review_id: int, user: User) -> dict[str, Any]:
    """Run a held row again, after the item, the shelf ruling or the stock it waited for exists.

    Needs the switch On. A row held again for the same reason keeps this
    review open; the review closes when none of its rows is still held.
    """
    await _require_on(session, "retry a held row")
    await session.execute(text("SELECT pg_advisory_xact_lock(:k)"), {"k": INGEST_LOCK})
    review = await _review(session, review_id)
    if review.kind == HoldKind.CONFLICT.value:
        raise ReviewError("a conflict is resolved by keeping one side, not retried")
    cloud = await pub.cloud_device_id(session)
    report = IngestReport(dry_run=False, started_at=pub.utc(datetime.now(timezone.utc)))
    ing = _Ingester(session, cloud, report)
    held = (await session.execute(select(LedgerIngest).where(
        LedgerIngest.review_id == review_id, LedgerIngest.outcome == "held"))).scalars().all()
    await _set_ingesting(session, True)
    for rec in held:
        row = (await session.execute(select(LedgerRow).where(LedgerRow.id == rec.relay_id))).scalar_one()
        await _handle_one(ing, RowRef(row.id, row.event_id, row.device_id, row.kind), row.row_json)
    await _set_ingesting(session, False)
    await ing.close_if_settled(review_id, f"retried by {user.username}")
    await session.refresh(review)
    _audit(session, user, "ledger.review_retry", str(review_id),
           {"applied": report.applied, "held": report.held, "status": review.status})
    await session.flush()
    await _deliver_after(session)
    return {"review_id": review_id, "status": review.status, "report": report.as_dict()}


async def dismiss_review(session: AsyncSession, review_id: int, user: User, void: bool) -> dict[str, Any]:
    """Leave held rows unapplied. With ``void``, also void them on every device."""
    await session.execute(text("SELECT pg_advisory_xact_lock(:k)"), {"k": INGEST_LOCK})
    review = await _review(session, review_id)
    cloud = await pub.cloud_device_id(session)
    held = (await session.execute(select(LedgerIngest).where(
        LedgerIngest.review_id == review_id, LedgerIngest.outcome == "held"))).scalars().all()
    if review.kind == HoldKind.CONFLICT.value and not void:
        raise ReviewError("dismissing a conflict without voiding leaves every device showing it; "
                          "keep one side, or dismiss with void")
    why = f"dismissed in the cloud app by {user.username}"
    voids = [await _mint_cloud_void(session, cloud, rec.event_id, user, why, review_id) for rec in held] if void else []
    for rec in held:
        # Voided on every device: the cloud treats it as voided too, so no
        # later amend or confirmation can bring it back here alone.
        rec.outcome, rec.reason = ("voided" if void else "skipped"), why
        if void:
            await session.execute(pg_insert(LedgerReversal).values(
                target_event_id=rec.event_id, reversal_event_id=voids[held.index(rec)])
                .on_conflict_do_nothing(index_elements=["target_event_id"]))
    review.status, review.resolved_by = "dismissed", user.id
    review.resolved_at = datetime.now(timezone.utc)
    review.resolution = json.dumps({"dismissed_by": user.username, "voids": voids})
    session.add(AuditLog(actor_id=user.id, actor_username=user.username, action="ledger.review_dismiss",
                         resource_type="ledger_review", resource_id=str(review_id),
                         after_snapshot=review.resolution))
    await session.flush()
    await _deliver_after(session)
    return {"review_id": review_id, "voids": voids}


async def list_reviews(session: AsyncSession, status: str, limit: int) -> list[dict[str, Any]]:
    reviews = (await session.execute(
        select(LedgerReview, Item.sku, Item.name).outerjoin(Item, Item.id == LedgerReview.item_id)
        .where(LedgerReview.status == status).order_by(LedgerReview.id.desc()).limit(limit)
    )).all()
    out = []
    for review, sku, name in reviews:
        ids = json.loads(review.event_ids)
        rows = {eid: (dev, json.loads(raw)) for eid, dev, raw in (await session.execute(
            select(LedgerRow.event_id, LedgerRow.device_id, LedgerRow.row_json)
            .where(LedgerRow.event_id.in_(ids)))).all()}
        events = []
        for eid in ids:
            dev, row = rows.get(eid, ("", {}))
            events.append({
                "event_id": eid, "device_id": dev or row.get("device_id", ""), "user": row.get("user", ""),
                "datetime_utc": row.get("datetime_utc", ""), "event_type": row.get("event_type", ""),
                "value": row.get("value") or row.get("item_id", ""),
                "location_context": row.get("location_context", ""),
                "command_context": row.get("command_context") or row.get("action", ""),
            })
        out.append({
            "id": review.id, "kind": review.kind, "status": review.status, "detail": review.detail,
            "created_at": review.created_at, "resolved_at": review.resolved_at,
            "resolution": json.loads(review.resolution) if review.resolution else None,
            "item": {"id": review.item_id, "sku": sku, "name": name} if review.item_id else None,
            "events": events,
        })
    return out
