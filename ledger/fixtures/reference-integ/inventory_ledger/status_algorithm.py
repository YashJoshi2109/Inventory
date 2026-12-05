"""
status_algorithm.py - the status algorithm, as a pure function of the ledgers.

    (item master, every event log, corrections) -> status table

Nothing here reads a file, a clock or a config: app.py gathers the merged
rows and the settings and passes them in, so the same input always gives the
same table, on every station, and it can be tested without starting a server.
TEAM_INSTRUCTIONS_INVENTORY.md section 4 is the specification; each rule below
names the part of it that it implements.

Output, one row per item: item_id, description, status, confidence,
last_event_id, last_seen_utc, last_user - plus the fields the station page,
raidctl and the reporting API already read (state, location, source,
conflict, last_seen). `status` is one of

    on-shelf-<location code>   a barcode placement
    in-zone-<location code>    an RFID observation
    checked-out-by-<user>
    conflict                   two stations disagree inside the ambiguity window
    unknown                    never seen, returned unplaced, seen unpaired,
                               counted missing, or lost by the reader

and `confidence` is one of

    high       a barcode placement and the reader agree
    medium     one source, nothing against it
    low        an unpaired or unconfirmed scan, or a conflict
    disputed   barcode and RFID disagree; the newer one is shown
"""
from datetime import datetime

import ledger as L

AUTHORITATIVE = ("place", "checkout", "return", "missing")
SKIP_TYPES = ("correction", "confirmation", "location", "command")
ITEM_EVENT_TYPES = ("gtin", "epc", "serial", "observation")


def order_key(ev):
    """Deterministic global order: (datetime_utc, device_id, seq)."""
    try:
        seq = int(ev.get("seq") or 0)
    except ValueError:
        seq = 0
    return (ev.get("datetime_utc", ""), ev.get("device_id", ""), seq)


def _epoch(stamp, cache):
    t = cache.get(stamp)
    if t is None:
        try:
            t = datetime.fromisoformat(stamp.replace("Z", "+00:00")).timestamp()
        except (ValueError, AttributeError):
            t = 0.0
        cache[stamp] = t
    return t


def rfid_confidence(value):
    """An observation's confidence as 0..1, or None when it carries none.

    reader_ledger writes 0..1; older and hand-written rows use 0..100.
    """
    try:
        c = float(value)
    except (TypeError, ValueError):
        return None
    return c / 100.0 if c > 1.0 else c


def corrections(events):
    """-> (voided ids, {target: amend row}, {target: confirmation row}).

    Corrections are applied last, whenever they were written: a `void` takes
    its target out of consideration, an `amend` replaces its target's
    location context. A void may target another correction, which undoes it;
    later corrections decide earlier ones, so they are read newest first.
    """
    corr = [e for e in events if e.get("event_type") == "correction"]
    voided = set()
    for c in reversed(corr):
        if c.get("event_id") in voided:
            continue
        if (c.get("command_context") or "").strip().lower() == "void":
            voided.add((c.get("value") or "").strip())
    amends, confirms = {}, {}
    for c in corr:
        if c.get("event_id") not in voided and \
                (c.get("command_context") or "").strip().lower() == "amend":
            amends[(c.get("value") or "").strip()] = c
    for e in events:
        if e.get("event_type") == "confirmation" and e.get("event_id") not in voided:
            confirms[(e.get("value") or "").strip()] = e
    return voided, amends, confirms


