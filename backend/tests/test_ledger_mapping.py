"""Ledger rows -> cloud stock: the pure decisions (app/services/ledger_mapping.py).

Each test states one row of the mapping table in docs/LEDGER_CLOUD_BRIDGE.md
("Ledger -> cloud: the mapping"). No database: these run everywhere.
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from decimal import Decimal

import pytest

from app.services import ledger_mapping as m
from app.services import ledger_publisher as pub
from app.services.ledger_mapping import Hold, HoldKind, Kind, Move, NoOp, Skip, Verb

T = datetime(2026, 12, 6, 10, 0, 0, tzinfo=timezone.utc)
A, B, C = 1, 2, 3


def row(**kw: str) -> dict[str, str]:
    base = {c: "" for c in pub.EVENT_COLUMNS}
    base.update(event_id="PHONE1-000001", device_id="PHONE1", seq="1", user="maria",
                datetime_utc="2026-12-06T10:00:00Z", event_type="gtin", value="E280111222233344440031")
    base.update(kw)
    return base


# -- classify ------------------------------------------------------------------------

@pytest.mark.parametrize("cmd,loc,verb", [
    ("place", "LOC-A1", Verb.PLACE),
    ("", "loc-a1", Verb.PLACE),               # a location with no command is a placement
    ("count", "LOC-A1", Verb.COUNT),
    ("checkout", "", Verb.CHECKOUT),
    ("return", "", Verb.RETURN),
    ("missing", "LOC-A1", Verb.MISSING),
])
def test_a_scan_reads_as_the_status_algorithm_reads_it(cmd, loc, verb):
    got = m.classify_log_row(row(command_context=cmd, location_context=loc))
    assert isinstance(got, m.Intent)
    assert (got.verb, got.location, got.quantity) == (verb, loc.upper(), Decimal(1))
    assert got.at == T and got.user == "maria"


def test_a_scan_with_no_place_and_no_command_moves_nothing():
    assert m.classify_log_row(row()) == Skip("seen, location not asserted: moves nothing")


@pytest.mark.parametrize("et", ["location", "command", "observation"])
def test_control_rows_and_rfid_observations_never_move_stock(et):
    assert isinstance(m.classify_log_row(row(event_type=et, location_context="LOC-A1")), Skip)


def test_a_stock_row_from_a_device_is_held_never_applied():
    # The cloud never ingests its own rows; a stock row from anyone else counts nothing.
    stock = pub.stock_row("PHONE1-000009", "PHONE1", 9, T, "ITM-X-0001", {"LOC-A1": Decimal(2)}, "pcs")
    got = m.classify_log_row(stock)
    assert isinstance(got, Hold) and got.kind is HoldKind.UNSUPPORTED


def test_a_row_may_carry_its_own_count():
    got = m.classify_log_row(row(command_context="place", location_context="LOC-A1", notes="qty=3; bulk"))
    assert isinstance(got, m.Intent) and got.quantity == Decimal(3)


@pytest.mark.parametrize("notes", ["qty=0", "qty=-2", "qty=many", "qty=NaN", "qty=Infinity", "qty=10001"])
def test_a_bad_count_is_held_not_guessed(notes):
    got = m.classify_log_row(row(command_context="place", location_context="LOC-A1", notes=notes))
    assert isinstance(got, Hold) and got.kind is HoldKind.MALFORMED


@pytest.mark.parametrize("ts", ["", "2026-12-06 10:00:00", "2026-12-06T10:00:00+00:00", "yesterday",
                                "9999-12-31T23:59:59Z", "0001-01-01T00:00:00Z", "1970-01-01T00:00:00Z"])
def test_a_timestamp_outside_the_contract_is_held(ts):
    got = m.classify_log_row(row(datetime_utc=ts, command_context="place", location_context="LOC-A1"))
    assert isinstance(got, Hold) and got.kind is HoldKind.MALFORMED


def test_a_place_or_count_needs_a_location_and_an_unknown_command_is_held():
    assert isinstance(m.classify_log_row(row(command_context="count")), Hold)
    held = m.classify_log_row(row(command_context="teleport", location_context="LOC-A1"))
    assert isinstance(held, Hold) and held.kind is HoldKind.UNSUPPORTED


def test_corrections_and_confirmations_name_their_target():
    void = m.classify_log_row(row(event_type="correction", value="PHONE1-000001", command_context="void"))
    assert isinstance(void, m.Intent) and (void.verb, void.target) == (Verb.VOID, "PHONE1-000001")
    amend = m.classify_log_row(row(event_type="correction", value="PHONE1-000001", command_context="amend",
                                   location_context="LOC-A1", notes="set_location=loc-b1; fat finger"))
    assert isinstance(amend, m.Intent) and (amend.verb, amend.location) == (Verb.AMEND, "LOC-B1")
    confirm = m.classify_log_row(row(event_type="confirmation", value="PHONE1-000001", location_context="LOC-C1"))
    assert isinstance(confirm, m.Intent) and (confirm.verb, confirm.location) == (Verb.CONFIRM, "LOC-C1")


def test_an_amend_that_repoints_the_item_needs_a_person():
    got = m.classify_log_row(row(event_type="correction", value="PHONE1-000001", command_context="amend",
                                 notes="set_value=SN-2"))
    assert isinstance(got, Hold) and got.kind is HoldKind.UNSUPPORTED


def test_item_rows_classify_by_action():
    item = {"event_id": "PHONE1-I-000001", "item_id": "ITM-PHONE1-0001", "action": "add",
            "description": "Scope", "category": "Field", "gtin": "", "serial_number": "SN-1", "epc": "",
            "user": "maria", "datetime_utc": "2026-12-06T10:00:00Z"}
    got = m.classify_item_row(item, "PHONE1")
    assert isinstance(got, m.Intent) and (got.verb, got.value) == (Verb.ITEM_ADD, "ITM-PHONE1-0001")
    assert isinstance(m.classify_item_row({**item, "action": "merge"}, "PHONE1"), Hold)
    assert isinstance(m.classify_item_row({**item, "item_id": ""}, "PHONE1"), Hold)


def correction(**kw: str) -> m.Intent:
    got = m.classify_log_row(row(value="PHONE1-000001", **kw))
    assert isinstance(got, m.Intent)
    return got


def test_an_amend_reads_a_scan_as_core_corrections_apply_does():
    placed = row(command_context="place", location_context="LOC-A1")
    moved = m.apply_context(placed, correction(event_type="correction", command_context="amend",
                                               location_context="LOC-B1"))
    assert (moved["location_context"], moved["command_context"]) == ("LOC-B1", "place")
    unplaced = m.apply_context(placed, correction(event_type="correction", command_context="amend"))
    assert (unplaced["location_context"], unplaced["command_context"]) == ("", "")
    out = m.apply_context(placed, correction(event_type="correction", command_context="amend",
                                             notes="set_command=checkout"))
    assert out["command_context"] == "checkout"


def test_a_confirmation_only_completes_a_bare_scan():
    bare = row()
    assert m.apply_context(bare, correction(event_type="confirmation", location_context="LOC-C1"))[
        "command_context"] == "place"
    assert m.apply_context(bare, correction(event_type="confirmation", command_context="checkout"))[
        "command_context"] == "checkout"
    placed = row(command_context="place", location_context="LOC-A1")
    assert m.apply_context(placed, correction(event_type="confirmation", location_context="LOC-C1")) == placed
    with pytest.raises(ValueError):
        m.apply_context(bare, correction(event_type="correction", command_context="void"))


# -- plan ------------------------------------------------------------------------------

def plan(verb, stock, loc=None, last_out=None, q=Decimal(1)):
    return m.plan_move(verb, q, {k: Decimal(v) for k, v in stock.items()}, loc, last_out, "maria")


def test_place_on_the_shelf_it_is_on_is_a_noop():
    assert isinstance(plan(Verb.PLACE, {A: 1}, loc=A), NoOp)


def test_place_with_no_stock_anywhere_is_a_stock_in():
    assert plan(Verb.PLACE, {}, loc=B) == Move(Kind.STOCK_IN, Decimal(1), to_location=B)
    assert plan(Verb.PLACE, {A: 0}, loc=B) == Move(Kind.STOCK_IN, Decimal(1), to_location=B)


def test_place_from_the_one_shelf_holding_it_is_a_transfer_of_at_most_what_is_there():
    assert plan(Verb.PLACE, {A: 1}, loc=B) == Move(Kind.TRANSFER, Decimal(1), from_location=A, to_location=B)
    assert plan(Verb.PLACE, {A: 2}, loc=B, q=Decimal(5)) == Move(Kind.TRANSFER, Decimal(2), A, B)


def test_place_when_units_sit_on_several_shelves_is_held():
    got = plan(Verb.PLACE, {A: 1, B: 1}, loc=C)
    assert isinstance(got, Hold) and got.kind is HoldKind.AMBIGUOUS_SHELF


def test_count_records_only_where_the_cloud_has_it_else_it_is_held():
    assert plan(Verb.COUNT, {A: 3}, loc=A) == Move(Kind.CYCLE_COUNT, Decimal(1), to_location=A, records_only=True)
    got = plan(Verb.COUNT, {A: 3}, loc=B)
    assert isinstance(got, Hold) and got.kind is HoldKind.COUNT_MISMATCH


def test_checkout_takes_from_the_one_shelf_with_the_borrower_and_never_goes_negative():
    assert plan(Verb.CHECKOUT, {A: 1}) == Move(Kind.STOCK_OUT, Decimal(1), from_location=A, borrower="maria")
    assert plan(Verb.CHECKOUT, {A: 1, B: 1}, loc=B).from_location == B
    for stock, kind in (({}, HoldKind.INSUFFICIENT_STOCK), ({A: 1, B: 1}, HoldKind.AMBIGUOUS_SHELF)):
        got = plan(Verb.CHECKOUT, stock)
        assert isinstance(got, Hold) and got.kind is kind
    short = plan(Verb.CHECKOUT, {A: 1}, q=Decimal(2))
    assert isinstance(short, Hold) and short.kind is HoldKind.INSUFFICIENT_STOCK


def test_return_brings_back_an_open_checkout_only():
    out = m.OpenCheckout("PHONE1-000003", A, Decimal(1))
    assert plan(Verb.RETURN, {}, last_out=out) == Move(Kind.STOCK_IN, Decimal(1), to_location=A,
                                                       returns="PHONE1-000003")
    assert plan(Verb.RETURN, {}, loc=B, last_out=out).to_location == B
    # Never more than was checked out.
    assert plan(Verb.RETURN, {}, last_out=out, q=Decimal(5)).quantity == Decimal(1)
    # No applied, unreturned check-out: nothing to bring back, so nothing is invented.
    got = plan(Verb.RETURN, {})
    assert isinstance(got, Hold) and got.kind is HoldKind.NO_SHELF
    shelfless = plan(Verb.RETURN, {}, last_out=m.OpenCheckout("X-000001", None, Decimal(1)))
    assert isinstance(shelfless, Hold) and shelfless.kind is HoldKind.NO_SHELF


def test_placing_an_item_out_on_loan_brings_the_loan_back():
    out = m.OpenCheckout("DESK1-000002", A, Decimal(1))
    assert plan(Verb.PLACE, {}, loc=C, last_out=out) == Move(Kind.STOCK_IN, Decimal(1), to_location=C,
                                                             returns="DESK1-000002")
    assert plan(Verb.PLACE, {}, loc=C) == Move(Kind.STOCK_IN, Decimal(1), to_location=C)


def test_only_the_clouds_stock_rows_count_in_the_resync_view():
    from app.services.ledger_view import latest_stock
    real = pub.stock_row("INV-X-000009", "INV-X", 9, T, "ITM-X-0001", {"LOC-A1": Decimal(3)}, "pcs")
    forged = pub.stock_row("PHONE1-000009", "PHONE1", 9, T + timedelta(days=365), "ITM-X-0001",
                           {"LOC-Z9": Decimal(99)}, "pcs")
    assert latest_stock([real, forged], "INV-X") == {"ITM-X-0001": {"LOC-A1": Decimal(3)}}


def test_missing_never_removes_stock_by_itself():
    got = plan(Verb.MISSING, {A: 1}, loc=A)
    assert isinstance(got, Hold) and got.kind is HoldKind.MISSING


def test_place_and_count_without_a_location_are_programming_errors():
    with pytest.raises(ValueError):
        plan(Verb.PLACE, {A: 1})


# -- reversal and amend -----------------------------------------------------------------

def applied(kind, q=1, frm=None, to=None):
    return m.Applied(kind, Decimal(q), frm, to)


@pytest.mark.parametrize("event,stock,expected", [
    (applied("STOCK_IN", to=A), {A: 1}, Move(Kind.STOCK_OUT, Decimal(1), from_location=A)),
    (applied("STOCK_OUT", frm=A), {}, Move(Kind.STOCK_IN, Decimal(1), to_location=A)),
    (applied("TRANSFER", frm=A, to=B), {B: 1}, Move(Kind.TRANSFER, Decimal(1), from_location=B, to_location=A)),
    (applied("IMPORT", 2, to=A), {A: 2}, Move(Kind.STOCK_OUT, Decimal(2), from_location=A)),
])
def test_a_void_is_undone_by_the_inverse_event(event, stock, expected):
    assert m.plan_reversal(event, {k: Decimal(v) for k, v in stock.items()}) == expected


def test_a_reversal_that_needs_units_that_moved_on_is_held():
    got = m.plan_reversal(applied("TRANSFER", frm=A, to=B), {C: Decimal(1)})
    assert isinstance(got, Hold) and got.kind is HoldKind.REVERSAL_BLOCKED
    assert isinstance(m.plan_reversal(applied("CYCLE_COUNT", to=A), {}), NoOp)


def test_an_amend_moves_the_placement_as_one_transfer():
    got = m.plan_amend(applied("TRANSFER", frm=A, to=B), C, {B: Decimal(1)})
    assert got == Move(Kind.TRANSFER, Decimal(1), from_location=B, to_location=C)
    assert isinstance(m.plan_amend(applied("STOCK_IN", to=B), B, {B: Decimal(1)}), NoOp)
    assert m.plan_amend(applied("STOCK_IN", to=B), None, {B: Decimal(1)}) == Move(
        Kind.STOCK_OUT, Decimal(1), from_location=B)
    assert isinstance(m.plan_amend(applied("STOCK_OUT", frm=A), C, {}), Hold)


# -- the ambiguity window ----------------------------------------------------------------

@pytest.mark.parametrize("a,b,expected", [
    (("place", "LOC-A1"), ("place", "LOC-B1"), True),
    (("place", "LOC-A1"), ("place", "LOC-A1"), False),
    (("checkout", "maria"), ("place", "LOC-A1"), True),
    (("checkout", "maria"), ("checkout", "maria"), False),
    (("checkout", "maria"), ("checkout", "ali"), True),
    (("checkout", "maria"), ("missing", "LOC-A1"), False),
    (("place", "LOC-A1"), ("missing", "LOC-A1"), True),
    (("place", "LOC-A1"), ("missing", "LOC-B1"), False),
    (("return", ""), ("place", "LOC-A1"), False),
])
def test_opposed_is_the_status_algorithms_rule(a, b, expected):
    assert m.opposed(a, b) is expected
    assert m.opposed(b, a) is expected


def claim(eid, dev, seconds, oc):
    return m.Claim(eid, dev, T + timedelta(seconds=seconds), oc)


def test_rivals_are_other_devices_inside_the_window_that_disagree():
    new = claim("D-1", "DESK", 0, ("place", "LOC-B1"))
    others = [
        claim("P-1", "PHONE", -4, ("place", "LOC-A1")),     # rival
        claim("P-2", "PHONE", 11, ("place", "LOC-C1")),     # outside 10 s
        claim("D-0", "DESK", -2, ("place", "LOC-C1")),      # same device: a person changing their mind
        claim("P-3", "PHONE", 3, ("place", "LOC-B1")),      # agrees
        claim("C-1", "INV-CLOUD", 9, ("checkout", "ali")),  # the cloud is a device too
    ]
    assert [r.event_id for r in m.find_rivals(new, others, 10)] == ["P-1", "C-1"]


def test_clock_skew_inside_the_window_is_still_a_conflict_in_either_order():
    a = claim("P-1", "PHONE", 0, ("place", "LOC-A1"))
    b = claim("D-1", "DESK", -7, ("place", "LOC-B1"))       # desktop's clock runs behind
    assert m.find_rivals(a, [b], 10) == [b]
    assert m.find_rivals(b, [a], 10) == [a]


# -- the stock grammar ---------------------------------------------------------------------

def test_the_stock_note_round_trips_and_leaves_out_empty_shelves():
    notes = pub.stock_notes({"LOC-B1": Decimal("2.5000"), "LOC-A1": Decimal(3), "LOC-C1": Decimal(0)}, "box; of=10")
    assert notes == "on_hand=LOC-A1:3|LOC-B1:2.5; total=5.5; unit=box-of-10"
    row_ = pub.stock_row("INV-X-000009", "INV-X", 9, T, "ITM-X-0001", {"LOC-A1": Decimal(3)}, "pcs")
    assert pub.on_hand_of(row_) == {"LOC-A1": Decimal(3)}
    assert pub.on_hand_of(row()) is None
    assert pub.parse_on_hand("") == {}
    with pytest.raises(ValueError):
        pub.parse_on_hand("LOC-A1")


# -- row shapes of ledger/docs/ROW_SHAPES.md ---------------------------------------------------------

@pytest.mark.parametrize("cmd,value,loc", [
    ("retire", "ITM-PHONE1-0001", ""),
    ("restore", "ITM-PHONE1-0001", ""),
    ("relabel", "3074257BF7194E4000001A85", ""),
    ("cycle-count", "CMD-CYCLE-COUNT", "LOC-A1"),
    ("done", "CMD-DONE", "LOC-A1"),
    ("antenna_map", "1=LOC-ZONE-A; 2=LOC-ZONE-B", ""),
    ("checkout", "CMD-CHECKOUT", ""),
])
def test_audit_only_command_rows_move_nothing(cmd, value, loc):
    got = m.classify_log_row(row(event_type="command", value=value, location_context=loc, command_context=cmd,
                                 notes="item_id=ITM-PHONE1-0001; reason"))
    assert isinstance(got, Skip)


def test_a_cycle_count_missing_verdict_is_held_for_a_person():
    got = m.classify_log_row(row(event_type="command", value="ITM-PHONE1-0001", location_context="LOC-A1",
                                 command_context="missing", notes="not scanned in the cycle count started x"))
    assert isinstance(got, m.Intent) and (got.verb, got.value, got.location) == (Verb.MISSING, "ITM-PHONE1-0001",
                                                                                 "LOC-A1")
    held = m.plan_move(got.verb, got.quantity, {}, 1, None, got.user)
    assert isinstance(held, Hold) and held.kind is HoldKind.MISSING


def test_an_unknown_command_row_is_held_not_skipped():
    for cmd in ("stock", "teleport"):
        got = m.classify_log_row(row(event_type="command", value="ITM-X-0001", command_context=cmd))
        assert isinstance(got, Hold) and got.kind is HoldKind.UNSUPPORTED, cmd


def test_rfid_observations_of_every_kind_move_nothing():
    for notes, loc in (("appeared", "LOC-ZONE-A"), ("moved", "LOC-ZONE-B"), ("lost", ""), ("batch:zebra", "LOC-A1")):
        got = m.classify_log_row(row(event_type="observation", value="3074257BF7194E4000001A85",
                                     location_context=loc, reader_id="impinj-r700", antenna_id="1",
                                     window_start_utc="2026-12-06T09:59:58Z", window_end_utc="2026-12-06T10:00:00Z",
                                     confidence="0.87", notes=notes))
        assert isinstance(got, Skip), notes


def test_a_handheld_scan_is_an_ordinary_scan_whatever_its_reader_columns():
    got = m.classify_log_row(row(event_type="epc", value="3074257BF7194E4000001A85", location_context="LOC-A1",
                                 command_context="place", reader_id="zebra-mc3300r", antenna_id="1",
                                 avg_rssi_dbm="-54.2", read_count="3", notes="tid=E2801170"))
    assert isinstance(got, m.Intent) and (got.verb, got.location) == (Verb.PLACE, "LOC-A1")
