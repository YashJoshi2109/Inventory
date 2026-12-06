"""The ledger cloud relay: a verbatim mirror of offline ledger rows.

The local-first ledger program (``ledger/`` in this repository) records scans
as append-only rows on each device. Phones cannot reach a shared folder, so
they sync through these two tables instead. They are a *mirror*, never an
authority: the server stores rows exactly as a device sent them and computes
no status. Every client recomputes status from the rows with ``ledger/core``.

* ``ledger_devices`` -- one row per registered ledger device. The device token
  is opaque and only its SHA-256 is stored, so a database read cannot be used
  to impersonate a device, and revoking a device is one UPDATE.
* ``ledger_rows`` -- one row per ledger row, unique by ``event_id``. Rows are
  only ever inserted. ``id`` is the pull cursor; inserts are serialised with a
  transaction-level advisory lock so ids become visible in ascending order and
  a reader can never skip a row by advancing past an uncommitted id.
"""
from datetime import datetime
from decimal import Decimal

from sqlalchemy import BigInteger, DateTime, ForeignKey, Integer, Numeric, String, Text, func
from sqlalchemy.orm import Mapped, mapped_column

from app.core.database import Base


class LedgerDevice(Base):
    __tablename__ = "ledger_devices"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    device_id: Mapped[str] = mapped_column(String(40), unique=True, nullable=False)
    label: Mapped[str] = mapped_column(String(100), nullable=False, default="", server_default="")
    token_hash: Mapped[str] = mapped_column(String(64), unique=True, nullable=False)
    user_id: Mapped[int | None] = mapped_column(
        Integer, ForeignKey("users.id", ondelete="SET NULL"), nullable=True
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    last_seen_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class LedgerRow(Base):
    __tablename__ = "ledger_rows"

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    event_id: Mapped[str] = mapped_column(String(80), unique=True, nullable=False)
    device_id: Mapped[str] = mapped_column(
        String(40), ForeignKey("ledger_devices.device_id"), nullable=False, index=True
    )
    # "items" (items_<device_id>.csv) or "log" (log_<device_id>.csv).
    kind: Mapped[str] = mapped_column(String(8), nullable=False)
    # The row as the device sent it: canonical JSON, sorted keys.
    row_json: Mapped[str] = mapped_column(Text, nullable=False)
    received_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )


class LedgerOutbox(Base):
    """What the cloud app owes the relay, written in the same transaction as the change.

    Database triggers (migration 017) add a row here whenever a real (not
    sandbox) item is created, edited or retired, an item's barcodes change, or
    an inventory event is recorded for a real item. The publisher
    (``app.services.ledger_publisher``) turns each pending row into a ledger
    row, inserts it into ``ledger_rows`` under the cloud device's id, and
    stamps ``published_at`` in the same transaction. A relay insert that fails
    leaves the row pending, so nothing a user saved is lost; the next delivery
    retries it.

    ``kind``/``event_id``/``row_json`` are filled when the row is published
    and are then exactly what the relay holds. A change that needs no ledger
    row (an edit that changes nothing the ledger carries) is stamped
    published with ``kind`` NULL.
    """
    __tablename__ = "ledger_outbox"

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    # "item", "event" or "stock": which Postgres table source_id points at
    # (items, inventory_events, stock_levels).
    source: Mapped[str] = mapped_column(String(8), nullable=False)
    source_id: Mapped[int] = mapped_column(Integer, nullable=False)
    # add | revise | retire (items), event (inventory_events), opening (stock_levels)
    op: Mapped[str] = mapped_column(String(8), nullable=False)
    # JSON, only where the source row may be gone or the time is not the
    # enqueue time: a hard-deleted item, a backfilled retire.
    snapshot: Mapped[str | None] = mapped_column(Text)
    enqueued_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    published_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    kind: Mapped[str | None] = mapped_column(String(8))
    event_id: Mapped[str | None] = mapped_column(String(80), unique=True)
    row_json: Mapped[str | None] = mapped_column(Text)
    attempts: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
    last_error: Mapped[str | None] = mapped_column(Text)