def make_resolver(by_id, ident):
    """A scanned or observed value -> the item it names, or None.

    Exact identifiers first (gtin, epc, serial, item_id, and the codes an
    item held before a relabel). Failing that, an SGTIN-96 EPC is decoded to
    GTIN + serial (Companion Book Sec.3.3) so a reader's observation lands on
    the item a barcode scan registered: the item whose GTIN and serial both
    match, or the only item with that GTIN when it carries no serial. Two
    items sharing a GTIN with no serial to tell them apart resolve to
    neither - a guess here would put one item's reads in another's history.
    """
    by_gtin = {}
    for it in by_id.values():
        g = (it.get("gtin") or "").strip()
        if g:
            by_gtin.setdefault(L.normalize_gtin(g) or g, []).append(it)
    cache = {}

    def resolve(value):
        val = (value or "").strip().upper()
        if val in cache:
            return cache[val]
        it = ident.get(val)
        if it is None:
            d = L.decode_sgtin96(val)
            if d:
                cands = by_gtin.get(d["gtin"], [])
                exact = [c for c in cands
                         if (c.get("serial_number") or "").strip() == d["serial"]]
                if len(exact) == 1:
                    it = exact[0]
                elif len(cands) == 1 and not (cands[0].get("serial_number") or "").strip():
                    it = cands[0]
        cache[val] = it
        return it
    return resolve


def _effective(ev, amends, confirms):
    """The event as the replay should read it, after amend / confirmation.

    An amend replaces the location context: a location makes it a
    placement, an empty one takes a placement back to a plain sighting. A
    confirmation carrying a location supplies the place an unpaired scan was
    missing; a confirmation never overrides a context the scan already had.
    """
    eid = ev.get("event_id", "")
    a = amends.get(eid)
    c = confirms.get(eid)
    if a is None and c is None:
        return ev
    ev = dict(ev)
    cmd = ev.get("command_context", "")
    if a is not None:
        loc = (a.get("location_context") or "").strip()
        ev["location_context"] = loc
        if loc and cmd in ("", "place"):
            ev["command_context"] = "place"
        elif not loc and cmd == "place":
            ev["command_context"] = ""
    elif not ev.get("location_context") and not cmd:
        # The station's confirm card can also say "checking out" or
        # "returned"; that action applies at the original scan's place.
        ccmd = (c.get("command_context") or "").strip()
        loc = (c.get("location_context") or "").strip()
        if ccmd in ("checkout", "return"):
            ev["command_context"] = ccmd
        elif loc:
            ev["location_context"], ev["command_context"] = loc, "place"
    return ev


def _outcome(ev):
    cmd = ev.get("command_context", "")
    if cmd == "checkout":
        return ("checkout", ev.get("user") or "?")
    if cmd in ("place", "missing"):
        return (cmd, (ev.get("location_context") or "").strip().upper())
    return (cmd, "")


def opposed(a, b):
    """Do two barcode outcomes contradict each other? place/take do; two
    placements on the same shelf, or a return then a placement, do not."""
    ka, kb = a[0], b[0]
    if "checkout" in (ka, kb):
        if ka == kb:
            return a[1] != b[1]
        return {ka, kb} != {"checkout", "missing"}
    if ka == kb == "place":
        return a[1] != b[1]
    if {ka, kb} == {"place", "missing"}:
        return a[1] == b[1]
    return False


