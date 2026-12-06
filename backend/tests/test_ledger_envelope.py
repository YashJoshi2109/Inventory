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
    Envelope, format_event_id, is_local, merge_key, parse_event_id,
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

    def test_the_generated_device_id_is_not_a_shipped_default(self):
        """The defect this whole envelope exists because of: a shipped
        `device_id = INV01` meant every install was the same device and the
        merge silently discarded the second one's rows."""
        self.assertNotEqual(self.device_id, "INV01")
        self.assertRegex(self.device_id, r"^INV-[0-9A-F]{6}$")


if __name__ == "__main__":
    unittest.main()
