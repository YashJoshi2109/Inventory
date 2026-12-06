"""test_ledger_envelope.py — the composite key format, and the trigger that mints it.

Two halves, and only the first runs without a database:

* **Format** — pure functions, always run.
* **Trigger** — needs Postgres, because the envelope is minted by SQL. These
  skip with a reason when `DATABASE_URL_SYNC` is unset, and CI sets it against
  a service container so they are not permanently skipped. A test that is
  always skipped reports nothing while looking like it reports something.

The test that matters most is `test_the_trigger_and_python_agree_on_the_format`.
The format exists in two languages - plpgsql in migration 013 and Python in
`ledger_envelope.py` - and nothing but that test compares them.
"""
from __future__ import annotations

import os
import sys
import unittest
import uuid
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app.core.ledger_envelope import (  # noqa: E402
    Envelope, format_event_id, format_item_id, is_local, item_minter,
    merge_key, parse_event_id, parse_item_id,
)

PG_URL = os.getenv("DATABASE_URL_SYNC", "")
NEEDS_PG = unittest.skipUnless(
    PG_URL, "set DATABASE_URL_SYNC to a Postgres the migrations have been run "
            "against; CI does this with a service container")


class TestFormat(unittest.TestCase):
    def test_a_composite_key_is_device_then_padded_seq(self):
        self.assertEqual(format_event_id("INV-A1B2C3", 1), "INV-A1B2C3-000001")
        self.assertEqual(format_event_id("INV-A1B2C3", 42), "INV-A1B2C3-000042")

    def test_padding_is_a_minimum_not_a_ceiling(self):
        """An install that passes a million events keeps counting."""
        self.assertEqual(format_event_id("INV-A1B2C3", 1234567), "INV-A1B2C3-1234567")

    def test_padding_makes_a_lexicographic_sort_chronological(self):
        ids = [format_event_id("INV-X", n) for n in (2, 10, 1, 100)]
        self.assertEqual(sorted(ids), [format_event_id("INV-X", n)
                                       for n in (1, 2, 10, 100)])

    def test_a_device_id_containing_hyphens_still_parses(self):
        """The seq is the tail after the LAST hyphen, and the platform's own
        device ids contain one, so a naive split on '-' would take 'A1B2C3'
        as the sequence number."""
        self.assertEqual(parse_event_id("INV-A1B2C3-000042"),
                         Envelope("INV-A1B2C3", 42))

    def test_round_trip(self):
        for device, seq in (("INV-A1B2C3", 1), ("INV-ZZ0099", 999999),
                            ("NRG-112233", 7)):
            self.assertEqual(parse_event_id(format_event_id(device, seq)),
                             Envelope(device, seq))

    def test_a_bare_integer_is_not_a_composite_key(self):
        """This is the whole point: the old identity was `id`, an integer, and
        it must not be mistaken for an event_id."""
        for junk in ("42", "", "000042", "inv-a1b2c3-000042", "INV-A1B2C3-42",
                     "INV-A1B2C3", None):
            self.assertIsNone(parse_event_id(junk), f"{junk!r} parsed as a key")

    def test_an_event_with_no_minter_is_refused(self):
        with self.assertRaises(ValueError):
            format_event_id("", 1)

    def test_seq_starts_at_one(self):
        """Zero would be indistinguishable from an unset column."""
        with self.assertRaises(ValueError):
            format_event_id("INV-A1B2C3", 0)


class TestProvenance(unittest.TestCase):
    def test_local_and_foreign_rows_are_distinguishable(self):
        self.assertTrue(is_local("INV-AAA111-000001", "INV-AAA111"))
        self.assertFalse(is_local("INV-BBB222-000001", "INV-AAA111"))

    def test_an_unparseable_id_is_never_local(self):
        """Trust follows the minter. A row whose id cannot be attributed must
        not default to trusted - the baseline applied a hand-written CSV that
        claimed `action=add` before it learned this."""
        self.assertFalse(is_local("42", "INV-AAA111"))
        self.assertFalse(is_local("", "INV-AAA111"))

    def test_a_device_id_that_is_a_prefix_of_another_is_not_local(self):
        """INV-AAA and INV-AAA111 are different installs."""
        self.assertFalse(is_local("INV-AAA111-000001", "INV-AAA"))