def replay(by_id, ident, events, locations=None, ambiguity_s=10,
           rfid_min_confidence=0.0):
    """-> {"status": rows, "unknowns": events, "queue": conflict queue}.

    by_id / ident: the computed item master (app.item_registry).
    events: every event row from every device, in any order.
    locations: code (upper case) -> display name.
    """
    locations = locations or {}
    events = sorted(events, key=order_key)
    voided, amends, confirms = corrections(events)
    resolve = make_resolver(by_id, ident)
    stamps = {}
    state = {}
    unknowns = []

    def name(code):
        return locations.get(code.upper())

    for idx, raw in enumerate(events):
        et = raw.get("event_type", "")
        if et in SKIP_TYPES or raw.get("event_id") in voided:
            continue
        item = resolve(raw.get("value"))
        if item is None:
            if et in ITEM_EVENT_TYPES:
                unknowns.append(raw)
            continue
        ev = _effective(raw, amends, confirms)
        st = state.setdefault(item["item_id"], {"bc": None, "rf": None,
                                                "lost": None, "recent": [],
                                                "pairs": [], "pair_ts": 0.0})
        cmd = ev.get("command_context", "")
        if et == "observation":
            if (ev.get("notes") or "").strip().lower() == "lost":
                st["rf"], st["lost"] = None, (idx, ev)
            else:
                conf = rfid_confidence(ev.get("confidence"))
                if conf is not None and conf < rfid_min_confidence:
                    continue          # not confident: no claim, no sighting
                st["rf"] = (idx, ev)
        else:
            if not cmd and ev.get("location_context"):
                cmd = "place"         # a context with no command is a placement
                ev = dict(ev, command_context=cmd)
            if cmd in AUTHORITATIVE:
                ts = _epoch(ev.get("datetime_utc", ""), stamps)
                out, dev = _outcome(ev), ev.get("device_id", "")
                recent = [r for r in st["recent"] if ts - r[0] <= ambiguity_s]
                rivals = [r for r in recent if r[1] != dev and opposed(r[2], out)]
                if rivals:
                    st["pairs"] += [(r[3], ev) for r in rivals]
                    st["pair_ts"] = ts
                elif st["pairs"] and ts - st["pair_ts"] > ambiguity_s:
                    st["pairs"] = []  # a later, unambiguous event settles it
                st["recent"] = recent + [(ts, dev, out, ev)]
            if not cmd:
                # Unpaired: seen, but it says nothing about where. The last
                # barcode fact stands, with its uncertainty widened - a guess
                # at a place would be worse than an honest "low".
                st["bc"] = (st["bc"][0], st["bc"][1], True) if st["bc"] else (idx, ev, True)
            else:
                unconfirmed = ("unconfirmed" in (raw.get("notes") or "").lower()
                               and raw.get("event_id") not in confirms)
                st["bc"] = (idx, ev, unconfirmed)
        st["last"] = ev

    rows, queue = [], []
    for iid, it in sorted(by_id.items()):
        st = state.get(iid)
        row = {"item_id": iid, "description": it.get("description", ""),
               "category": it.get("category", ""), "gtin": it.get("gtin", ""),
               "serial_number": it.get("serial_number", ""), "epc": it.get("epc", ""),
               "status": "unknown", "state": "never seen", "location": "",
               "source": "", "confidence": "", "conflict": False,
               "last_event_id": "", "last_seen_utc": "", "last_seen": "",
               "last_user": ""}
        if st:
            last = st["last"]
            row.update(last_event_id=last.get("event_id", ""),
                       last_seen_utc=last.get("datetime_utc", ""),
                       last_seen=last.get("datetime_utc", ""),
                       last_user=last.get("user", "") or last.get("reader_id", ""))
            row.update(_blend(st, name))
            if st["pairs"]:
                ids = []
                for a, b in st["pairs"]:
                    for e in (a, b):
                        if e.get("event_id") not in ids:
                            ids.append(e.get("event_id"))
                sides = []
                for a, b in st["pairs"]:
                    for e in (a, b):
                        s = f"{_barcode_state(e, name)} ({e.get('device_id', '')})"
                        if s not in sides:
                            sides.append(s)
                row.update(status="conflict", conflict=True, location="",
                           confidence="low", source="barcode",
                           state="conflict: " + " vs ".join(sides))
                queue.append({"kind": "conflict", "item_id": iid,
                              "description": row["description"], "event_ids": ids,
                              "detail": row["state"]})
            elif row.pop("_disputed", None):
                queue.append({"kind": "disputed", "item_id": iid,
                              "description": row["description"],
                              "event_ids": row.pop("_dispute_ids"),
                              "detail": row.pop("_dispute_detail")})
        for k in ("_disputed", "_dispute_ids", "_dispute_detail"):
            row.pop(k, None)
        if it.get("action") == "retire":
            row.update(status="unknown", state="RETIRED", location="",
                       conflict=False)
        rows.append(row)
    return {"status": rows, "unknowns": unknowns, "queue": queue}


def _barcode_state(ev, name):
    cmd = ev.get("command_context", "")
    loc = ev.get("location_context", "") or ""
    if cmd == "checkout":
        return f"checked out by {ev.get('user') or '?'}"
    if cmd == "return":
        return "returned (unplaced)"
    if cmd == "missing":
        return f"missing from {name(loc) or loc} (cycle count)"
    if cmd == "place":
        return f"on {name(loc) or loc}"
    return "seen (location unknown)"


