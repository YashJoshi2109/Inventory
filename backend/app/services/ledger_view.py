"""What the relay's rows say, read back in the cloud: the re-sync check and item whereabouts.

The devices derive status from the rows with ledger/core; the cloud does not
run that engine. Two questions still need an answer here, and each is a small
pure function over the rows, with the database half kept separate:

* **Re-sync check** -- does every device that has pulled the relay hold the
  same inventory as Postgres? The item master a device derives (latest item
  row per item_id, ledger/core/registry.ts) and the balances it derives (latest
  stock row per item, ledger/core/stock.ts) are compared with what the
  publisher would write for each real item now. Any difference is listed.
* **Whereabouts** -- the latest whereabouts claim for an item across every
  device (the cloud included), with voided rows left out, for the cloud's
  Inventory and Item pages. It is the newest claim, not the full status blend;
  the page says so, and an open conflict on the review list is shown as one.
"""
from __future__ import annotations

import json
from dataclasses import asdict, dataclass
from datetime import datetime
from decimal import Decimal
from typing import Any, Iterable, Mapping

from sqlalchemy import func, select, text
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.item import Item, ItemBarcode
from app.models.ledger import LedgerReview, LedgerRow
from app.services import ledger_publisher as pub
from app.services.ledger_mapping import HoldKind, outcome_of

Row = Mapping[str, str]
# Fields of the item master the check compares, in the contract's order.
ITEM_FIELDS = ("description", "category", "gtin", "serial_number", "epc")
# Most differences one check returns; the total is always reported.
MAX_DIFFERENCES = 500
# Relay rows the whereabouts query reads at most per call.
WHEREABOUTS_ROW_CAP = 5000
WHEREABOUTS_COMMANDS = ("place", "count", "checkout", "return", "missing")


def _seq(row: Row) -> int:
    s = row.get("seq") or ""
    return int(s) if s.isdigit() else 0


def event_order(row: Row) -> tuple[str, str, int]:
    """The contract's deterministic order: (datetime_utc, device_id, seq)."""
    return (row.get("datetime_utc", ""), row.get("device_id", ""), _seq(row))


def latest_items(item_rows: Iterable[Row]) -> dict[str, Row]:
    """Latest row per item_id, ordered as core/registry.ts orders them (datetime, then event_id)."""
    out: dict[str, Row] = {}
    for row in sorted(item_rows, key=lambda r: (r.get("datetime_utc", ""), r.get("event_id", ""))):
        if row.get("item_id"):
            out[row["item_id"]] = row
    return out


def voided_ids(log_rows: Iterable[Row]) -> set[str]:
    """Targets of void corrections, newest first, so a voided void voids nothing (core/corrections.ts)."""
    corrections = sorted((r for r in log_rows if r.get("event_type") == "correction"), key=event_order)
    voided: set[str] = set()
    for c in reversed(corrections):
        if c.get("event_id") in voided:
            continue
        if c.get("command_context") == "void" and c.get("value"):
            voided.add(c["value"])
    return voided


def latest_stock(log_rows: Iterable[Row], cloud: str,
                 voided: set[str] | None = None) -> dict[str, dict[str, Decimal]]:
    """Latest stock row per item value -> its per-shelf balance, from the cloud device only.

    Only the cloud counts units, so a stock row any other device wrote (a
    future-dated one would otherwise pin a balance forever) is ignored, as
    ledger/core/stock.ts ignores it.
    """
    skip = voided or set()
    out: dict[str, dict[str, Decimal]] = {}
    for row in sorted(log_rows, key=event_order):
        if row.get("event_id") in skip or row.get("device_id") != cloud:
            continue
        balance = pub.on_hand_of(dict(row))
        if balance is not None:
            out[(row.get("value") or "").upper()] = balance
    return out


@dataclass(frozen=True)
class Whereabouts:
    status: str          # on-shelf | checked-out | returned | missing | conflict
    location: str
    user: str
    device_id: str
    event_id: str
    datetime_utc: str
    from_cloud: bool


