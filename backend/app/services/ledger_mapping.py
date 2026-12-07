"""Ledger rows -> what they would do to the cloud's stock. Pure: no I/O, no clock.

The ingester (app/services/ledger_ingest.py) reads rows that phones and laptops
pushed to the relay and applies them to Postgres. Every decision it makes is a
function in this module, so each one is tested on its own and the database code
only fetches facts and writes results.

Three steps, each its own function:

1. ``classify`` -- what a ledger row says: an item registration, a placement, a
   check-out, a correction... or something with no meaning for cloud stock.
2. ``plan_move`` -- given what the cloud holds of the item now, which inventory
   event carries that out, or why it must wait for a person (a ``Hold``).
3. ``opposed`` / ``find_rivals`` -- the ambiguity-window rule of the status
   algorithm (core/status.ts, TEAM_INSTRUCTIONS_INVENTORY.md section 4), so a
   near-simultaneous opposing pair is held for review here exactly as it is
   queued on every device. Nothing is ever settled by picking a winner.

The mapping table these implement is in docs/LEDGER_CLOUD_BRIDGE.md
("Ledger -> cloud: the mapping"). tests/test_ledger_mapping.py holds them to it.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation
from enum import StrEnum
from typing import Iterable, Mapping

from app.core.ledger_envelope import CONTRACT_TS_FORMAT

# -- vocabulary ------------------------------------------------------------------


class Verb(StrEnum):
    """What a ledger row asks of the cloud's stock."""
    PLACE = "place"
    CHECKOUT = "checkout"
    RETURN = "return"
    COUNT = "count"
    MISSING = "missing"
    VOID = "void"
    AMEND = "amend"
    CONFIRM = "confirm"
    ITEM_ADD = "add"
    ITEM_REVISE = "revise"
    ITEM_RETIRE = "retire"


class HoldKind(StrEnum):
    """Why a row waits for a person. Each is an entry on the cloud's review list."""
    CONFLICT = "conflict"
    UNKNOWN_ITEM = "unknown_item"
    UNKNOWN_LOCATION = "unknown_location"
    AMBIGUOUS_SHELF = "ambiguous_shelf"
    INSUFFICIENT_STOCK = "insufficient_stock"
    NO_SHELF = "no_shelf"
    COUNT_MISMATCH = "count_mismatch"
    MISSING = "missing"
    RETIRED_ITEM = "retired_item"
    ID_COLLISION = "id_collision"
    POSSIBLE_DUPLICATE = "possible_duplicate"
    FOREIGN_ITEM = "foreign_item"
    FUTURE_DATED = "future_dated"
    MALFORMED = "malformed"
    UNSUPPORTED = "unsupported"
    REVERSAL_BLOCKED = "reversal_blocked"


class Kind(StrEnum):
    """inventory_events.event_kind values the ingester writes."""
    STOCK_IN = "STOCK_IN"
    STOCK_OUT = "STOCK_OUT"
    TRANSFER = "TRANSFER"
    CYCLE_COUNT = "CYCLE_COUNT"


# Contract event types (ledger/core/schema.ts) that carry no item claim.
CONTROL_TYPES = frozenset({"location"})
# Command rows (ledger/docs/ROW_SHAPES.md) that move nothing: station commands
# that arm a device, the audit rows written beside an item row (the item row
# itself carries the retire, restore or relabel), and RFID settings. Anything
# else on a command row is held, not guessed at. A cloud stock row is the
# cloud's own and never reaches the ingester.
AUDIT_ONLY_COMMANDS = {
    "": "a station command scan: it arms a device and carries no item",
    "checkout": "a station command scan: it arms a device and carries no item",
    "return": "a station command scan: it arms a device and carries no item",
    "cycle-count": "starts a cycle count: it arms a device and moves nothing",
    "done": "ends a cycle count: its missing verdicts are rows of their own",
    "retire": "the reason beside a retire item row, which is what the cloud applies",
    "restore": "the reason beside a restore item row, which is what the cloud applies",
    "relabel": "the link beside a relabel item row, which is what the cloud applies",
    "antenna_map": "RFID reader settings: they move nothing",
}
# A cycle count's missing verdict: a command row naming the item and the place.
MISSING_VERDICT = "missing"
IDENTIFIER_TYPES_WITH_NO_STOCK_MEANING = frozenset({"observation"})
DEFAULT_QUANTITY = Decimal(1)
# The most units one ledger row may move; a larger qty= is held, not applied.
MAX_ROW_QUANTITY = Decimal(10_000)
# Row timestamps the ingester accepts: the lab's ledgers start in 2026; a
# clock reset to 1970 or a value near year 9999 is not a time.
EARLIEST_ROW_UTC = datetime(2000, 1, 1, tzinfo=timezone.utc)
LATEST_ROW_UTC = datetime(2100, 1, 1, tzinfo=timezone.utc)
QTY_KEY = "qty"
AMEND_KEYS = ("set_location", "set_command", "set_value")


