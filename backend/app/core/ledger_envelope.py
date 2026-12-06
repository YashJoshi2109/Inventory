"""ledger_envelope.py — the identity every inventory event needs to be mergeable.

The problem this solves
-----------------------
`InventoryEvent` is already an append-only ledger and its own docstring says
so. What it lacks is a *globally* unique identity: the primary key is an
autoincrement `Integer`, so this install and any other install both have rows
1, 2, 3. Two such histories cannot be unioned — every row collides with an
unrelated row that happens to share a number.

The RAID Lab platform's answer, which the RFID and Energy streams already
follow, is three fields:

    device_id    which install minted this row
    seq          that install's own monotonic counter
    event_id     device_id + "-" + zero-padded seq, globally unique

A merge is then a union deduplicated by `event_id`, ordered by
`(occurred_at, device_id, seq)`, and it is safe to run in any order, any
number of times, from any number of installs.

Why the database mints it, not this module
------------------------------------------
`InventoryEvent(...)` is constructed in six places across three services, and
a seventh will be added by whoever adds the next feature. A helper that each
site has to remember to call is a requirement living in prose, and the one
site that forgets produces rows with no identity — silently, because nothing
downstream looks until a merge is attempted.

So migration 013 installs a BEFORE INSERT trigger. Every path gets the
envelope: the services, the CSV importer, the sandbox seeder, a raw SQL
insert, and somebody typing into Supabase's SQL editor at two in the morning.
There is no way to opt out and no way to forget.

What lives here is the part that has to agree with the trigger: the *format*.
The functions below are pure and tested, and `test_ledger_envelope.py`
asserts the trigger's own output parses with them, so the SQL and the Python
cannot drift apart without a test going red.
"""
from __future__ import annotations

import re
from typing import NamedTuple, Optional

# One install's identifier. `INV` matches the platform's existing prefixes
# (NRG for energy, RDR for readers), and the suffix is random rather than
# sequential so that two installs created the same day do not collide.
DEVICE_PREFIX = "INV"
SEQ_WIDTH = 6
# The contract's datetime_utc (manual section 2): UTC, whole seconds, trailing Z.
CONTRACT_TS_FORMAT = "%Y-%m-%dT%H:%M:%SZ"

# device_id is [A-Z0-9-]; seq is the zero-padded tail after the LAST hyphen,
# so a device_id containing hyphens still parses.
EVENT_ID_RE = re.compile(r"^(?P<device_id>[A-Z0-9][A-Z0-9-]*)-(?P<seq>\d{%d,})$"
                         % SEQ_WIDTH)


class Envelope(NamedTuple):
    device_id: str
    seq: int


def format_event_id(device_id: str, seq: int) -> str:
    """The one definition of the composite key, matching migration 013's SQL.

    Zero-padded so that a plain lexicographic sort of event_ids from one
    device is also a chronological sort - which is what makes a CSV of them
    readable without parsing. Padding is a minimum, not a maximum: an install
    that passes 999,999 events keeps counting and its ids simply get longer.
    """
    if not device_id:
        raise ValueError("device_id is required; an event with no minter cannot be trusted")
    if seq < 1:
        raise ValueError(f"seq must be positive, got {seq}")
    return f"{device_id}-{seq:0{SEQ_WIDTH}d}"


def parse_event_id(event_id: str) -> Optional[Envelope]:
    """Split a composite key, or None if it is not one.

    Used to check that the database trigger and this module agree, and to
    recognise a foreign row during a merge.
    """
    match = EVENT_ID_RE.match(event_id or "")
    if not match:
        return None
    return Envelope(match.group("device_id"), int(match.group("seq")))


def is_local(event_id: str, device_id: str) -> bool:
    """Did this install mint this row?

    Trust follows which install minted the event_id, never what the row says
    about itself: a row arriving from elsewhere is a request until somebody
    with authority approves it. The baseline learned this after a
    hand-written CSV claiming `action=add` was applied without review.
    """
    parsed = parse_event_id(event_id)
    return parsed is not None and parsed.device_id == device_id


def merge_key(row) -> tuple:
    """Deterministic ordering for a union of several installs' events.

    `occurred_at` first so the timeline is right, then device_id and seq to
    break ties - two installs can genuinely record events in the same second
    and a merge must still produce one stable order on every machine.
    """
    def get(name):
        return row[name] if isinstance(row, dict) else getattr(row, name)
    return (str(get("occurred_at")), str(get("device_id")), int(get("seq")))


# ── Item identity ────────────────────────────────────────────────────────────
#
# AUTHORITY: sear-labs/raid-ledger-baseline, ledger.py - item_minter,
# format_item_id, parse_item_id. The master ledger mints and reads these, so
# this copy must agree with it string for string; the tests pin the same
# literal ids the baseline's tests do. Migration 014 holds the SQL copy, and a
# test compares it with this one across the pad width.
#
# The install's name is part of an item_id for the reason it is part of an
# event_id: a counter nobody owns gets used by everybody. The baseline minted
# ITM-0001 on two installs, and approving one replaced the other.

ITEM_ID_PREFIX = "ITM"
ITEM_ID_PAD = 4


def item_minter(device_id: str) -> str:
    """The install's part of an item_id: FA7535 for INV-FA7535.

    A hand-set device_id without the INV- prefix (INV01) is used whole.
    """
    d = (device_id or "").strip().upper()
    if not d:
        raise ValueError("an item_id needs the install that minted it")
    return d[len("INV-"):] if d.startswith("INV-") and len(d) > len("INV-") else d


def format_item_id(device_id: str, n: int) -> str:
    """ITM-<minter>-<n>. Padding is a minimum, not a ceiling."""
    if n < 1:
        raise ValueError(f"item numbers start at 1, got {n}")
    return f"{ITEM_ID_PREFIX}-{item_minter(device_id)}-{n:0{ITEM_ID_PAD}d}"


def parse_item_id(item_id: str) -> Optional[tuple[str, int]]:
    """-> (minter, n), with minter "" for a legacy ITM-0001; None if not an id."""
    s = (item_id or "").strip()
    head, _, tail = s.rpartition("-")
    if not tail.isdigit() or not (head == ITEM_ID_PREFIX
                                  or head.startswith(ITEM_ID_PREFIX + "-")):
        return None
    return head[len(ITEM_ID_PREFIX) + 1:], int(tail)