def latest_whereabouts(rows: Iterable[Row], voided: set[str], cloud: str) -> Whereabouts | None:
    """The newest whereabouts claim among an item's rows; voided rows say nothing."""
    best: Row | None = None
    for row in rows:
        if row.get("event_id") in voided or row.get("event_type") in ("correction", "confirmation", "command",
                                                                       "location", "observation"):
            continue
        if outcome_of(row.get("command_context", ""), row.get("location_context", ""), row.get("user", "")) is None:
            continue
        if best is None or event_order(row) > event_order(best):
            best = row
    if best is None:
        return None
    kind, arg = outcome_of(best.get("command_context", ""), best.get("location_context", ""),
                           best.get("user", "")) or ("", "")
    status = {"place": "on-shelf", "checkout": "checked-out", "return": "returned", "missing": "missing"}[kind]
    return Whereabouts(status, arg if kind in ("place", "missing") else "",
                       best.get("user", ""), best.get("device_id", ""), best.get("event_id", ""),
                       best.get("datetime_utc", ""), best.get("device_id") == cloud)


@dataclass(frozen=True)
class Difference:
    item_id: str
    sku: str
    field: str
    cloud: str
    ledger: str


@dataclass(frozen=True)
class Expected:
    """One real cloud item as the publisher would describe it now."""
    sku: str
    row: Mapping[str, str]          # an item row: description, category, gtin, serial_number, epc
    retired: bool
    on_hand: Mapping[str, Decimal]


def _fmt(balance: Mapping[str, Decimal] | None) -> str:
    return "(no stock row)" if balance is None else (pub.format_on_hand(dict(balance)) or "(none)")


def compare(expected: Mapping[str, Expected], items: Mapping[str, Row],
            stock: Mapping[str, Mapping[str, Decimal]]) -> list[Difference]:
    """Every way the ledger-derived inventory differs from the cloud's, item by item."""
    out: list[Difference] = []
    for item_id, want in sorted(expected.items()):
        got = items.get(item_id)
        if got is None:
            out.append(Difference(item_id, want.sku, "presence", "in the cloud", "absent from the ledger"))
            continue
        for f in ITEM_FIELDS:
            if (want.row.get(f) or "") != (got.get(f) or ""):
                out.append(Difference(item_id, want.sku, f, want.row.get(f) or "", got.get(f) or ""))
        if want.retired != (got.get("action") == "retire"):
            out.append(Difference(item_id, want.sku, "retired", str(want.retired).lower(),
                                  str(got.get("action") == "retire").lower()))
        have = stock.get(item_id.upper())
        if have is None or dict(have) != {k: v for k, v in want.on_hand.items() if v != 0}:
            out.append(Difference(item_id, want.sku, "on_hand", _fmt(want.on_hand), _fmt(have)))
    for item_id, got in sorted(items.items()):
        if item_id not in expected and got.get("action") != "retire":
            out.append(Difference(item_id, "", "presence", "absent from the cloud", "in the ledger"))
    return out


# -- the database half ------------------------------------------------------------------

async def _relay(session: AsyncSession) -> tuple[list[dict[str, str]], list[dict[str, str]]]:
    items: list[dict[str, str]] = []
    logs: list[dict[str, str]] = []
    for kind, raw in (await session.execute(select(LedgerRow.kind, LedgerRow.row_json).order_by(LedgerRow.id))).all():
        (items if kind == "items" else logs).append(json.loads(raw))
    return items, logs


async def resync_check(session: AsyncSession) -> dict[str, Any]:
    """Compare Postgres with what a device that pulled the whole relay derives. Read-only."""
    cloud = await pub.cloud_device_id(session)
    look = pub.Lookup(session, await pub.location_map(session))
    expected: dict[str, Expected] = {}
    for (item_id,) in (await session.execute(
        select(Item.id).where(Item.owner_id.is_(None)).order_by(Item.id))).all():
        found = await look.item(item_id)
        if found is None:
            continue
        item, facts = found
        row = pub.item_row("", "add", facts, None)
        expected[item.ledger_item_id] = Expected(item.sku, row, not item.is_active,
                                                 await pub.on_hand_now(session, item.id, look))
    items_rows, log_rows = await _relay(session)
    voided = voided_ids(log_rows)
    diffs = compare(expected, latest_items(items_rows), latest_stock(log_rows, cloud, voided))
    held_adds = {r["item_id"] for r in items_rows if r.get("action") == "add"} - set(expected)
    status = await pub.outbox_status(session)
    return {
        "cloud_device_id": cloud,
        "checked_at": pub.utc(datetime.now().astimezone()),
        "real_items": len(expected),
        "ledger_items": len(latest_items(items_rows)),
        "differences_total": len(diffs),
        "differences": [asdict(d) for d in diffs[:MAX_DIFFERENCES]],
        "ledger_only_items": sorted(held_adds),
        "outbox_pending": status["pending"],
        "outbox_stuck": status["stuck"],
        "in_sync": not diffs and status["pending"] == 0 and status["stuck"] == 0,
    }