@dataclass(frozen=True)
class Skip:
    """A row with no meaning for cloud stock. Recorded, never applied, never held."""
    reason: str


@dataclass(frozen=True)
class Hold:
    """A row the cloud will not apply without a person deciding."""
    kind: HoldKind
    reason: str


@dataclass(frozen=True)
class Intent:
    """What one ledger row asks for, read from its columns and nothing else."""
    verb: Verb
    event_id: str
    device_id: str
    user: str
    at: datetime
    value: str = ""                     # the scanned identifier, or the item_id of an item row
    location: str = ""                  # an upper-cased LOC- code, "" when none
    quantity: Decimal = DEFAULT_QUANTITY
    target: str = ""                    # the event_id a correction or confirmation names
    command: str = ""                   # an amend's or confirmation's replacement command
    item: Mapping[str, str] = field(default_factory=dict)   # an item row's columns


def parse_utc(value: str) -> datetime | None:
    """The contract's timestamp (YYYY-MM-DDTHH:MM:SSZ) inside the accepted years, or None.

    Never a guess at another format. A date outside EARLIEST_ROW_UTC ..
    LATEST_ROW_UTC (a reset clock, year 9999) is no date at all: arithmetic on
    it, such as the ambiguity window, would overflow.
    """
    try:
        at = datetime.strptime((value or "").strip(), CONTRACT_TS_FORMAT).replace(tzinfo=timezone.utc)
    except ValueError:
        return None
    return at if EARLIEST_ROW_UTC <= at < LATEST_ROW_UTC else None


def note_keys(notes: str) -> dict[str, str]:
    """``key=value`` pairs of a row's notes, separated by semicolons. Free prose is ignored."""
    out: dict[str, str] = {}
    for part in (notes or "").split(";"):
        key, sep, value = part.partition("=")
        if sep and key.strip():
            out[key.strip().lower()] = value.strip()
    return out


def row_quantity(notes: str) -> Decimal | Hold:
    """How many units a row moves: its ``qty=`` key when it has one, else one per scan."""
    raw = note_keys(notes).get(QTY_KEY)
    if raw is None:
        return DEFAULT_QUANTITY
    try:
        n = Decimal(raw)
    except InvalidOperation:
        return Hold(HoldKind.MALFORMED, f"qty={raw!r} is not a number")
    if not n.is_finite() or n <= 0:
        return Hold(HoldKind.MALFORMED, f"qty={raw!r} is not a positive quantity")
    if n > MAX_ROW_QUANTITY:
        return Hold(HoldKind.MALFORMED, f"qty={raw!r} is more than one scan may move ({MAX_ROW_QUANTITY})")
    return n


# -- step 1: classify ----------------------------------------------------------------

def classify_item_row(row: Mapping[str, str], device_id: str) -> Intent | Hold:
    at = parse_utc(row.get("datetime_utc", ""))
    if at is None:
        return Hold(HoldKind.MALFORMED, f"datetime_utc {row.get('datetime_utc')!r} is not in the contract format")
    item_id = (row.get("item_id") or "").strip()
    if not item_id:
        return Hold(HoldKind.MALFORMED, "the item row has no item_id")
    action = (row.get("action") or "").strip().lower()
    verbs = {"add": Verb.ITEM_ADD, "revise": Verb.ITEM_REVISE, "retire": Verb.ITEM_RETIRE}
    if action not in verbs:
        return Hold(HoldKind.UNSUPPORTED, f"item action {action!r} is not add, revise or retire")
    return Intent(verbs[action], row.get("event_id", ""), device_id, row.get("user", ""), at,
                  value=item_id, item=dict(row))