def _from_barcode(bc, name):
    _, ev, low = bc
    cmd = ev.get("command_context", "")
    loc = ev.get("location_context", "") or ""
    out = {"state": _barcode_state(ev, name), "source": "barcode",
           "location": "", "status": "unknown",
           "confidence": "low" if low else "medium"}
    if cmd == "checkout":
        out["status"] = f"checked-out-by-{ev.get('user') or '?'}"
    elif cmd == "place":
        out.update(status=f"on-shelf-{loc}", location=loc)
    elif cmd == "missing":
        out["source"] = "count"
    return out


def _from_rfid(rf, name):
    ev = rf[1]
    code = (ev.get("location_context") or "").strip()
    # One vocabulary for both sources: an unresolved code is shown verbatim
    # and flagged, never dressed up as a place the master knows.
    if not code:
        label = "unknown zone"
    else:
        label = name(code) or f"{code} (unknown location code)"
    return {"state": f"in {label}", "location": code, "source": "rfid",
            "status": f"in-zone-{code}" if code else "unknown",
            "confidence": "medium"}


def _blend(st, name):
    """Barcode and RFID into one answer (section 4, "Blend RFID observations").

    The reader's last confident observation, unless a later `lost` cleared
    it, is a claim that the item is in that zone now. Against a barcode
    placement or checkout it either corroborates (same place: confidence
    high) or contradicts - then the newer event is shown, confidence is
    `disputed`, and the pair goes to the queue. Never a silent pick.
    A barcode fact with no place (returned, seen unpaired) takes its place
    from the reader's claim.
    """
    bc, rf, lost = st["bc"], st["rf"], st["lost"]
    if rf is None:
        if lost and (bc is None or lost[0] > bc[0]):
            # The reader stopped hearing the tag: absent, not "somewhere".
            return {"state": "not detected", "location": "", "source": "rfid",
                    "status": "unknown", "confidence": "medium"}
        return _from_barcode(bc, name) if bc else {}
    if bc is None:
        return _from_rfid(rf, name)
    b, r = _from_barcode(bc, name), _from_rfid(rf, name)
    cmd = bc[1].get("command_context", "")
    zone = r["location"].upper()
    if cmd == "place" and b["location"].upper() == zone:
        out = b if bc[0] > rf[0] else r
        return dict(out, confidence="high")
    contradicts = (cmd in ("place", "checkout")
                   or (cmd == "missing"
                       and (bc[1].get("location_context") or "").upper() == zone))
    if not contradicts:
        # The barcode says nothing about where; the reader does.
        return dict(r, confidence="medium" if rf[0] > bc[0] else "low")
    newer = b if bc[0] > rf[0] else r
    return dict(newer, confidence="disputed", _disputed=True,
                _dispute_ids=[bc[1].get("event_id", ""), rf[1].get("event_id", "")],
                _dispute_detail=f"barcode: {b['state']}; rfid: {r['state']}")


def item_history(item_id, by_id, ident, events):
    """Every event that names this item, oldest first, whichever way it was
    identified - a barcode scan by GTIN or serial, an RFID observation by
    its EPC or by the SGTIN-96 decode of it. One item, one history.

    Voided events stay in the list, marked: the ledger is never edited, and
    the station shows a correction as a strikethrough, not a deletion.
    """
    if item_id not in by_id:
        return None
    events = sorted(events, key=order_key)
    voided, amends, _ = corrections(events)
    resolve = make_resolver(by_id, ident)
    out = []
    for ev in events:
        if ev.get("event_type") in SKIP_TYPES:
            continue
        it = resolve(ev.get("value"))
        if it is None or it.get("item_id") != item_id:
            continue
        row = dict(ev)
        row["source"] = "rfid" if ev.get("event_type") == "observation" else "barcode"
        row["voided"] = ev.get("event_id") in voided
        row["amended"] = ev.get("event_id") in amends
        out.append(row)
    return out
