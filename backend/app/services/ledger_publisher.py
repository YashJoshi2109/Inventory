"""The cloud app as a ledger device: Postgres changes become ledger rows.

Dr. Jones's model (LAB_SELF_HOSTING_MANUAL.md §1): every writer is a device,
each device appends only its own rows, and status is derived from the union.
The cloud app has been a writer all along -- people stock items in and out
through it -- but its writes lived only in Postgres, so a phone or laptop
that synced through the relay saw an empty lab. This module makes the cloud
app append its own rows to the relay, as any device does.

Identity
--------
The cloud device id is this database's ``ledger_identity`` (``INV-XXXXXX``,
migration 013). It is not configurable: every ``inventory_events`` row already
carries it in its ``event_id``, and those ids are published unchanged, so a
second name for the same device would make the relay refuse its own rows.

* Item master rows: ``event_id = <device>-I-<outbox id, 6+ digits>``,
  ``item_id = items.ledger_item_id`` (migration 014).
* Event rows: ``event_id``/``device_id``/``seq`` = the event's own envelope.

What is published
-----------------
Only the lab's real inventory (``owner_id IS NULL``). Sandbox rows are
per-user demo copies; the relay refuses sandbox devices and the manual
forbids undisclosed seeded data, so they are never enqueued.

How it gets there
-----------------
Triggers (migration 017) write a ``ledger_outbox`` row in the same
transaction as the change. ``deliver`` turns pending outbox rows into ledger
rows and inserts them into ``ledger_rows`` with the outbox row stamped in the
same transaction, so a crash between the two cannot publish twice or lose a
row. ``backfill`` enqueues everything that predates the triggers; it is
idempotent because an item is added, and an event published, at most once
(a partial unique index), and ``ledger_rows`` dedupes by ``event_id``.

Nothing is delivered until the cloud device has been registered by the first
backfill: an operator decides when the cloud joins the ledger, and no phone
ever sees events whose items have not been published yet.

The mapping from Postgres to the ledger grammar is in
``docs/LEDGER_CLOUD_BRIDGE.md``; the functions below are its implementation
and ``tests/test_ledger_publisher.py`` holds them to it.
"""
from __future__ import annotations

import hashlib
import json
import logging
import re
import secrets
from dataclasses import dataclass, field
from datetime import datetime, timezone
from decimal import Decimal
from typing import Any, Iterable

from sqlalchemy import select, text
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.models.item import Category, Item, ItemBarcode
from app.models.ledger import LedgerDevice, LedgerLocationMap, LedgerOutbox, LedgerRow
from app.models.location import Area, Location, LocationBarcode
from app.models.transaction import InventoryEvent
from app.models.user import User

log = logging.getLogger(__name__)

ITEM_COLUMNS = (
    "event_id", "item_id", "action", "description", "category",
    "gtin", "serial_number", "epc", "user", "datetime_utc",
)
EVENT_COLUMNS = (
    "event_id", "device_id", "seq", "user", "datetime_utc",
    "event_type", "value", "location_context", "command_context",
    "reader_id", "antenna_id", "avg_rssi_dbm", "read_count",
    "window_start_utc", "window_end_utc", "confidence", "notes",
)
# The device that wrote an item row with no human behind it.
CLOUD_USER = "cloud-app"
ITEM_SEQ_WIDTH = 6
MAX_ATTEMPTS = 5
# Kinds that take units off a shelf.
LEAVES_SHELF = frozenset({"STOCK_OUT", "ADJUSTMENT"})
BATCH = 500
# Same key as the relay's push (api/v1/ledger_relay.py): cursor ids must
# become visible in ascending order whoever inserts them.
RELAY_INSERT_LOCK = 0x4C454447


# -- identifiers ------------------------------------------------------------------

def gtin14(value: str) -> str | None:
    """A GTIN-8/12/13/14 as a zero-padded GTIN-14 with a valid check digit, else None.

    The same rule as ledger/core/gs1.ts normalizeGtin: strict, never a guess.
    """
    v = (value or "").strip()
    if not v.isdigit() or len(v) not in (8, 12, 13, 14):
        return None
    g = v.zfill(14)
    total = sum(int(d) * (3 if i % 2 == 0 else 1) for i, d in enumerate(g[:13]))
    return g if (10 - total % 10) % 10 == int(g[13]) else None


