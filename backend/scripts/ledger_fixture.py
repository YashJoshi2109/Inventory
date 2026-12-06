"""A small lab inventory in production's shape, for tests and the phone e2e run.

Shaped on the production database as it stood on 2026-12-06 (counts only were
read, never copied): one area, "Woolf Hall SEAR Lab"; shelves coded A1, B1...
with printed QR labels `LOC:A1`; real items whose only barcodes are 22-hex
`E280...` code128 values; sandbox clones of the same items, owned by a user,
carrying GTIN-14s and SGTIN-96 EPCs; and the event mix production holds
(stock in, stock out, transfer), plus the kinds production has not used yet
(adjustment, cycle count, import) so every mapping is exercised.

Every value here is invented. Nothing is read from production.

    seed(conn)  -> dict of the ids it created, keyed by a short name

Idempotent by SKU: seeding twice adds nothing the second time. The
inventory_events triggers mint each event's envelope, and the ledger outbox
triggers (migration 017) enqueue the real rows, exactly as in production.
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone

from sqlalchemy import text
from sqlalchemy.engine import Connection

T0 = datetime(2026, 10, 1, 15, 0, 0, tzinfo=timezone.utc)

SHELVES = [("A1", "Shelf A1"), ("A2", "Shelf A2"), ("B1", "Shelf B1"), ("C1", "Shelf C1"),
           ("D2", "Shelf D2"), ("F1", "Shelf F1"), ("G3", "Shelf G3")]
LABELLED = {"A1", "A2", "B1", "C1", "D2"}      # production: 10 of 16 shelves have a printed QR

# sku, name, category, barcodes [(value, type, primary)]
REAL_ITEMS = [
    ("IT-STO-HDD-001", "Hard disk drive", "IT & Networking",
     [("E280111222233344440027", "qr+code128", True)]),
    ("FE-IR-THERM-001", "Infrared body thermometer", "Field & Test Equipment",
     [("E280111222233344440028", "qr+code128", True)]),
    ("PR-ZEBRA170-001", "Zebra label printer", "Printing & Scanning",
     [("E280111222233344440030", "qr+code128", True), ("E280111222233344440001", "code128", False)]),
    ("WC-WALKIE-001", "Walkie talkie", "Wearables & Communications",
     [("E280111222233344440031", "qr+code128", True)]),
    ("FE-BLACKBOX-001", "Field black box", "Field & Test Equipment",
     [("E280111222233344440032", "qr+code128", True)]),
    ("SUP-BROWNBOX-001", "Brown shipping box", "General Supplies",
     [("00012345678905", "code128", True)]),            # a real GTIN, check digit valid
    ("IT-RFID-ANT-001", "RFID patch antenna", "IT & Networking",
     [("3074257BF7194E4000001A85", "rfid_epc", True), ("SEAR017", "qr", False)]),  # SGTIN-96
    ("IT-STO-HDD-002", "Spare hard disk drive", "IT & Networking", []),     # no barcode yet
    ("FE-SCOPE-PROBE-001", "Oscilloscope probe kit", "Field & Test Equipment",
     [("E280111222233344440040", "qr+code128", True)]),                    # stock with no events
]


def gtin(body13: str) -> str:
    """A GTIN-14 with its check digit (GS1 mod-10)."""
    total = sum(int(d) * (3 if i % 2 == 0 else 1) for i, d in enumerate(body13))
    return body13 + str((10 - total % 10) % 10)


def _one(conn: Connection, sql: str, **params):
    return conn.execute(text(sql), params).scalar()


def seed(conn: Connection, actor_username: str = "lab-manager") -> dict[str, int]:
    ids: dict[str, int] = {}
    actor = _one(conn, "SELECT id FROM users WHERE username = :u", u=actor_username)
    if actor is None:
        actor = _one(conn, """
            INSERT INTO users (email, username, full_name, hashed_password, is_active, is_superuser,
                               email_verified, sandbox_seeded)
            VALUES (:e, :u, :u, 'x', true, false, true, false) RETURNING id
        """, e=f"{actor_username}@example.edu", u=actor_username)
    ids["actor"] = actor
    sandbox_owner = _one(conn, "SELECT id FROM users WHERE username = 'sandbox-visitor'")
    if sandbox_owner is None:
        sandbox_owner = _one(conn, """
            INSERT INTO users (email, username, full_name, hashed_password, is_active, is_superuser,
                               email_verified, sandbox_seeded)
            VALUES ('sandbox-visitor@example.edu', 'sandbox-visitor', 'Sandbox visitor', 'x',
                    true, false, true, true) RETURNING id
        """)
    ids["sandbox_owner"] = sandbox_owner

    if _one(conn, "SELECT id FROM items WHERE sku = :s", s=REAL_ITEMS[0][0]) is not None:
        for sku, *_ in REAL_ITEMS:
            ids[sku] = _one(conn, "SELECT id FROM items WHERE sku = :s", s=sku)
        for code, _ in SHELVES:
            ids[code] = _one(conn, "SELECT id FROM locations WHERE code = :c", c=code)
        return ids

    area = _one(conn, "SELECT id FROM areas WHERE code = 'WOOLF-HALL'") or _one(conn, """
        INSERT INTO areas (code, name, building, room, is_active)
        VALUES ('WOOLF-HALL', 'Woolf Hall SEAR Lab', 'Woolf Hall', '411', true) RETURNING id
    """)
    sbx_area = _one(conn, """
        INSERT INTO areas (code, name, is_active, owner_id)
        VALUES (:c, 'Woolf Hall SEAR Lab', true, :o) RETURNING id
    """, c=f"WOOLF-HALL-SBX{sandbox_owner}", o=sandbox_owner)
    for code, name in SHELVES:
        loc = _one(conn, """
            INSERT INTO locations (area_id, code, name, shelf, is_active)
            VALUES (:a, :c, :n, :c, true) RETURNING id
        """, a=area, c=code, n=name)
        ids[code] = loc
        if code in LABELLED:
            conn.execute(text("""
                INSERT INTO location_barcodes (location_id, barcode_value, barcode_type, label_printed)
                VALUES (:l, :v, 'qr', true)
            """), {"l": loc, "v": f"LOC:{code}"})
        _one(conn, """
            INSERT INTO locations (area_id, code, name, is_active, owner_id)
            VALUES (:a, :c, :n, true, :o) RETURNING id
        """, a=sbx_area, c=f"{code}-SBX{sandbox_owner}", n=name, o=sandbox_owner)

    cats: dict[str, int] = {}
    for _, _, cat, _ in REAL_ITEMS:
        if cat not in cats:
            cats[cat] = _one(conn, "SELECT id FROM categories WHERE name = :n AND owner_id IS NULL", n=cat) or _one(
                conn, "INSERT INTO categories (name, item_type) VALUES (:n, 'equipment') RETURNING id", n=cat)

    for n, (sku, name, cat, barcodes) in enumerate(REAL_ITEMS):
        created = T0 + timedelta(minutes=n)
        item = _one(conn, """
            INSERT INTO items (sku, name, category_id, unit, unit_cost, sale_price, reorder_level,
                               reorder_qty, lead_days, is_active, is_serialized, created_at, updated_at)
            VALUES (:s, :n, :c, 'pcs', 0, 0, 0, 0, 7, true, false, :t, :t) RETURNING id
        """, s=sku, n=name, c=cats[cat], t=created)
        ids[sku] = item
        for value, btype, primary in barcodes:
            conn.execute(text("""
                INSERT INTO item_barcodes (item_id, barcode_type, barcode_value, is_primary, label_printed)
                VALUES (:i, :t, :v, :p, false)
            """), {"i": item, "t": btype, "v": value, "p": primary})
        # The sandbox clone: owner-scoped, with the identifier shapes production's clones carry.
        clone = _one(conn, """
            INSERT INTO items (sku, name, unit, unit_cost, sale_price, reorder_level, reorder_qty,
                               lead_days, is_active, is_serialized, owner_id)
            VALUES (:s, :n, 'pcs', 0, 0, 0, 0, 7, true, false, :o) RETURNING id
        """, s=f"SBX-{sku}-{sandbox_owner}", n=name, o=sandbox_owner)
        conn.execute(text("""
            INSERT INTO item_barcodes (item_id, barcode_type, barcode_value, is_primary, label_printed)
            VALUES (:i, 'code128', :v, true, false)
        """), {"i": clone, "v": gtin(f"0024204115{100 + n:03d}")})
        conn.execute(text("""
            INSERT INTO inventory_events (event_kind, item_id, to_location_id, quantity, actor_id,
                                          source, requires_override, occurred_at)
            VALUES ('STOCK_IN', :i, NULL, 1, :a, 'manual', false, :t)
        """), {"i": clone, "a": sandbox_owner, "t": created})

    # Balances the stock service would hold after these events, written to
    # stock_levels at the end as production's are: kept in step with the events.
    balances: dict[tuple[str, str], float] = {}
    last_at: dict[tuple[str, str], datetime] = {}

    def ev(kind: str, sku: str, minutes: int, q: float, frm: str | None = None, to: str | None = None,
           source: str = "manual", reason: str | None = None) -> None:
        at = T0 + timedelta(hours=1, minutes=minutes)
        if kind != "CYCLE_COUNT":
            for code, sign in ((frm, -1), (to, 1)):
                if code:
                    balances[(sku, code)] = balances.get((sku, code), 0) + sign * q
                    last_at[(sku, code)] = at
        conn.execute(text("""
            INSERT INTO inventory_events (event_kind, item_id, from_location_id, to_location_id,
                                          quantity, actor_id, source, reason, requires_override,
                                          occurred_at)
            VALUES (:k, :i, :f, :t, :q, :a, :s, :r, false, :at)
        """), {"k": kind, "i": ids[sku], "f": ids[frm] if frm else None, "t": ids[to] if to else None,
               "q": q, "a": actor, "s": source, "r": reason, "at": T0 + timedelta(hours=1, minutes=minutes)})

    ev("STOCK_IN", "IT-STO-HDD-001", 0, 2, to="A1", source="scan")
    ev("STOCK_IN", "FE-IR-THERM-001", 1, 10, to="B1", source="scan")
    ev("TRANSFER", "FE-IR-THERM-001", 2, 3, frm="B1", to="C1", source="scan")       # partial: 7 stay on B1
    ev("STOCK_IN", "PR-ZEBRA170-001", 3, 1, to="A2")
    ev("TRANSFER", "PR-ZEBRA170-001", 4, 1, frm="A2", to="D2", source="scan")        # the whole unit moves
    ev("STOCK_IN", "WC-WALKIE-001", 5, 4, to="F1")
    ev("STOCK_OUT", "WC-WALKIE-001", 6, 1, frm="F1", source="smart_scan", reason="Smart scan removal")
    ev("STOCK_IN", "FE-BLACKBOX-001", 7, 3, to="G3")
    ev("STOCK_OUT", "FE-BLACKBOX-001", 8, 3, frm="G3", reason="Manual removal")      # none left anywhere
    ev("STOCK_IN", "SUP-BROWNBOX-001", 9, 5, to="A1")
    ev("STOCK_IN", "SUP-BROWNBOX-001", 10, 2, to="B1")
    ev("STOCK_OUT", "SUP-BROWNBOX-001", 11, 5, frm="A1", source="scan")              # the rest are on B1
    ev("IMPORT", "IT-RFID-ANT-001", 12, 1, to="C1", source="import")
    ev("ADJUSTMENT", "IT-RFID-ANT-001", 13, 1, to="C1", reason="found during audit")
    ev("CYCLE_COUNT", "IT-RFID-ANT-001", 14, 2, to="C1")
    for (sku, code), q in sorted(balances.items()):
        conn.execute(text("""
            INSERT INTO stock_levels (item_id, location_id, quantity, last_event_at)
            VALUES (:i, :l, :q, :t)
        """), {"i": ids[sku], "l": ids[code], "q": q, "t": last_at[(sku, code)]})
    # Production holds stock rows no event ever wrote (a seed or an import):
    # 15 of its 27 real stock rows. This is one.
    conn.execute(text("""
        INSERT INTO stock_levels (item_id, location_id, quantity, last_event_at)
        VALUES (:i, :l, 3, :t)
    """), {"i": ids["FE-SCOPE-PROBE-001"], "l": ids["D2"], "t": T0})
    return ids


# What status the ledger should derive for each real item after seeding:
# ledger location code, or None for no claim (unknown).
EXPECTED_LOCATION = {
    "IT-STO-HDD-001": "LOC-A1",
    "FE-IR-THERM-001": "LOC-C1",      # the last placement; 7 units remain on B1 (see notes)
    "PR-ZEBRA170-001": "LOC-D2",
    "WC-WALKIE-001": "LOC-F1",        # 3 remain there after one left
    "FE-BLACKBOX-001": "LOC-G3",      # none left: no claim made, the last place stands, low confidence
    "SUP-BROWNBOX-001": "LOC-B1",     # all that is left is on B1
    "IT-RFID-ANT-001": "LOC-C1",
    "IT-STO-HDD-002": None,           # never stocked
    "FE-SCOPE-PROBE-001": "LOC-D2",   # an opening balance: stock with no event history
}