async def identifier_keys(session: AsyncSession, item_ids: list[int] | None,
                          values: list[str] | None = None) -> dict[str, int]:
    """Upper-cased identifier -> real cloud item id: ledger ids, barcodes, and barcodes as GTIN-14."""
    out: dict[str, int] = {}
    iq = select(Item.id, Item.ledger_item_id).where(Item.owner_id.is_(None))
    bq = (select(ItemBarcode.item_id, ItemBarcode.barcode_value)
          .join(Item, Item.id == ItemBarcode.item_id).where(Item.owner_id.is_(None)))
    if item_ids is not None:
        iq = iq.where(Item.id.in_(item_ids))
        bq = bq.where(ItemBarcode.item_id.in_(item_ids))
    elif values is not None:
        wanted = {(v or "").strip().upper() for v in values if v}
        if not wanted:
            return out
        iq = iq.where(func.upper(Item.ledger_item_id).in_(wanted))
        # A GTIN-14 scan matches a barcode stored shorter, so barcodes are read
        # whole when any scanned value is all digits.
        if not any(w.isdigit() for w in wanted):
            bq = bq.where(func.upper(ItemBarcode.barcode_value).in_(wanted))
    for iid, lid in (await session.execute(iq)).all():
        out.setdefault(lid.upper(), iid)
    for iid, value in (await session.execute(bq)).all():
        v = (value or "").strip().upper()
        if v:
            out.setdefault(v, iid)
            g = pub.gtin14(v)
            if g:
                out.setdefault(g, iid)
    return out


async def whereabouts(session: AsyncSession, item_ids: list[int]) -> dict[int, dict[str, Any]]:
    """Per real item: its latest ledger whereabouts claim, its ledger balance, and any open conflict."""
    if not item_ids:
        return {}
    cloud = await pub.cloud_device_id(session)
    keys = await identifier_keys(session, item_ids)
    rows = [json.loads(raw) for (raw,) in (await session.execute(text("""
        SELECT row_json FROM ledger_rows
         WHERE kind = 'log' AND upper((row_json::jsonb) ->> 'value') = ANY(:keys)
         ORDER BY id DESC LIMIT :cap
    """), {"keys": sorted(keys), "cap": WHEREABOUTS_ROW_CAP})).all()]
    corrections = [json.loads(raw) for (raw,) in (await session.execute(text("""
        SELECT row_json FROM ledger_rows
         WHERE kind = 'log' AND (row_json::jsonb) ->> 'event_type' = 'correction'
    """))).all()]
    voided = voided_ids(corrections)
    by_item: dict[int, list[dict[str, str]]] = {}
    for row in rows:
        iid = keys.get((row.get("value") or "").upper())
        if iid is not None:
            by_item.setdefault(iid, []).append(row)
    conflicts = {iid for (iid,) in (await session.execute(
        select(LedgerReview.item_id).where(LedgerReview.status == "open",
                                           LedgerReview.kind == HoldKind.CONFLICT.value,
                                           LedgerReview.item_id.in_(item_ids)))).all()}
    catalog = (await pub.location_catalog(session))["locations"]
    out: dict[int, dict[str, Any]] = {}
    for iid in item_ids:
        found = by_item.get(iid, [])
        w = latest_whereabouts(found, voided, cloud)
        balance = latest_stock(found, cloud, voided)
        bal = next(iter(balance.values()), None) if balance else None
        out[iid] = {
            "whereabouts": None if w is None else {**asdict(w),
                                                   "location_label": catalog.get(w.location.upper())},
            "conflict": iid in conflicts,
            "ledger_on_hand": None if bal is None else {k: str(v) for k, v in sorted(bal.items())},
        }
    return out