def classify_log_row(row: Mapping[str, str]) -> Intent | Hold | Skip:
    """Read one event row (manual section 2.2) as a request to the cloud.

    The status algorithm's own reading rules apply: a location with no command
    is a placement, ``count`` is a placement at the counted place, a row with
    neither says "seen, location not asserted" and moves nothing.
    """
    et = (row.get("event_type") or "").strip().lower()
    if et in CONTROL_TYPES:
        return Skip(f"{et} row: arms a device, carries no item")
    if et == "command":
        cmd = (row.get("command_context") or "").strip().lower()
        if cmd in AUDIT_ONLY_COMMANDS:
            return Skip(AUDIT_ONLY_COMMANDS[cmd])
        if cmd != MISSING_VERDICT:
            return Hold(HoldKind.UNSUPPORTED, f"command row {cmd!r} has no cloud meaning")
    if et in IDENTIFIER_TYPES_WITH_NO_STOCK_MEANING:
        return Skip("RFID observation: it informs status on the devices and never moves cloud stock")
    at = parse_utc(row.get("datetime_utc", ""))
    if at is None:
        return Hold(HoldKind.MALFORMED, f"datetime_utc {row.get('datetime_utc')!r} is not in the contract format")
    event_id, device_id = row.get("event_id", ""), row.get("device_id", "")
    user = (row.get("user") or "").strip()

    def make(verb: Verb, *, value: str = "", location: str = "", quantity: Decimal = DEFAULT_QUANTITY,
             target: str = "", command: str = "") -> Intent:
        return Intent(verb, event_id, device_id, user, at, value=value, location=location,
                      quantity=quantity, target=target, command=command)

    value = (row.get("value") or "").strip()
    loc = (row.get("location_context") or "").strip().upper()
    cmd = (row.get("command_context") or "").strip().lower()

    if et == "correction":
        if not value:
            return Hold(HoldKind.MALFORMED, "the correction names no target event_id")
        if cmd == "void":
            return make(Verb.VOID, target=value)
        if cmd == "amend":
            keys = note_keys(row.get("notes", ""))
            if keys.get("set_value"):
                return Hold(HoldKind.UNSUPPORTED, "an amend that re-points a scan at another item needs a person")
            return make(Verb.AMEND, target=value, location=(keys.get("set_location", loc)).upper(),
                        command=keys.get("set_command", "").lower())
        return Hold(HoldKind.UNSUPPORTED, f"correction verb {cmd!r} is not void or amend")
    if et == "confirmation":
        if not value:
            return Hold(HoldKind.MALFORMED, "the confirmation names no target event_id")
        return make(Verb.CONFIRM, target=value, location=loc, command=cmd)

    if not value:
        return Hold(HoldKind.MALFORMED, "the scan carries no value")
    if not cmd:
        if not loc:
            return Skip("seen, location not asserted: moves nothing")
        cmd = "place"
    verbs = {"place": Verb.PLACE, "count": Verb.COUNT, "checkout": Verb.CHECKOUT,
             "return": Verb.RETURN, "missing": Verb.MISSING}
    if cmd not in verbs:
        return Hold(HoldKind.UNSUPPORTED, f"command {cmd!r} has no cloud meaning")
    if verbs[cmd] in (Verb.PLACE, Verb.COUNT, Verb.MISSING) and not loc:
        return Hold(HoldKind.MALFORMED, f"a {cmd} with no location")
    qty = row_quantity(row.get("notes", ""))
    if isinstance(qty, Hold):
        return qty
    return make(verbs[cmd], value=value, location=loc, quantity=qty)


def apply_context(row: Mapping[str, str], correction: Intent) -> dict[str, str]:
    """A scan row as an amend or a confirmation says to read it: core/corrections.ts ``apply``, rule for rule.

    An amend replaces the location (a location makes a bare scan or a place a
    placement; an empty one un-places a placement) and may replace the command.
    A confirmation only completes a scan that had neither: it may say checkout
    or return, or supply the missing place. It never overrides a context.
    """
    out = dict(row)
    cmd = (out.get("command_context") or "").strip().lower()
    if correction.verb is Verb.AMEND:
        out["location_context"] = correction.location
        if correction.location and cmd in ("", "place"):
            out["command_context"] = "place"
        elif not correction.location and cmd == "place":
            out["command_context"] = ""
        if correction.command:
            out["command_context"] = correction.command
        return out
    if correction.verb is not Verb.CONFIRM:
        raise ValueError(f"{correction.verb} carries no context")
    if not (out.get("location_context") or "").strip() and not cmd:
        if correction.command in ("checkout", "return"):
            out["command_context"] = correction.command
        elif correction.location:
            out["location_context"] = correction.location
            out["command_context"] = "place"
    return out