class TestMergeOrder(unittest.TestCase):
    def test_two_installs_interleave_by_time_then_device_then_seq(self):
        rows = [
            {"occurred_at": "2026-09-26T10:00:02", "device_id": "INV-B", "seq": 1},
            {"occurred_at": "2026-09-26T10:00:01", "device_id": "INV-B", "seq": 9},
            {"occurred_at": "2026-09-26T10:00:01", "device_id": "INV-A", "seq": 4},
        ]
        got = [(r["device_id"], r["seq"]) for r in sorted(rows, key=merge_key)]
        self.assertEqual(got, [("INV-A", 4), ("INV-B", 9), ("INV-B", 1)])

    def test_the_order_is_the_same_whatever_order_rows_arrive_in(self):
        """A merge must be deterministic, or two machines reading the same
        files disagree about the history."""
        import random
        rows = [{"occurred_at": f"2026-09-26T10:00:{s:02d}",
                 "device_id": d, "seq": n}
                for s in range(3) for d in ("INV-A", "INV-B") for n in (1, 2)]
        first = [merge_key(r) for r in sorted(rows, key=merge_key)]
        for _ in range(5):
            random.shuffle(rows)
            self.assertEqual([merge_key(r) for r in sorted(rows, key=merge_key)],
                             first)


class TestItemIdFormat(unittest.TestCase):
    """The same literal ids sear-labs/raid-ledger-baseline's tests pin. If one
    side changes its format, one of the two suites goes red."""

    def test_the_install_is_part_of_the_id(self):
        self.assertEqual(format_item_id("INV-FA7535", 1), "ITM-FA7535-0001")

    def test_a_legacy_hand_set_device_id_is_used_whole(self):
        self.assertEqual(format_item_id("INV01", 7), "ITM-INV01-0007")

    def test_padding_is_a_minimum_not_a_ceiling(self):
        self.assertEqual(format_item_id("INV-A", 12345), "ITM-A-12345")

    def test_legacy_ids_still_parse_with_no_minter(self):
        self.assertEqual(parse_item_id("ITM-0001"), ("", 1))

    def test_round_trip(self):
        for dev, n in (("INV-FA7535", 1), ("INV01", 42), ("INV-X-Y", 3)):
            self.assertEqual(parse_item_id(format_item_id(dev, n)),
                             (item_minter(dev), n))

    def test_things_that_are_not_item_ids(self):
        for junk in ("", None, "ITM-", "ITM-ABC", "0001", "XITM-0001",
                     "ITMX-0001", "INV01-I-000001"):
            self.assertIsNone(parse_item_id(junk), f"{junk!r} parsed")

    def test_an_id_with_no_minter_is_refused(self):
        with self.assertRaises(ValueError):
            format_item_id("", 1)
        with self.assertRaises(ValueError):
            format_item_id("INV-A", 0)