class LedgerSetting(Base):
    """One admin setting or bookkeeping value of the two-way sync, as JSON text (migration 018)."""
    __tablename__ = "ledger_settings"

    key: Mapped[str] = mapped_column(String(64), primary_key=True)
    value: Mapped[str] = mapped_column(Text, nullable=False)
    changed_by: Mapped[int | None] = mapped_column(
        Integer, ForeignKey("users.id", ondelete="SET NULL"), nullable=True
    )
    changed_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )


class LedgerReview(Base):
    """The cloud's "needs review" list: what the ingester would not decide alone.

    A conflict (opposing actions from two devices, or a device and the cloud,
    inside the ambiguity window), a row naming an item or place the cloud does
    not know, or a move the cloud's stock cannot carry out. Resolution appends
    correction rows from the cloud device, so every device converges.
    """
    __tablename__ = "ledger_review"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    kind: Mapped[str] = mapped_column(String(24), nullable=False)
    status: Mapped[str] = mapped_column(String(12), nullable=False, default="open", server_default="open")
    item_id: Mapped[int | None] = mapped_column(
        Integer, ForeignKey("items.id", ondelete="SET NULL"), nullable=True
    )
    event_ids: Mapped[str] = mapped_column(Text, nullable=False)
    detail: Mapped[str] = mapped_column(Text, nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    resolved_by: Mapped[int | None] = mapped_column(
        Integer, ForeignKey("users.id", ondelete="SET NULL"), nullable=True
    )
    resolved_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    resolution: Mapped[str | None] = mapped_column(Text)


class LedgerIngest(Base):
    """What the cloud did with one row a phone or laptop pushed. One row, one record, ever."""
    __tablename__ = "ledger_ingest"

    event_id: Mapped[str] = mapped_column(String(80), primary_key=True)
    relay_id: Mapped[int] = mapped_column(BigInteger, nullable=False)
    device_id: Mapped[str] = mapped_column(String(40), nullable=False)
    kind: Mapped[str] = mapped_column(String(8), nullable=False)
    outcome: Mapped[str] = mapped_column(String(12), nullable=False)
    reason: Mapped[str] = mapped_column(Text, nullable=False, default="", server_default="")
    item_id: Mapped[int | None] = mapped_column(
        Integer, ForeignKey("items.id", ondelete="SET NULL"), nullable=True
    )
    location_id: Mapped[int | None] = mapped_column(Integer)
    from_location_id: Mapped[int | None] = mapped_column(Integer)
    pg_event_id: Mapped[str | None] = mapped_column(String(80))
    review_id: Mapped[int | None] = mapped_column(
        Integer, ForeignKey("ledger_review.id", ondelete="SET NULL"), nullable=True
    )
    target_event_id: Mapped[str | None] = mapped_column(String(80))
    returns_event_id: Mapped[str | None] = mapped_column(String(80))
    occurred_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    command: Mapped[str] = mapped_column(String(16), nullable=False, default="", server_default="")
    location_code: Mapped[str] = mapped_column(String(64), nullable=False, default="", server_default="")
    actor: Mapped[str] = mapped_column(String(100), nullable=False, default="", server_default="")
    quantity: Mapped[Decimal | None] = mapped_column(Numeric(12, 4))
    processed_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )


class LedgerReversal(Base):
    """An inventory event undone by a void or a conflict resolution. At most once (migration 018)."""
    __tablename__ = "ledger_reversals"

    target_event_id: Mapped[str] = mapped_column(String(80), primary_key=True)
    reversal_event_id: Mapped[str] = mapped_column(String(80), nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )


class LedgerLocationMap(Base):
    """A cloud location that the lab has ruled is a printed ledger place.

    The cloud's shelves (A1, B2 ... with QR labels LOC:A1) and the ledger's
    printed vocabulary (LOC-ZONE-A, LOC-BACK-A1 ...) were labelled separately,
    and nothing says they are the same places. Until someone in the lab rules,
    a cloud location publishes as LOC-<code>. An admin sets a row here to say
    otherwise; it governs rows published from then on.
    """
    __tablename__ = "ledger_location_map"

    location_id: Mapped[int] = mapped_column(
        Integer, ForeignKey("locations.id", ondelete="CASCADE"), primary_key=True
    )
    ledger_code: Mapped[str] = mapped_column(String(64), nullable=False)
    updated_by: Mapped[int | None] = mapped_column(
        Integer, ForeignKey("users.id", ondelete="SET NULL"), nullable=True
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