# -- step 2: plan --------------------------------------------------------------------

@dataclass(frozen=True)
class Move:
    """One inventory event to write. ``quantity`` is always positive."""
    kind: Kind
    quantity: Decimal
    from_location: int | None = None
    to_location: int | None = None
    borrower: str | None = None
    # True when the event records a fact without changing a balance (a count).
    records_only: bool = False
    # The stock-out a return brings back.
    returns: str | None = None


@dataclass(frozen=True)
class NoOp:
    reason: str


def _held(stock: Mapping[int, Decimal]) -> dict[int, Decimal]:
    return {loc: n for loc, n in stock.items() if n > 0}


@dataclass(frozen=True)
class OpenCheckout:
    """The item's latest applied stock-out that nothing has returned yet."""
    event_id: str
    from_location: int | None
    quantity: Decimal


def plan_move(verb: Verb, quantity: Decimal, stock: Mapping[int, Decimal], location: int | None,
              open_checkout: OpenCheckout | None, user: str) -> Move | NoOp | Hold:
    """The inventory event that carries out a scan, given the item's stock per shelf now.

    ``location`` is the cloud location the row names (None when it names none);
    ``open_checkout`` is what a return can bring back. Never forces a negative
    balance, never picks one of several shelves, and never returns units that
    were not checked out.
    """
    held = _held(stock)
    if verb is Verb.PLACE:
        if location is None:
            raise ValueError(f"a {verb} needs a location")
        if location in held:
            return NoOp("already on that shelf in the cloud")
        if not held:
            # Placed while the cloud holds none: if it is out on loan, this is
            # the loan coming back, and a later return has nothing left to bring.
            if open_checkout is not None:
                return Move(Kind.STOCK_IN, min(quantity, open_checkout.quantity), to_location=location,
                            returns=open_checkout.event_id)
            return Move(Kind.STOCK_IN, quantity, to_location=location)
        if len(held) == 1:
            (src, n), = held.items()
            return Move(Kind.TRANSFER, min(quantity, n), from_location=src, to_location=location)
        return Hold(HoldKind.AMBIGUOUS_SHELF,
                    f"the cloud holds this item on {len(held)} shelves; which units moved is not known")
    if verb is Verb.COUNT:
        if location is None:
            raise ValueError(f"a {verb} needs a location")
        if location in held:
            return Move(Kind.CYCLE_COUNT, quantity, to_location=location, records_only=True)
        return Hold(HoldKind.COUNT_MISMATCH, "counted on a shelf where the cloud holds none of it")
    if verb is Verb.CHECKOUT:
        if location is not None and location in held:
            src = location
        elif len(held) == 1:
            (src,) = held
        elif not held:
            return Hold(HoldKind.INSUFFICIENT_STOCK, "the cloud holds none of this item to check out")
        else:
            return Hold(HoldKind.AMBIGUOUS_SHELF,
                        f"the cloud holds this item on {len(held)} shelves; which one it left is not known")
        if held[src] < quantity:
            return Hold(HoldKind.INSUFFICIENT_STOCK,
                        f"checking out {quantity} but the cloud holds {held[src]} on that shelf")
        return Move(Kind.STOCK_OUT, quantity, from_location=src, borrower=user or None)
    if verb is Verb.RETURN:
        if open_checkout is None:
            return Hold(HoldKind.NO_SHELF,
                        "returned, but the cloud has no checked-out units of it to bring back")
        dest = location if location is not None else open_checkout.from_location
        if dest is None:
            return Hold(HoldKind.NO_SHELF, "returned, but no shelf is known to return it to")
        return Move(Kind.STOCK_IN, min(quantity, open_checkout.quantity), to_location=dest,
                    returns=open_checkout.event_id)
    if verb is Verb.MISSING:
        return Hold(HoldKind.MISSING,
                    "counted missing: the cloud never removes stock on a ledger 'missing' by itself")
    raise ValueError(f"{verb} is not a stock verb")


@dataclass(frozen=True)
class Applied:
    """An inventory event already written, as far as reversing it needs."""
    kind: str
    quantity: Decimal
    from_location: int | None
    to_location: int | None


