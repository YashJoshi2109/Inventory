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

from sqlalchemy import BigInteger, DateTime, ForeignKey, Integer, String, Text, func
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