@NEEDS_PG
class TestTriggerAgainstPostgres(unittest.TestCase):
    """Everything below inserts real rows through the real trigger."""

    @classmethod
    def setUpClass(cls):
        import sqlalchemy as sa
        cls.sa = sa
        cls.engine = sa.create_engine(PG_URL, future=True)
        with cls.engine.connect() as c:
            cls.device_id = c.execute(
                sa.text("SELECT device_id FROM ledger_identity WHERE id = 1")
            ).scalar_one()

    @classmethod
    def tearDownClass(cls):
        cls.engine.dispose()

    def _insert_minimal_event(self, conn, **overrides):
        """Insert with only the columns the table requires, so the trigger is
        what supplies the envelope rather than this test."""
        sa = self.sa
        item_id = conn.execute(sa.text("SELECT id FROM items LIMIT 1")).scalar()
        if item_id is None:
            conn.execute(sa.text(
                "INSERT INTO items (sku, name, unit) "
                "VALUES (:sku, 'envelope test item', 'pcs')"),
                {"sku": f"ENVTEST-{uuid.uuid4().hex[:8]}"})
            item_id = conn.execute(sa.text(
                "SELECT id FROM items ORDER BY id DESC LIMIT 1")).scalar_one()
        cols = {"event_kind": "STOCK_IN", "item_id": item_id, "quantity": 1}
        cols.update(overrides)
        names = ", ".join(cols)
        binds = ", ".join(f":{k}" for k in cols)
        return conn.execute(
            sa.text(f"INSERT INTO inventory_events ({names}) VALUES ({binds}) "
                    f"RETURNING event_id, device_id, seq"), cols).one()

    def test_the_trigger_fills_all_three_fields(self):
        with self.engine.begin() as c:
            row = self._insert_minimal_event(c)
            self.assertTrue(row.event_id)
            self.assertEqual(row.device_id, self.device_id)
            self.assertGreater(row.seq, 0)
            c.rollback()

    def test_the_trigger_and_python_agree_on_the_format(self):
        """The format is written twice, in plpgsql and in Python. This is the
        only thing comparing them."""
        with self.engine.begin() as c:
            row = self._insert_minimal_event(c)
            self.assertEqual(row.event_id,
                             format_event_id(row.device_id, row.seq))
            self.assertEqual(parse_event_id(row.event_id),
                             Envelope(row.device_id, row.seq))
            c.rollback()

    def test_consecutive_inserts_do_not_collide(self):
        with self.engine.begin() as c:
            ids = {self._insert_minimal_event(c).event_id for _ in range(25)}
            self.assertEqual(len(ids), 25, "the sequence repeated a value")
            c.rollback()

    def test_the_sequence_was_advanced_past_the_backfill(self):
        """Step 5 of the migration. Without it the first new event collides
        with a backfilled one, and it surfaces as a unique violation on
        somebody's next stock movement rather than at migration time."""
        sa = self.sa
        with self.engine.begin() as c:
            max_backfilled = c.execute(sa.text(
                "SELECT COALESCE(MAX(id), 0) FROM inventory_events")).scalar_one()
            row = self._insert_minimal_event(c)
            self.assertGreater(
                row.seq, max_backfilled,
                "a new event reused a seq the backfill already assigned")
            c.rollback()

    def test_every_existing_row_has_an_envelope(self):
        sa = self.sa
        with self.engine.connect() as c:
            missing = c.execute(sa.text(
                "SELECT count(*) FROM inventory_events "
                "WHERE event_id IS NULL OR device_id IS NULL OR seq IS NULL"
            )).scalar_one()
            self.assertEqual(missing, 0)

    def test_event_ids_are_unique_across_the_whole_table(self):
        sa = self.sa
        with self.engine.connect() as c:
            total, distinct = c.execute(sa.text(
                "SELECT count(*), count(DISTINCT event_id) FROM inventory_events"
            )).one()
            self.assertEqual(total, distinct)

    def test_an_explicit_envelope_is_honoured_not_overwritten(self):
        """A row arriving from another install keeps its own identity, or a
        merge would re-mint it as local and lose its provenance."""
        with self.engine.begin() as c:
            row = self._insert_minimal_event(
                c, device_id="INV-FOREIGN", seq=7,
                event_id="INV-FOREIGN-000007")
            self.assertEqual(row.event_id, "INV-FOREIGN-000007")
            self.assertFalse(is_local(row.event_id, self.device_id))
            c.rollback()

    def test_updating_an_event_is_refused(self):
        """The docstring said so for the table's whole life. Now it fails."""
        sa = self.sa
        with self.engine.begin() as c:
            row = self._insert_minimal_event(c)
            with self.assertRaises(Exception) as caught:
                c.execute(sa.text("UPDATE inventory_events SET quantity = 999 "
                                  "WHERE event_id = :e"), {"e": row.event_id})
            self.assertIn("append-only", str(caught.exception).lower())
            c.rollback()

    def test_deleting_an_event_is_refused(self):
        sa = self.sa
        with self.engine.begin() as c:
            row = self._insert_minimal_event(c)
            with self.assertRaises(Exception) as caught:
                c.execute(sa.text("DELETE FROM inventory_events "
                                  "WHERE event_id = :e"), {"e": row.event_id})
            self.assertIn("append-only", str(caught.exception).lower())
            c.rollback()

    # ── what the application really does, which the refusal must allow ──
    # The first version of migration 013 refused all three of these, and its
    # comment said nothing in the application did them. Each test below
    # performs the operation the way the application does, then checks that
    # the history survived it.

    def _insert_user(self, conn):
        sa = self.sa
        tag = uuid.uuid4().hex[:8]
        return conn.execute(sa.text(
            "INSERT INTO users (email, username, full_name, hashed_password, "
            "is_active, is_superuser, email_verified) "
            "VALUES (:e, :u, 'envelope test user', 'x', true, false, false) "
            "RETURNING id"), {"e": f"envtest-{tag}@example.invalid",
                              "u": f"envtest-{tag}"}).scalar_one()

    def _insert_location(self, conn):
        sa = self.sa
        tag = uuid.uuid4().hex[:8]
        area = conn.execute(sa.text(
            "INSERT INTO areas (code, name) VALUES (:c, 'envelope test area') "
            "RETURNING id"), {"c": f"ENVA-{tag}"}).scalar_one()
        return conn.execute(sa.text(
            "INSERT INTO locations (area_id, code, name) "
            "VALUES (:a, :c, 'envelope test location') RETURNING id"),
            {"a": area, "c": f"ENVL-{tag}"}).scalar_one()

    def test_deleting_a_user_keeps_their_events_and_blanks_the_name(self):
        """users.py deletes accounts. actor_id is ON DELETE SET NULL, so
        Postgres updates the user's events; refusing that would make every
        user who ever moved stock undeletable."""
        sa = self.sa
        with self.engine.begin() as c:
            uid = self._insert_user(c)
            row = self._insert_minimal_event(c, actor_id=uid, override_approved_by=uid)
            c.execute(sa.text("DELETE FROM users WHERE id = :u"), {"u": uid})
            after = c.execute(sa.text(
                "SELECT actor_id, override_approved_by, quantity FROM inventory_events "
                "WHERE event_id = :e"), {"e": row.event_id}).one()
            self.assertIsNone(after.actor_id)
            self.assertIsNone(after.override_approved_by)
            self.assertEqual(after.quantity, 1, "the event itself must be untouched")
            c.rollback()

    def test_deleting_a_location_keeps_its_events_and_blanks_the_place(self):
        sa = self.sa
        with self.engine.begin() as c:
            loc = self._insert_location(c)
            row = self._insert_minimal_event(c, from_location_id=loc, to_location_id=loc)
            c.execute(sa.text("DELETE FROM locations WHERE id = :l"), {"l": loc})
            after = c.execute(sa.text(
                "SELECT from_location_id, to_location_id FROM inventory_events "
                "WHERE event_id = :e"), {"e": row.event_id}).one()
            self.assertEqual((after.from_location_id, after.to_location_id), (None, None))
            c.rollback()

    def test_blanking_a_name_by_hand_is_still_refused(self):
        """The allowance is for the foreign-key action only. The same change
        typed as an UPDATE is somebody erasing who did something."""
        sa = self.sa
        with self.engine.begin() as c:
            uid = self._insert_user(c)
            row = self._insert_minimal_event(c, actor_id=uid)
            with self.assertRaises(Exception) as caught:
                c.execute(sa.text("UPDATE inventory_events SET actor_id = NULL "
                                  "WHERE event_id = :e"), {"e": row.event_id})
            self.assertIn("append-only", str(caught.exception).lower())
            c.rollback()

    def test_the_sandbox_reset_may_delete_a_demo_users_events(self):
        """api/v1/sandbox.py resets a demo account by deleting its events,
        and says so first with SET LOCAL."""
        sa = self.sa
        with self.engine.begin() as c:
            uid = self._insert_user(c)
            row = self._insert_minimal_event(c, actor_id=uid)
            c.execute(sa.text("SET LOCAL app.inventory_event_delete = 'sandbox-reset'"))
            c.execute(sa.text("DELETE FROM inventory_events WHERE actor_id = :u"), {"u": uid})
            left = c.execute(sa.text("SELECT count(*) FROM inventory_events "
                                     "WHERE event_id = :e"), {"e": row.event_id}).scalar_one()
            self.assertEqual(left, 0)
            c.rollback()

    def test_the_sandbox_permission_ends_with_its_transaction(self):
        """SET LOCAL, not SET: a connection returned to the pool must not
        carry permission to delete into somebody else's request."""
        sa = self.sa
        with self.engine.connect() as c:
            with c.begin():
                c.execute(sa.text("SET LOCAL app.inventory_event_delete = 'sandbox-reset'"))
            tx = c.begin()
            row = self._insert_minimal_event(c)
            with self.assertRaises(Exception) as caught:
                c.execute(sa.text("DELETE FROM inventory_events WHERE event_id = :e"),
                          {"e": row.event_id})
            self.assertIn("append-only", str(caught.exception).lower())
            tx.rollback()

    def test_there_is_exactly_one_device_identity(self):
        """Two rows in ledger_identity would mean two identities in one
        database, and the trigger would pick arbitrarily."""
        sa = self.sa
        with self.engine.begin() as c:
            self.assertEqual(
                c.execute(sa.text("SELECT count(*) FROM ledger_identity")).scalar_one(), 1)
            with self.assertRaises(Exception):
                c.execute(sa.text(
                    "INSERT INTO ledger_identity (id, device_id) VALUES (2, 'INV-SECOND')"))
            c.rollback()

    def test_the_sql_event_format_matches_python_across_the_pad_width(self):
        """Postgres lpad TRUNCATES past its width - lpad('1234567', 6, '0') is
        '123456' - so a trigger built on bare lpad collides with an earlier
        event after seq 999,999. Only values past the width can show it."""
        sa = self.sa
        with self.engine.connect() as c:
            for seq in (1, 42, 999999, 1000000, 1234567):
                got = c.execute(sa.text("SELECT ledger_format_event_id(:d, :n)"),
                                {"d": "INV-A1B2C3", "n": seq}).scalar_one()
                self.assertEqual(got, format_event_id("INV-A1B2C3", seq))

    def test_the_generated_device_id_is_not_a_shipped_default(self):
        """The defect this whole envelope exists because of: a shipped
        `device_id = INV01` meant every install was the same device and the
        merge silently discarded the second one's rows."""
        self.assertNotEqual(self.device_id, "INV01")
        self.assertRegex(self.device_id, r"^INV-[0-9A-F]{6}$")