_EPC_RE = re.compile(r"^[0-9A-Fa-f]{24}$")


def is_epc(value: str) -> bool:
    """A 96-bit EPC as a reader reports it: exactly 24 hex characters (ledger/core/epc.ts looksLikeEpc)."""
    return bool(_EPC_RE.match((value or "").strip()))


@dataclass
class Identifiers:
    gtin: str = ""
    serial_number: str = ""
    epc: str = ""
    # Barcodes the item carries that no item-master column can hold.
    unrepresented: list[str] = field(default_factory=list)
    # EPCs the cloud app itself encoded, kept out of the epc column.
    withheld_epcs: list[str] = field(default_factory=list)


def item_identifiers(barcodes: Iterable[tuple[str, bool] | tuple[str, bool, bool]]) -> Identifiers:
    """Sort an item's barcodes into the item master's three identifier columns.

    ``barcodes`` is (value, is_primary[, cloud_encoded]), in a stable order.
    Primary first. A valid GTIN goes to ``gtin`` (as GTIN-14), a 24-hex EPC to
    ``epc``, and the first anything-else to ``serial_number``, which is how the
    ledger finds an item by a label that is neither (core/registry.ts indexes
    the serial). A second value of a kind already filled has no column and is
    reported.

    An EPC the cloud app encoded itself is not put in ``epc``: its SGTIN-96
    encoder writes a 30-bit company prefix under partition 5, so a standard
    decoder (ledger/core/epc.ts) reads a different GTIN from it, and the
    ledger would join a reader's observation to the wrong product. It is
    treated as an ordinary label value instead, which still matches a reader
    reporting those exact bits, and is counted in ``withheld_epcs``.
    """
    out = Identifiers()
    ordered = sorted(barcodes, key=lambda b: (not b[1],))
    for entry in ordered:
        raw, cloud_encoded = entry[0], (entry[2] if len(entry) > 2 else False)
        value = (raw or "").strip()
        if not value:
            continue
        g = gtin14(value)
        if g:
            if not out.gtin:
                out.gtin = g
                continue
        elif is_epc(value) and not cloud_encoded:
            if not out.epc:
                out.epc = value.upper()
                continue
        elif cloud_encoded:
            out.withheld_epcs.append(value.upper())
            if not out.serial_number:
                out.serial_number = value.upper()
                continue
        elif not out.serial_number:
            out.serial_number = value
            continue
        out.unrepresented.append(value)
    return out


LEDGER_CODE_RE = re.compile(r"^LOC-[A-Z0-9-]+$")


def is_cloud_encoded_epc(value: str, item_id: int) -> bool:
    """An EPC the cloud app generated for this item (barcode_service), not one read off a tag."""
    from app.services.barcode_service import decode_sgtin96_epc, generate_epc_serial
    v = (value or "").strip().upper()
    return decode_sgtin96_epc(v) is not None or v == generate_epc_serial(item_id).upper()


def ledger_location_code(code: str) -> str:
    """The scannable ledger code for a Postgres location code, when the lab has not mapped it.

    ``A1`` -> ``LOC-A1``; ``LOC:A1`` (the cloud app's printed QR) ->
    ``LOC-A1``. Anything outside [A-Z0-9-] becomes a hyphen, because the
    ledger's location codes are printed on Code 128 labels and compared
    case-insensitively. A mapping in ledger_location_map wins over this.
    """
    key = (code or "").strip().upper()
    s = re.sub(r"[^A-Z0-9-]+", "-", key).strip("-")
    s = re.sub(r"-{2,}", "-", s)
    if not s:
        return ""
    return s if s.startswith("LOC-") else f"LOC-{s}"


def utc(dt: datetime | None) -> str:
    """The contract's timestamp: UTC, seconds, trailing Z."""
    if dt is None:
        return ""
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def qty(q: Decimal | float | int | None) -> str:
    if q is None:
        return "?"
    d = Decimal(str(q)).normalize()
    return format(d, "f")