def plan_reversal(event: Applied, stock: Mapping[int, Decimal]) -> Move | NoOp | Hold:
    """The event that undoes ``event``, if the stock it needs is still there."""
    q = event.quantity
    have = _held(stock)
    kind = event.kind.upper()
    if kind == Kind.CYCLE_COUNT or q == 0:
        return NoOp("a count changed no balance")
    if kind in (Kind.STOCK_IN, "IMPORT") or (kind == "ADJUSTMENT" and event.to_location is not None):
        dest = event.to_location
        if dest is None or have.get(dest, Decimal(0)) < q:
            return Hold(HoldKind.REVERSAL_BLOCKED, "the units it added have moved on since")
        return Move(Kind.STOCK_OUT, q, from_location=dest)
    if kind == Kind.STOCK_OUT or kind == "ADJUSTMENT":
        if event.from_location is None:
            return Hold(HoldKind.REVERSAL_BLOCKED, "the shelf it took units from no longer exists")
        return Move(Kind.STOCK_IN, q, to_location=event.from_location)
    if kind == Kind.TRANSFER:
        if event.to_location is None or event.from_location is None:
            return Hold(HoldKind.REVERSAL_BLOCKED, "a shelf of the transfer no longer exists")
        if have.get(event.to_location, Decimal(0)) < q:
            return Hold(HoldKind.REVERSAL_BLOCKED, "the units it moved have moved on since")
        return Move(Kind.TRANSFER, q, from_location=event.to_location, to_location=event.from_location)
    return Hold(HoldKind.UNSUPPORTED, f"no reversal is defined for {event.kind}")


def plan_amend(event: Applied, new_location: int | None, stock: Mapping[int, Decimal]) -> Move | NoOp | Hold:
    """Re-point an applied placement at another shelf, as one transfer. None un-places it."""
    if new_location is None:
        return plan_reversal(event, stock)
    kind = event.kind.upper()
    if kind not in (Kind.STOCK_IN, Kind.TRANSFER) or event.to_location is None:
        return Hold(HoldKind.UNSUPPORTED, f"an amend of a {event.kind} needs a person")
    if new_location == event.to_location:
        return NoOp("the amend names the shelf it is already on")
    if _held(stock).get(event.to_location, Decimal(0)) < event.quantity:
        return Hold(HoldKind.REVERSAL_BLOCKED, "the units it placed have moved on since")
    return Move(Kind.TRANSFER, event.quantity, from_location=event.to_location, to_location=new_location)


# -- step 3: the ambiguity window ------------------------------------------------------

Outcome = tuple[str, str]


def outcome_of(command: str, location: str, user: str) -> Outcome | None:
    """A row's barcode outcome as core/status.ts outcomeOf reads it; None when it asserts nothing."""
    cmd = (command or "").strip().lower()
    loc = (location or "").strip().upper()
    if cmd == "count" or (not cmd and loc):
        cmd = "place"
    if cmd == "checkout":
        return ("checkout", user or "?")
    if cmd in ("place", "missing"):
        return (cmd, loc)
    if cmd == "return":
        return ("return", "")
    return None


def opposed(a: Outcome, b: Outcome) -> bool:
    """Do two outcomes contradict each other? A port of core/status.ts ``opposed``, rule for rule."""
    ka, kb = a[0], b[0]
    if ka == "checkout" or kb == "checkout":
        if ka == kb:
            return a[1] != b[1]
        return {ka, kb} != {"checkout", "missing"}
    if ka == "place" and kb == "place":
        return a[1] != b[1]
    if {ka, kb} == {"place", "missing"}:
        return a[1] == b[1]
    return False


@dataclass(frozen=True)
class Claim:
    """One whereabouts claim about an item, from any device, the cloud included."""
    event_id: str
    device_id: str
    at: datetime
    outcome: Outcome


def find_rivals(claim: Claim, others: Iterable[Claim], window_seconds: float) -> list[Claim]:
    """Claims from other devices inside the window that the new claim contradicts."""
    return sorted(
        (o for o in others
         if o.device_id != claim.device_id and o.event_id != claim.event_id
         and abs((o.at - claim.at).total_seconds()) <= window_seconds
         and opposed(o.outcome, claim.outcome)),
        key=lambda o: (o.at, o.device_id, o.event_id),
    )