@NEEDS_PG
class TestItemLedgerIdAgainstPostgres(unittest.TestCase):
    """items.ledger_item_id: minted on insert, never changed (migration 014)."""

    @classmethod
    def setUpClass(cls):
        import sqlalchemy as sa
        cls.sa = sa
        cls.engine = sa.create_engine(PG_URL, future=True)
        with cls.engine.connect() as c:
            cls.device_id = c.execute(
                sa.text("SELECT device_id FROM ledger_identity WHERE id = 1")
            ).scalar_one()

    @classmethod
    def tearDownClass(cls):
        cls.engine.dispose()

    def _insert_item(self, conn, **extra):
        cols = {"sku": f"LIDTEST-{uuid.uuid4().hex[:8]}", "name": "ledger id test",
                "unit": "pcs", **extra}
        names = ", ".join(cols)
        binds = ", ".join(f":{k}" for k in cols)
        return conn.execute(self.sa.text(
            f"INSERT INTO items ({names}) VALUES ({binds}) "
            f"RETURNING id, ledger_item_id"), cols).one()

    def test_the_sql_item_format_matches_python_across_the_pad_width(self):
        """Item ids pad to 4, so lpad's truncation would first bite at item
        10,000 - reachable in a lab, unlike event 1,000,000."""
        sa = self.sa
        with self.engine.connect() as c:
            for dev in ("INV-A1B2C3", "INV01", "inv-abc123"):
                for n in (1, 9999, 10000, 1234567):
                    got = c.execute(sa.text("SELECT ledger_format_item_id(:d, :n)"),
                                    {"d": dev, "n": n}).scalar_one()
                    self.assertEqual(got, format_item_id(dev, n), (dev, n))

    def test_an_item_gets_its_ledger_id_on_insert(self):
        with self.engine.begin() as c:
            row = self._insert_item(c)
            parsed = parse_item_id(row.ledger_item_id)
            self.assertIsNotNone(parsed, row.ledger_item_id)
            self.assertEqual(parsed[0], item_minter(self.device_id))
            c.rollback()

    def test_the_item_counter_was_advanced_past_the_backfill(self):
        sa = self.sa
        with self.engine.begin() as c:
            max_id = c.execute(sa.text(
                "SELECT COALESCE(MAX(id), 0) FROM items")).scalar_one()
            row = self._insert_item(c)
            self.assertGreater(parse_item_id(row.ledger_item_id)[1], max_id,
                               "a new item reused a number the backfill assigned")
            c.rollback()

    def test_every_item_has_a_ledger_id_and_they_are_unique(self):
        sa = self.sa
        with self.engine.connect() as c:
            total, filled, distinct = c.execute(sa.text(
                "SELECT count(*), count(ledger_item_id), "
                "count(DISTINCT ledger_item_id) FROM items")).one()
            self.assertEqual((filled, distinct), (total, total))

    def test_an_explicit_ledger_id_is_honoured(self):
        """An item arriving from another install keeps its name."""
        with self.engine.begin() as c:
            row = self._insert_item(c, ledger_item_id="ITM-FOREIGN-0007")
            self.assertEqual(row.ledger_item_id, "ITM-FOREIGN-0007")
            c.rollback()

    def test_the_ledger_id_cannot_be_changed(self):
        sa = self.sa
        with self.engine.begin() as c:
            row = self._insert_item(c)
            with self.assertRaises(Exception) as caught:
                c.execute(sa.text("UPDATE items SET ledger_item_id = 'ITM-X-0001' "
                                  "WHERE id = :i"), {"i": row.id})
            self.assertIn("set once", str(caught.exception))
            c.rollback()

    def test_positive_control_the_rest_of_an_item_stays_editable(self):
        """The guard must refuse one column, not the row. Editing sku is
        exactly what the separate column exists to allow."""
        sa = self.sa
        with self.engine.begin() as c:
            row = self._insert_item(c)
            c.execute(sa.text("UPDATE items SET name = 'renamed', sku = :s "
                              "WHERE id = :i"),
                      {"s": f"EDITED-{uuid.uuid4().hex[:8]}", "i": row.id})
            after = c.execute(sa.text("SELECT ledger_item_id FROM items "
                                      "WHERE id = :i"), {"i": row.id}).scalar_one()
            self.assertEqual(after, row.ledger_item_id)
            c.rollback()

    def test_the_orm_reads_back_what_the_triggers_mint(self):
        """The app inserts through the ORM under an async session, where an
        attribute left unloaded raises on first access instead of loading.
        So the values must arrive with the INSERT itself (FetchedValue plus
        RETURNING). Checked by looking at what is loaded, without touching
        the attribute - touching it would load it and prove nothing."""
        from sqlalchemy import inspect
        from sqlalchemy.orm import Session
        from app.models.item import Item
        from app.models.transaction import InventoryEvent

        with Session(self.engine) as s:
            item = Item(sku=f"ORMTEST-{uuid.uuid4().hex[:8]}", name="orm test")
            s.add(item)
            s.flush()
            loaded = inspect(item).dict
            self.assertIn("ledger_item_id", loaded,
                          "ledger_item_id was not returned by the INSERT")
            self.assertIsNotNone(parse_item_id(loaded["ledger_item_id"]))

            event = InventoryEvent(event_kind="STOCK_IN", item_id=item.id, quantity=1)
            s.add(event)
            s.flush()
            loaded = inspect(event).dict
            for col in ("device_id", "seq", "event_id"):
                self.assertIn(col, loaded, f"{col} was not returned by the INSERT")
            self.assertEqual(parse_event_id(loaded["event_id"]),
                             Envelope(loaded["device_id"], loaded["seq"]))
            s.rollback()


if __name__ == "__main__":
    unittest.main()