def canonical(row: dict[str, str]) -> str:
    """Byte-for-byte the relay's own encoding (ledger_relay._canonical)."""
    return json.dumps(row, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def item_minter_of(device_id: str) -> str:
    """The install's part of its item ids (app.core.ledger_envelope.item_minter)."""
    from app.core.ledger_envelope import item_minter
    return item_minter(device_id)


def item_event_id(device_id: str, n: int) -> str:
    return f"{device_id}-I-{n:0{ITEM_SEQ_WIDTH}d}"


# -- the mapping ------------------------------------------------------------------

@dataclass
class ItemFacts:
    ledger_item_id: str
    name: str
    category: str
    barcodes: list[tuple[str, bool] | tuple[str, bool, bool]]


def item_row(event_id: str, action: str, facts: ItemFacts, at: datetime | None,
             user: str = CLOUD_USER) -> dict[str, str]:
    ids = item_identifiers(facts.barcodes)
    row = {
        "event_id": event_id,
        "item_id": facts.ledger_item_id,
        "action": action,
        "description": facts.name,
        "category": facts.category,
        "gtin": ids.gtin,
        "serial_number": ids.serial_number,
        "epc": ids.epc,
        "user": user,
        "datetime_utc": utc(at),
    }
    return {c: row[c] for c in ITEM_COLUMNS}


@dataclass
class EventFacts:
    event_id: str
    device_id: str
    seq: int
    occurred_at: datetime
    kind: str
    ledger_item_id: str
    quantity: Decimal
    source: str
    from_code: str | None       # ledger code, "" when the location row is gone, None when not set
    to_code: str | None
    actor: str
    reason: str = ""
    has_borrower: bool = False
    # Units of this item on each shelf right after this event (ledger code ->
    # quantity, only shelves holding some), replayed from the event history.
    # Used only when units leave a shelf, to say where the item still is.
    remaining: dict[str, Decimal] | None = None


def _notes(*parts: str) -> str:
    return "; ".join(p for p in parts if p)


def event_row(f: EventFacts) -> dict[str, str]:
    """One inventory event in the ledger's grammar (manual §2.2, team instructions §3).

    The ledger tracks where an item is; Postgres tracks how many units are on
    which shelf. Where the two meet, an event says ``place`` on a location.
    Where they do not -- units leaving a shelf, an adjustment down -- the row
    is still published, with no location and no command, so it is history the
    status algorithm reads as "seen, location not asserted", and its notes say
    what Postgres recorded. Nothing is guessed.
    """
    kind = (f.kind or "").upper()
    via = f"via {f.source}" if f.source else ""
    head = f"cloud {kind} qty={qty(f.quantity)}"
    gone = "the location no longer exists in the cloud app"
    loc = ""
    cmd = ""
    notes = ""
    from_txt = f"from {f.from_code}" if f.from_code else ""

    def placed(code: str | None, extra: str = "") -> tuple[str, str, str]:
        if code:
            return code, "place", _notes(f"{head} {extra}".strip(), via, f"reason: {f.reason}" if f.reason else "")
        return "", "", _notes(head, via, gone if code == "" else "no location recorded")

    if kind in ("STOCK_IN", "IMPORT"):
        loc, cmd, notes = placed(f.to_code)
    elif kind == "TRANSFER":
        loc, cmd, notes = placed(f.to_code, from_txt)
    elif kind == "CYCLE_COUNT" and f.to_code and f.quantity and f.quantity > 0:
        loc, cmd = f.to_code, "count"
        notes = _notes(head, via)
    elif kind == "ADJUSTMENT" and f.to_code:
        loc, cmd, notes = placed(f.to_code, "(adjusted up)")
    else:
        # STOCK_OUT, an adjustment down, a count of zero, or a kind this
        # mapping does not know. Units left a shelf; the ledger has no word for
        # "fewer". What Postgres does know is where units are left, so: still
        # some on this shelf -> it is on this shelf; all left are on one other
        # shelf -> it is there; none left, or spread over several -> no claim.
        at = f.from_code or f.to_code
        left = f.remaining or {}
        if f.remaining is None:
            where = "whereabouts not asserted"
        elif at and left.get(at, 0) > 0:
            loc, cmd = at, "place"
            where = f"{qty(left[at])} remain there"
        elif len(left) == 1:
            (only, n), = left.items()
            loc, cmd = only, "place"
            where = f"the remaining {qty(n)} are on {only}"
        elif not left:
            where = "none left in stock; whereabouts not asserted"
        else:
            spread = ", ".join(f"{c} ({qty(n)})" for c, n in sorted(left.items()))
            where = f"units remain on {spread}; whereabouts not asserted"
        notes = _notes(
            f"{head} {'from ' + at if at else ''}".strip(),
            via,
            f"reason: {f.reason}" if f.reason else "",
            "a borrower is recorded in the cloud app" if f.has_borrower else "",
            where,
        )
    row = {c: "" for c in EVENT_COLUMNS}
    row.update({
        "event_id": f.event_id,
        "device_id": f.device_id,
        "seq": str(f.seq),
        "user": f.actor,
        "datetime_utc": utc(f.occurred_at),
        # The ledger writes every item-identifier scan that is not an EPC as
        # event_type=gtin (ledgerService eventTypeForScan); the value is the
        # item's ledger id, which the registry resolves exactly.
        "event_type": "gtin",
        "value": f.ledger_item_id,
        "location_context": loc,
        "command_context": cmd,
        "notes": notes,
    })
    return row


# -- database side ----------------------------------------------------------------

# A stock_levels row (alias s) that no inventory event of its item ever moved
# into or out of.
_UNTOUCHED = """NOT EXISTS (
    SELECT 1 FROM inventory_events e
     WHERE e.item_id = s.item_id
       AND (e.to_location_id = s.location_id OR e.from_location_id = s.location_id))"""


def opening_row(event_id: str, device_id: str, seq: int, at: datetime, ledger_item_id: str,
                code: str, quantity: Decimal) -> dict[str, str]:
    """A shelf's stock that the cloud holds with no event behind it, as one placement.

    The cloud device mints it, with a seq taken from the same sequence its
    inventory events use, so no event will ever share its id. It is dated when
    the stock row was last written, which is before any event of the item, so
    a later event still decides where the item is.
    """
    row = {c: "" for c in EVENT_COLUMNS}
    row.update({
        "event_id": event_id, "device_id": device_id, "seq": str(seq), "user": CLOUD_USER,
        "datetime_utc": utc(at), "event_type": "gtin", "value": ledger_item_id,
        "location_context": code, "command_context": "place",
        "notes": f"cloud opening balance qty={qty(quantity)}; stock recorded in the cloud with no event history",
    })
    return row


async def cloud_device_id(session: AsyncSession) -> str:
    dev = (await session.execute(text("SELECT device_id FROM ledger_identity WHERE id = 1"))).scalar_one_or_none()
    if not dev:
        raise RuntimeError("ledger_identity has no row; migration 013_ledger_envelope has not run")
    return dev


async def cloud_device(session: AsyncSession) -> LedgerDevice | None:
    dev = await cloud_device_id(session)
    return (await session.execute(select(LedgerDevice).where(LedgerDevice.device_id == dev))).scalar_one_or_none()


async def ensure_cloud_device(session: AsyncSession) -> LedgerDevice:
    """Register the cloud app as a relay device. It holds no token: it writes from inside."""
    dev = await cloud_device_id(session)
    existing = (await session.execute(select(LedgerDevice).where(LedgerDevice.device_id == dev))).scalar_one_or_none()
    if existing is not None:
        if existing.user_id is not None:
            raise RuntimeError(
                f"{dev} is registered to user {existing.user_id} as an ordinary device; "
                "the cloud app's device id is taken. Revoke it before backfilling."
            )
        return existing
    # A token nobody holds: the hash of 256 random bits that are then dropped.
    device = LedgerDevice(
        device_id=dev, label=settings.LEDGER_CLOUD_LABEL[:100],
        token_hash=hashlib.sha256(secrets.token_bytes(32)).hexdigest(), user_id=None,
    )
    session.add(device)
    await session.flush()
    return device


@dataclass
class BackfillReport:
    device_id: str
    enqueued_items: int = 0
    enqueued_retires: int = 0
    enqueued_events: int = 0
    enqueued_opening_balances: int = 0
    delivered: "DeliveryReport | None" = None

    def as_dict(self) -> dict[str, Any]:
        out = {k: v for k, v in self.__dict__.items() if k != "delivered"}
        out["delivered"] = self.delivered.as_dict() if self.delivered else None
        return out


async def backfill(session: AsyncSession, deliver_now: bool = True) -> BackfillReport:
    """Enqueue every real item and event that predates the triggers, then deliver.

    Idempotent: an item is added and an event enqueued at most once
    (uq_ledger_outbox_once), so a second run enqueues and publishes nothing.
    """
    device = await ensure_cloud_device(session)
    report = BackfillReport(device_id=device.device_id)
    r = await session.execute(text("""
        INSERT INTO ledger_outbox (source, source_id, op, enqueued_at)
        SELECT 'item', i.id, 'add', now() FROM items i
         WHERE i.owner_id IS NULL
         ORDER BY i.id
        ON CONFLICT DO NOTHING
        RETURNING id
    """))
    report.enqueued_items = len(r.all())
    # An item already inactive is added and then retired, once.
    r = await session.execute(text("""
        INSERT INTO ledger_outbox (source, source_id, op, snapshot)
        SELECT 'item', i.id, 'retire', json_build_object('at', i.updated_at)::text FROM items i
         WHERE i.owner_id IS NULL AND NOT i.is_active
           AND NOT EXISTS (SELECT 1 FROM ledger_outbox o
                            WHERE o.source = 'item' AND o.source_id = i.id AND o.op = 'retire')
         ORDER BY i.id
        RETURNING id
    """))
    report.enqueued_retires = len(r.all())
    r = await session.execute(text("""
        INSERT INTO ledger_outbox (source, source_id, op)
        SELECT 'event', e.id, 'event' FROM inventory_events e JOIN items i ON i.id = e.item_id
         WHERE i.owner_id IS NULL
         ORDER BY e.occurred_at, e.seq
        ON CONFLICT DO NOTHING
        RETURNING id
    """))
    report.enqueued_events = len(r.all())
    # Stock the cloud holds on a shelf that no event ever touched for that
    # item: it was written straight into stock_levels (a seed or an import),
    # so there is no event to publish, and without a row the ledger would say
    # "never seen" about an item the cloud says is on that shelf.
    r = await session.execute(text(f"""
        INSERT INTO ledger_outbox (source, source_id, op)
        SELECT 'stock', s.id, 'opening' FROM stock_levels s JOIN items i ON i.id = s.item_id
         WHERE i.owner_id IS NULL AND s.quantity > 0 AND {_UNTOUCHED}
         ORDER BY s.last_event_at, s.id
        ON CONFLICT DO NOTHING
        RETURNING id
    """))
    report.enqueued_opening_balances = len(r.all())
    await session.flush()
    if deliver_now:
        report.delivered = await deliver(session, limit=None)
    return report


@dataclass
class DeliveryReport:
    published: int = 0
    duplicates: int = 0
    unchanged: int = 0
    failed: int = 0
    errors: list[str] = field(default_factory=list)
    unrepresented_identifiers: int = 0
    withheld_cloud_epcs: int = 0
    opening_balances: int = 0

    def as_dict(self) -> dict[str, Any]:
        return dict(self.__dict__)


async def location_map(session: AsyncSession) -> dict[int, str]:
    """location_id -> the printed ledger code the lab has ruled it is."""
    return dict((await session.execute(
        select(LedgerLocationMap.location_id, LedgerLocationMap.ledger_code)
    )).all())


class _Lookup:
    """Per-delivery caches; a batch maps hundreds of rows against a few dozen locations."""

    def __init__(self, session: AsyncSession, mapping: dict[int, str]):
        self.s = session
        self.mapping = mapping
        self.locations: dict[int, str] = {}
        self.users: dict[int, str] = {}

    async def location(self, loc_id: int | None) -> str | None:
        if loc_id is None:
            return None
        if loc_id not in self.locations:
            code = (await self.s.execute(select(Location.code).where(Location.id == loc_id))).scalar_one_or_none()
            self.locations[loc_id] = (
                "" if not code else self.mapping.get(loc_id) or ledger_location_code(code))
        return self.locations[loc_id]

    async def user(self, user_id: int | None) -> str:
        if user_id is None:
            return "unknown"
        if user_id not in self.users:
            name = (await self.s.execute(select(User.username).where(User.id == user_id))).scalar_one_or_none()
            self.users[user_id] = name or "unknown"
        return self.users[user_id]

    async def remaining(self, item_id: int, seq: int) -> dict[str, Decimal]:
        """Units per shelf after the event with this seq, replayed from the item's events.

        Moves in (to_location) add, moves out (from_location) subtract, in the
        order this install minted them -- the order the stock service applied
        them. A cycle count is not replayed: it records a count, not a move.
        """
        rows = (await self.s.execute(text(f"""
            SELECT loc, sum(delta) FROM (
                SELECT to_location_id AS loc, quantity AS delta FROM inventory_events
                 WHERE item_id = :i AND seq <= :s AND to_location_id IS NOT NULL
                   AND event_kind <> 'CYCLE_COUNT'
                UNION ALL
                SELECT from_location_id, -quantity FROM inventory_events
                 WHERE item_id = :i AND seq <= :s AND from_location_id IS NOT NULL
                   AND event_kind <> 'CYCLE_COUNT'
                UNION ALL
                -- opening balances: stock no event of this item ever moved
                SELECT s.location_id, s.quantity FROM stock_levels s
                 WHERE s.item_id = :i AND s.quantity > 0 AND {_UNTOUCHED}
            ) moves GROUP BY loc HAVING sum(delta) > 0
        """), {"i": item_id, "s": seq})).all()
        out: dict[str, Decimal] = {}
        for loc_id, n in rows:
            code = await self.location(loc_id)
            if code:
                out[code] = out.get(code, Decimal(0)) + Decimal(n)
        return out

    async def item(self, item_id: int) -> tuple[Item, ItemFacts] | None:
        item = (await self.s.execute(select(Item).where(Item.id == item_id))).scalar_one_or_none()
        if item is None:
            return None
        cat = ""
        if item.category_id is not None:
            cat = (await self.s.execute(select(Category.name).where(Category.id == item.category_id))).scalar_one_or_none() or ""
        codes = (await self.s.execute(
            select(ItemBarcode.barcode_value, ItemBarcode.is_primary)
            .where(ItemBarcode.item_id == item_id).order_by(ItemBarcode.id)
        )).all()
        return item, ItemFacts(item.ledger_item_id, item.name, cat,
                               [(v, bool(p), is_cloud_encoded_epc(v, item_id)) for v, p in codes])


def _content(row: dict[str, str]) -> tuple:
    """What an item row says about the item, apart from who and when."""
    return tuple(row[c] for c in ("item_id", "description", "category", "gtin", "serial_number", "epc"))


async def _last_item_row(session: AsyncSession, source_id: int) -> dict[str, str] | None:
    raw = (await session.execute(
        select(LedgerOutbox.row_json).where(
            LedgerOutbox.source == "item", LedgerOutbox.source_id == source_id,
            LedgerOutbox.kind == "items",
        ).order_by(LedgerOutbox.id.desc()).limit(1)
    )).scalar_one_or_none()
    return json.loads(raw) if raw else None


async def _map(session: AsyncSession, ob: LedgerOutbox, device_id: str, look: _Lookup,
               report: DeliveryReport) -> tuple[str, dict[str, str]] | None:
    """The ledger row an outbox entry stands for, or None when none is owed."""
    if ob.source == "event":
        ev = (await session.execute(select(InventoryEvent).where(InventoryEvent.id == ob.source_id))).scalar_one_or_none()
        if ev is None:
            raise LookupError(f"inventory event {ob.source_id} no longer exists")
        if ev.device_id != device_id:
            raise LookupError(f"event {ev.event_id} was minted by {ev.device_id}, not this install")
        found = await look.item(ev.item_id)
        if found is None:
            raise LookupError(f"item {ev.item_id} of event {ev.event_id} no longer exists")
        facts = EventFacts(
            event_id=ev.event_id, device_id=ev.device_id, seq=ev.seq, occurred_at=ev.occurred_at,
            kind=ev.event_kind, ledger_item_id=found[1].ledger_item_id, quantity=ev.quantity,
            source=ev.source or "", from_code=await look.location(ev.from_location_id),
            to_code=await look.location(ev.to_location_id), actor=await look.user(ev.actor_id),
            reason=(ev.reason or "").strip(), has_borrower=bool((ev.borrower or "").strip()),
        )
        if (ev.event_kind or "").upper() in LEAVES_SHELF or not (facts.to_code and ev.to_location_id):
            facts.remaining = await look.remaining(ev.item_id, ev.seq)
        return "log", event_row(facts)

    if ob.source == "stock":
        st = (await session.execute(text(
            "SELECT item_id, location_id, quantity, last_event_at FROM stock_levels WHERE id = :i"
        ), {"i": ob.source_id})).one_or_none()
        if st is None or st.quantity <= 0:
            return None                      # emptied before it was published: nothing to say
        found = await look.item(st.item_id)
        code = await look.location(st.location_id)
        if found is None or not code:
            raise LookupError(f"stock row {ob.source_id} names an item or shelf that no longer exists")
        seq = (await session.execute(text("SELECT nextval('inventory_event_seq')"))).scalar_one()
        from app.core.ledger_envelope import format_event_id
        report.opening_balances += 1
        return "log", opening_row(format_event_id(device_id, seq), device_id, seq, st.last_event_at,
                                  found[1].ledger_item_id, code, st.quantity)

    snap = json.loads(ob.snapshot) if ob.snapshot else {}
    found = await look.item(ob.source_id)
    if found is None:
        if ob.op != "retire" or not snap.get("ledger_item_id"):
            raise LookupError(f"item {ob.source_id} no longer exists")
        facts = ItemFacts(snap["ledger_item_id"], snap.get("name", ""), "", [])
        at = ob.enqueued_at
    else:
        item, facts = found
        at = item.created_at if ob.op == "add" else ob.enqueued_at
    if snap.get("at"):
        at = datetime.fromisoformat(snap["at"])
    row = item_row(item_event_id(device_id, ob.id), ob.op, facts, at)
    if ob.op == "revise":
        last = await _last_item_row(session, ob.source_id)
        if last is not None and last["action"] != "retire" and _content(last) == _content(row):
            return None
    ids = item_identifiers(facts.barcodes)
    report.unrepresented_identifiers += len(ids.unrepresented)
    report.withheld_cloud_epcs += len(ids.withheld_epcs)
    return "items", row


async def deliver(session: AsyncSession, limit: int | None = BATCH) -> DeliveryReport:
    """Publish pending outbox rows to the relay. Safe to run concurrently and repeatedly.

    Does nothing until the cloud device is registered (by the first backfill).
    Rows are claimed with FOR UPDATE SKIP LOCKED, so two deliveries split the
    work instead of doubling it, and each row is published inside a savepoint
    together with its outbox stamp.
    """
    report = DeliveryReport()
    device = await cloud_device(session)
    if device is None:
        return report
    look = _Lookup(session, await location_map(session))
    await session.execute(text("SELECT pg_advisory_xact_lock(:k)"), {"k": RELAY_INSERT_LOCK})
    while True:
        q = (select(LedgerOutbox)
             .where(LedgerOutbox.published_at.is_(None), LedgerOutbox.attempts < MAX_ATTEMPTS)
             .order_by(LedgerOutbox.id).limit(BATCH if limit is None else min(limit, BATCH))
             .with_for_update(skip_locked=True))
        pending = (await session.execute(q)).scalars().all()
        if not pending:
            break
        for ob in pending:
            try:
                async with session.begin_nested():
                    mapped = await _map(session, ob, device.device_id, look, report)
                    now = datetime.now(timezone.utc)
                    if mapped is None:
                        ob.published_at = now
                        report.unchanged += 1
                        continue
                    kind, row = mapped
                    canon = canonical(row)
                    inserted = (await session.execute(
                        pg_insert(LedgerRow).values(
                            event_id=row["event_id"], device_id=device.device_id, kind=kind, row_json=canon,
                        ).on_conflict_do_nothing(index_elements=["event_id"]).returning(LedgerRow.id)
                    )).scalar_one_or_none()
                    if inserted is None:
                        held = (await session.execute(
                            select(LedgerRow.row_json).where(LedgerRow.event_id == row["event_id"])
                        )).scalar_one()
                        if held != canon:
                            raise ValueError(f"the relay holds {row['event_id']} with a different payload")
                        report.duplicates += 1
                    else:
                        report.published += 1
                    ob.kind, ob.event_id, ob.row_json, ob.published_at = kind, row["event_id"], canon, now
                    ob.last_error = None
            except Exception as exc:  # one bad row must not stop the rest
                ob.attempts += 1
                ob.last_error = str(exc)[:500]
                report.failed += 1
                if len(report.errors) < 20:
                    report.errors.append(f"outbox {ob.id}: {exc}")
                log.warning("ledger outbox %s not published: %s", ob.id, exc)
        await session.flush()
        if limit is not None:
            break
    return report


async def outbox_status(session: AsyncSession) -> dict[str, Any]:
    device = await cloud_device(session)
    counts = (await session.execute(text("""
        SELECT count(*) FILTER (WHERE published_at IS NOT NULL),
               count(*) FILTER (WHERE published_at IS NULL AND attempts < :max),
               count(*) FILTER (WHERE published_at IS NULL AND attempts >= :max),
               count(*) FILTER (WHERE kind = 'items'),
               count(*) FILTER (WHERE kind = 'log')
          FROM ledger_outbox
    """), {"max": MAX_ATTEMPTS})).one()
    stuck = (await session.execute(
        select(LedgerOutbox.id, LedgerOutbox.source, LedgerOutbox.source_id, LedgerOutbox.last_error)
        .where(LedgerOutbox.published_at.is_(None), LedgerOutbox.attempts >= MAX_ATTEMPTS)
        .order_by(LedgerOutbox.id).limit(20)
    )).all()
    return {
        "device_id": await cloud_device_id(session),
        "registered": device is not None,
        "published": counts[0], "pending": counts[1], "stuck": counts[2],
        "item_rows": counts[3], "event_rows": counts[4],
        "stuck_rows": [{"outbox_id": i, "source": s, "source_id": sid, "error": e} for i, s, sid, e in stuck],
    }


async def has_pending(session: AsyncSession) -> bool:
    return bool((await session.execute(text(
        "SELECT EXISTS (SELECT 1 FROM ledger_outbox WHERE published_at IS NULL AND attempts < :max)"
    ), {"max": MAX_ATTEMPTS})).scalar_one())


# -- the location catalog -----------------------------------------------------------

async def location_catalog(session: AsyncSession) -> dict[str, Any]:
    """Every real location as a scannable ledger code, and the printed values that mean it.

    ``locations`` is code -> label, the form the ledger's config holds
    (LedgerConfig.locations); ``aliases`` maps each printed location barcode
    (upper-cased) to its code, so a cloud QR label scans as the place it names.
    """
    mapping = await location_map(session)
    rows = (await session.execute(
        select(Location.id, Location.code, Location.name, Area.name)
        .join(Area, Area.id == Location.area_id)
        .where(Location.owner_id.is_(None), Location.is_active.is_(True))
        .order_by(Location.code)
    )).all()
    locations: dict[str, str] = {}
    by_id: dict[int, str] = {}
    for loc_id, code, name, area in rows:
        lc = mapping.get(loc_id) or ledger_location_code(code)
        if not lc:
            continue
        by_id[loc_id] = lc
        locations.setdefault(lc, f"{name} ({area})" if area else name)
    aliases: dict[str, str] = {}
    for loc_id, code, _, _ in rows:
        # The location's own code, and its unmapped LOC- form, still scan as it
        # once a mapping points it at a printed label.
        if loc_id in by_id and loc_id in mapping:
            default = ledger_location_code(code)
            if default and default != by_id[loc_id]:
                aliases[default] = by_id[loc_id]
    if by_id:
        for loc_id, value in (await session.execute(
            select(LocationBarcode.location_id, LocationBarcode.barcode_value)
            .where(LocationBarcode.location_id.in_(by_id))
        )).all():
            v = (value or "").strip().upper()
            if v and v != by_id[loc_id]:
                aliases[v] = by_id[loc_id]
    return {"locations": locations, "aliases": aliases}
