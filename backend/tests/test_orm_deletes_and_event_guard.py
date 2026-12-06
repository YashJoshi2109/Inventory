"""Deleting a user or a location through the ORM, past the event guard.

Migration 013's append-only trigger lets an UPDATE of inventory_events through
when it is the database's own ON DELETE SET NULL action (pg_trigger_depth() > 1)
and refuses the same UPDATE issued directly. test_ledger_envelope.py checks
that with raw SQL DELETEs.

The application deletes through the ORM, though (session.delete(user) in
DELETE /users/bulk, session.delete(loc) in the copilot's delete_location
tool), and by default SQLAlchemy does not leave the SET NULL to the database:
it loads the related events and issues `UPDATE inventory_events SET
actor_id = NULL` itself, at trigger depth 1, which the guard refuses. The
relationships are therefore marked passive_deletes="all", so the ORM leaves
the events alone and the foreign key's ON DELETE SET NULL does the work.

These tests run against the Postgres at DATABASE_URL_SYNC (migrated to head)
and roll everything back; they skip with a reason when it is unset.
"""
from __future__ import annotations

import os
import uuid

import pytest
import sqlalchemy as sa
from sqlalchemy.orm import Session

PG_URL = os.getenv("DATABASE_URL_SYNC", "")
pytestmark = pytest.mark.skipif(
    not PG_URL, reason="set DATABASE_URL_SYNC to a Postgres the migrations have been run against"
)


@pytest.fixture
def session():
    engine = sa.create_engine(PG_URL)
    with engine.connect() as conn:
        trans = conn.begin()
        with Session(bind=conn, join_transaction_mode="create_savepoint") as s:
            yield s
        trans.rollback()
    engine.dispose()


def _event(s: Session, **refs) -> int:
    from app.models.item import Item
    from app.models.transaction import InventoryEvent

    item = Item(sku=f"ORMDEL-{uuid.uuid4().hex[:8]}", name="orm delete test", unit="pcs")
    s.add(item)
    s.flush()
    ev = InventoryEvent(event_kind="STOCK_IN", item_id=item.id, quantity=1, **refs)
    s.add(ev)
    s.flush()
    return ev.id


def test_deleting_a_user_through_the_orm_keeps_their_events(session):
    from app.models.transaction import InventoryEvent
    from app.models.user import User

    user = User(email=f"{uuid.uuid4().hex[:8]}@example.edu", username=f"ormdel_{uuid.uuid4().hex[:8]}",
                full_name="ORM delete", hashed_password="x", is_active=True)
    session.add(user)
    session.flush()
    event_id = _event(session, actor_id=user.id)
    session.refresh(user, ["inventory_events"])  # loaded, as an API handler might have it

    session.delete(user)
    session.flush()
    session.expire_all()

    event = session.get(InventoryEvent, event_id)
    assert event is not None
    assert event.actor_id is None


def test_deleting_a_location_through_the_orm_keeps_its_events(session):
    from app.models.location import Area, Location
    from app.models.transaction import InventoryEvent

    # Location.barcodes cascades on delete, so the ORM selects every column the
    # model declares. location_barcodes.qr_image is in the model and in the
    # production database but no migration creates it, so a database replayed
    # from empty cannot delete a location through the ORM at all - a separate,
    # older drift this test cannot get past.
    has_qr_image = session.execute(sa.text(
        "SELECT EXISTS (SELECT 1 FROM information_schema.columns "
        "WHERE table_name = 'location_barcodes' AND column_name = 'qr_image')")).scalar_one()
    if not has_qr_image:
        pytest.skip("location_barcodes.qr_image is missing (model/migration drift); "
                    "run against a copy of production to exercise this path")

    area = Area(code=f"A{uuid.uuid4().hex[:6]}", name="orm delete area")
    session.add(area)
    session.flush()
    loc = Location(code=f"L{uuid.uuid4().hex[:6]}", name="orm delete loc", area_id=area.id)
    session.add(loc)
    session.flush()
    inbound = _event(session, to_location_id=loc.id)
    outbound = _event(session, from_location_id=loc.id)
    session.refresh(loc, ["inbound_events", "outbound_events"])

    session.delete(loc)
    session.flush()
    session.expire_all()

    assert session.get(InventoryEvent, inbound).to_location_id is None
    assert session.get(InventoryEvent, outbound).from_location_id is None
