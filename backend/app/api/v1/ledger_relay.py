"""Ledger cloud relay: phones sync their offline ledger rows through the cloud.

The ledger program (``ledger/`` in this repository) keeps an append-only ledger
on every device and recomputes status from the rows on every read. On a laptop
the rows travel through a shared folder; a phone cannot reach one, so it pushes
its own rows here and pulls everyone else's. The server is a mirror:

* it stores rows verbatim and never edits or deletes one;
* it accepts a row only from the device that wrote it (the ``device_id`` in the
  row, and the device part of its ``event_id``, must be the caller's own);
* it dedupes by ``event_id``: an identical resend is a duplicate, a different
  payload under a known id is reported as a collision and NOT stored;
* it computes no status. What a set of rows means is decided on each device by
  ``ledger/core``, the same code that runs offline.

Auth
----
Two kinds of bearer token are accepted:

* a cloud user's JWT access token (the existing login), which may register a
  ledger device, list devices, pull rows and revoke its own devices;
* a per-device token (``ldt_`` + 256 random bits), issued once by
  ``POST /ledger/devices`` to a signed-in user for one ``device_id``. Only its
  SHA-256 is stored. It is the only credential that can push rows, and it can
  push rows for that one device only. Re-registering the same device by the
  same user rotates the token; revoking it stops it at once.

Nothing shared is ever built into a client: each device holds only its own
device token, obtained by signing in once. Nothing here assumes a browser --
there are no cookies and no CORS dependence -- so the phone app (same origin,
token in localStorage) and the desktop program's main process (any origin,
token in its own config file, never in the renderer) use the same three calls.
Rows are kept as sent, so a desktop that writes pulled rows back to CSV in the
contract's column order reproduces the original bytes.
"""
from __future__ import annotations

import hashlib
import json
import logging
import re
import secrets
from datetime import datetime, timezone
from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pydantic import BaseModel, Field
from sqlalchemy import BigInteger, cast, func, select, text
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.v1.auth import CurrentUser
from app.core.config import settings
from app.core.database import DbSession
from app.core.rate_limit import SlidingWindowRateLimiter
from app.core.security import decode_token
from app.models.item import Item
from app.models.ledger import LedgerDevice, LedgerLocationMap, LedgerRow
from app.models.location import Area, Location, LocationBarcode
from app.models.user import User
from app.repositories.user_repo import UserRepository
from app.services import ledger_ingest, ledger_publisher, ledger_view

log = logging.getLogger(__name__)
router = APIRouter(prefix="/ledger", tags=["ledger relay"])
_bearer = HTTPBearer(auto_error=False)

# -- the contract (ledger/core/schema.ts; changing it needs Dr. Jones's sign-off)
ITEM_COLUMNS = frozenset({
    "event_id", "item_id", "action", "description", "category",
    "gtin", "serial_number", "epc", "user", "datetime_utc",
})
EVENT_COLUMNS = frozenset({
    "event_id", "device_id", "seq", "user", "datetime_utc",
    "event_type", "value", "location_context", "command_context",
    "reader_id", "antenna_id", "avg_rssi_dbm", "read_count",
    "window_start_utc", "window_end_utc", "confidence", "notes",
})

DEVICE_TOKEN_PREFIX = "ldt_"
DEVICE_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{1,39}$")
MAX_BODY_BYTES = 1024 * 1024          # one push request
MAX_ROWS_PER_PUSH = 2000
MAX_VALUE_CHARS = 2000
PULL_DEFAULT = 500
PULL_MAX = 1000
# pg_advisory_xact_lock key ("LEDG"). Serialises inserts so cursor ids become
# visible in ascending order: a pull can never step past a row still being
# committed, which a plain sequence does not guarantee.
_INSERT_LOCK_KEY = 0x4C454447

# Per device / per user, on top of the global per-IP limit in RateLimitMiddleware.
push_limiter = SlidingWindowRateLimiter(limit=60, window_seconds=60)
pull_limiter = SlidingWindowRateLimiter(limit=120, window_seconds=60)
register_limiter = SlidingWindowRateLimiter(limit=10, window_seconds=3600)


def _hash_token(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _limit(limiter: SlidingWindowRateLimiter, key: str) -> None:
    ok, retry = limiter.is_allowed(key)
    if not ok:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail=f"Too many ledger requests. Retry after {retry}s.",
            headers={"Retry-After": str(retry)},
        )


class Principal:
    """Who is calling: a registered ledger device, or a signed-in cloud user."""

    def __init__(self, device: LedgerDevice | None = None, user: User | None = None) -> None:
        self.device = device
        self.user = user

    @property
    def key(self) -> str:
        return f"dev:{self.device.device_id}" if self.device else f"user:{self.user.id if self.user else 0}"


async def get_principal(
    credentials: Annotated[HTTPAuthorizationCredentials | None, Depends(_bearer)],
    session: DbSession,
) -> Principal:
    if not credentials:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Not authenticated")
    token = credentials.credentials
    if token.startswith(DEVICE_TOKEN_PREFIX):
        device = (await session.execute(
            select(LedgerDevice).where(LedgerDevice.token_hash == _hash_token(token))
        )).scalar_one_or_none()
        if device is None or device.revoked_at is not None:
            raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Unknown or revoked device token")
        device.last_seen_at = _now()
        return Principal(device=device)
    try:
        payload = decode_token(token)
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail=str(exc)) from exc
    if payload.get("type") != "access":
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid token type")
    user = await UserRepository(session).get_with_roles(int(payload["sub"]))
    if not user or not user.is_active:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="User not found or inactive")
    return Principal(user=user)


PrincipalDep = Annotated[Principal, Depends(get_principal)]


# -- devices ------------------------------------------------------------------

class RegisterDevice(BaseModel):
    device_id: str = Field(min_length=2, max_length=40)
    label: str = Field(default="", max_length=100)


class RegisteredDevice(BaseModel):
    device_id: str
    label: str
    token: str
    created_at: datetime


@router.post("/devices", response_model=RegisteredDevice, status_code=201)
async def register_device(body: RegisterDevice, user: CurrentUser, session: DbSession) -> RegisteredDevice:
    """Bind a ledger device id to the signed-in user and issue its token, once.

    The same user registering the same device again rotates the token (the old
    one stops working). A device id held by another user is refused: rows are
    attributed to a device, so a device id cannot change hands silently.
    """
    _limit(register_limiter, f"user:{user.id}")
    device_id = body.device_id.strip()
    if not DEVICE_ID_RE.match(device_id):
        raise HTTPException(status_code=422, detail="device_id must be 2-40 letters, digits, '_' or '-'")
    if device_id.upper().startswith("SBX-"):
        raise HTTPException(status_code=422, detail="a sandbox device cannot sync to the real ledger")

    token = DEVICE_TOKEN_PREFIX + secrets.token_urlsafe(32)
    existing = (await session.execute(
        select(LedgerDevice).where(LedgerDevice.device_id == device_id)
    )).scalar_one_or_none()
    if existing is not None:
        if existing.user_id != user.id:
            raise HTTPException(status_code=409, detail=f"{device_id} is registered to another user")
        existing.token_hash = _hash_token(token)
        existing.label = body.label.strip() or existing.label
        existing.revoked_at = None
        device = existing
    else:
        device = LedgerDevice(
            device_id=device_id, label=body.label.strip(), token_hash=_hash_token(token), user_id=user.id,
        )
        session.add(device)
    await session.flush()
    await session.refresh(device)
    return RegisteredDevice(device_id=device.device_id, label=device.label, token=token, created_at=device.created_at)


@router.get("/devices/me")
async def device_me(principal: PrincipalDep) -> dict[str, Any]:
    """The calling device, so a client can check its stored token still works."""
    if not principal.device:
        raise HTTPException(status_code=403, detail="a device token is required")
    d = principal.device
    return {"device_id": d.device_id, "label": d.label, "created_at": d.created_at}


@router.get("/devices")
async def list_devices(principal: PrincipalDep, session: DbSession) -> dict[str, Any]:
    """The relay's manifest: every device, with rows held and highest seq per file kind."""
    _limit(pull_limiter, principal.key)
    await _publish_pending(session)
    seq_expr = func.max(cast(func.substring(LedgerRow.event_id, r"([0-9]+)$"), BigInteger))
    counts = (await session.execute(
        select(LedgerRow.device_id, LedgerRow.kind, func.count(), seq_expr, func.max(LedgerRow.received_at))
        .group_by(LedgerRow.device_id, LedgerRow.kind)
    )).all()
    files: dict[str, dict[str, Any]] = {}
    for device_id, kind, n, last_seq, last_at in counts:
        files.setdefault(device_id, {})[kind] = {
            "rows": n, "last_seq": int(last_seq or 0), "last_received_at": last_at,
        }
    devices = (await session.execute(
        select(LedgerDevice, User.username)
        .outerjoin(User, User.id == LedgerDevice.user_id)
        .order_by(LedgerDevice.device_id)
    )).all()
    return {
        "devices": [
            {
                "device_id": d.device_id,
                "label": d.label,
                "registered_by": username,
                "created_at": d.created_at,
                "last_seen_at": d.last_seen_at,
                "revoked": d.revoked_at is not None,
                "files": files.get(d.device_id, {}),
            }
            for d, username in devices
        ],
    }


@router.delete("/devices/{device_id}", status_code=204, response_class=Response)
async def revoke_device(device_id: str, principal: PrincipalDep, session: DbSession) -> Response:
    """Revoke a device's token. Its rows stay: the relay never deletes a row.

    The device's owner or an admin may revoke it with their sign-in. A device
    may also revoke its own token with that token, so a laptop that is
    disconnected from the cloud can retire its token without asking for the
    password again. A device token never revokes another device.
    """
    if principal.device is not None:
        if principal.device.device_id != device_id:
            raise HTTPException(status_code=403, detail="a device token may revoke only its own device")
        principal.device.revoked_at = _now()
        return Response(status_code=204)
    user = principal.user
    device = (await session.execute(
        select(LedgerDevice).where(LedgerDevice.device_id == device_id)
    )).scalar_one_or_none()
    if device is None:
        raise HTTPException(status_code=404, detail="no such device")
    is_admin = bool(user) and (user.is_superuser or "admin" in user.role_names)
    if user is None or (device.user_id != user.id and not is_admin):
        raise HTTPException(status_code=403, detail="only the device's owner or an admin may revoke it")
    device.revoked_at = _now()
    return Response(status_code=204)


# -- rows -----------------------------------------------------------------------

def _owner_of(event_id: str) -> str | None:
    """The part of an event_id before its last hyphen, when the tail is a number."""
    idx = event_id.rfind("-")
    if idx <= 0 or idx == len(event_id) - 1 or not event_id[idx + 1:].isdigit():
        return None
    return event_id[:idx]


def _check_rows(raw: Any, kind: str, device_id: str) -> list[dict[str, str]]:
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise HTTPException(status_code=422, detail=f"{kind} must be a list of rows")
    columns = ITEM_COLUMNS if kind == "items" else EVENT_COLUMNS
    out: list[dict[str, str]] = []
    foreign: list[str] = []
    for row in raw:
        if not isinstance(row, dict):
            raise HTTPException(status_code=422, detail=f"every {kind} row must be an object")
        unknown = set(row) - columns
        if unknown:
            raise HTTPException(status_code=422, detail=f"{kind} row has non-contract columns: {sorted(unknown)}")
        if not all(isinstance(v, str) and len(v) <= MAX_VALUE_CHARS for v in row.values()):
            raise HTTPException(status_code=422, detail=f"{kind} values must be strings of at most {MAX_VALUE_CHARS} characters")
        event_id = row.get("event_id", "")
        if not event_id or len(event_id) > 80:
            raise HTTPException(status_code=422, detail=f"every {kind} row needs an event_id")
        owner = _owner_of(event_id)
        if kind == "items":
            mine = owner == f"{device_id}-I"
        else:
            mine = owner == device_id and row.get("device_id") == device_id
        if not mine:
            foreign.append(event_id)
            continue
        out.append(row)
    if foreign:
        # The whole push is refused, not just these rows: a device that sends
        # another device's rows is misconfigured, and half-accepting its batch
        # would hide that.
        raise HTTPException(
            status_code=403,
            detail={
                "error": f"a device may only push its own rows; {len(foreign)} row(s) are not {device_id}'s",
                "foreign": foreign[:20],
            },
        )
    return out


def _canonical(row: dict[str, str]) -> str:
    return json.dumps(row, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


async def _read_capped_json(request: Request) -> Any:
    declared = request.headers.get("content-length")
    if declared and declared.isdigit() and int(declared) > MAX_BODY_BYTES:
        raise HTTPException(status_code=413, detail=f"push body over {MAX_BODY_BYTES} bytes; send fewer rows per request")
    body = bytearray()
    async for chunk in request.stream():
        body.extend(chunk)
        if len(body) > MAX_BODY_BYTES:
            raise HTTPException(status_code=413, detail=f"push body over {MAX_BODY_BYTES} bytes; send fewer rows per request")
    try:
        return json.loads(body or b"{}")
    except ValueError as exc:
        raise HTTPException(status_code=400, detail="body is not JSON") from exc


@router.post("/rows")
async def push_rows(request: Request, principal: PrincipalDep, session: DbSession) -> dict[str, Any]:
    """Append this device's own rows. Insert-only; dedupe by event_id."""
    if not principal.device:
        raise HTTPException(status_code=403, detail="only a registered ledger device can push rows")
    device_id = principal.device.device_id
    _limit(push_limiter, principal.key)
    payload = await _read_capped_json(request)
    if not isinstance(payload, dict):
        raise HTTPException(status_code=422, detail="body must be an object with items and/or events")

    batch = [("items", r) for r in _check_rows(payload.get("items"), "items", device_id)]
    batch += [("log", r) for r in _check_rows(payload.get("events"), "log", device_id)]
    if len(batch) > MAX_ROWS_PER_PUSH:
        raise HTTPException(status_code=413, detail=f"at most {MAX_ROWS_PER_PUSH} rows per push")

    # Within the batch: the first copy of an id wins; a different second copy is a collision.
    wanted: dict[str, tuple[str, str]] = {}
    collisions: set[str] = set()
    duplicates = 0
    for kind, row in batch:
        canon = _canonical(row)
        prior = wanted.get(row["event_id"])
        if prior is None:
            wanted[row["event_id"]] = (kind, canon)
        elif prior[1] == canon:
            duplicates += 1
        else:
            collisions.add(row["event_id"])

    accepted = 0
    if wanted:
        if session.bind.dialect.name == "postgresql":
            await session.execute(text("SELECT pg_advisory_xact_lock(:k)"), {"k": _INSERT_LOCK_KEY})
        stmt = pg_insert(LedgerRow).values([
            {"event_id": eid, "device_id": device_id, "kind": kind, "row_json": canon}
            for eid, (kind, canon) in wanted.items()
        ]).on_conflict_do_nothing(index_elements=["event_id"]).returning(LedgerRow.event_id)
        inserted = set((await session.execute(stmt)).scalars().all())
        accepted = len(inserted)
        rest = [eid for eid in wanted if eid not in inserted]
        if rest:
            held = dict((await session.execute(
                select(LedgerRow.event_id, LedgerRow.row_json).where(LedgerRow.event_id.in_(rest))
            )).all())
            for eid in rest:
                if held.get(eid) == wanted[eid][1]:
                    duplicates += 1
                else:
                    collisions.add(eid)
    # The rows are committed before they are applied: a push never fails, or
    # waits on a rollback, because ingest could not apply a row.
    await session.commit()
    if accepted:
        await _ingest_pending(session, trigger="push")
    return {
        "device_id": device_id,
        "accepted": accepted,
        "duplicates": duplicates,
        "collisions": sorted(collisions),
        "received_at": _now(),
    }


@router.get("/rows")
async def pull_rows(
    principal: PrincipalDep,
    session: DbSession,
    since: Annotated[int, Query(ge=0)] = 0,
    limit: Annotated[int, Query(ge=1, le=PULL_MAX)] = PULL_DEFAULT,
) -> dict[str, Any]:
    """Rows after a cursor, oldest first. The caller keeps `next_cursor` and asks again while `has_more`."""
    _limit(pull_limiter, principal.key)
    await _ingest_pending(session, trigger="pull")
    await _publish_pending(session)
    found = (await session.execute(
        select(LedgerRow).where(LedgerRow.id > since).order_by(LedgerRow.id).limit(limit + 1)
    )).scalars().all()
    page = found[:limit]
    return {
        "rows": [
            {
                "cursor": r.id, "kind": r.kind, "device_id": r.device_id,
                "event_id": r.event_id, "row": json.loads(r.row_json),
            }
            for r in page
        ],
        "next_cursor": page[-1].id if page else since,
        "has_more": len(found) > limit,
    }


# -- the cloud app as a ledger device (app/services/ledger_publisher.py) ----------

async def _publish_pending(session: AsyncSession) -> None:
    """Deliver the cloud's pending outbox rows before a pull, in a transaction of its own.

    A failure here never fails the pull: the rows stay pending and the next
    pull, or an admin, delivers them. It commits before the pull reads, so the
    pull sees what it published.
    """
    if not settings.LEDGER_PUBLISH_ON_PULL or session.bind.dialect.name != "postgresql":
        return
    try:
        async with AsyncSession(bind=session.bind, expire_on_commit=False) as own:
            async with own.begin():
                if await ledger_publisher.has_pending(own):
                    await ledger_publisher.deliver(own)
    except (SQLAlchemyError, ValueError, LookupError) as exc:  # logged, never raised to a phone
        log.warning("cloud ledger delivery before pull failed: %s", exc)


async def _ingest_pending(session: AsyncSession, *, trigger: str) -> None:
    """Apply other devices' new rows to Postgres, as the admin's switch says, in a transaction of its own.

    Off by default (LEDGER_INGEST_ENABLED, the admin switch). A failure is
    logged with its cause and never fails the push or pull that triggered it:
    the rows stay in the relay, past nothing, and the next request or an
    admin's "ingest now" takes them again.
    """
    if session.bind.dialect.name != "postgresql":
        return
    try:
        async with AsyncSession(bind=session.bind, expire_on_commit=False) as own:
            async with own.begin():
                report = await ledger_ingest.run_configured(own, trigger=trigger)
        if report is not None and report.errors:
            log.warning("ledger ingest finished with %d row error(s); first: %s",
                        len(report.errors), report.errors[0])
    except Exception as exc:  # noqa: BLE001 -- a phone's push or pull must never fail on ingest
        log.exception("ledger ingest after a relay request failed: %s", exc)


def _require_admin(principal: Principal) -> User:
    user = principal.user
    if user is None or not (user.is_superuser or "admin" in user.role_names):
        raise HTTPException(status_code=403, detail="an admin's sign-in is required")
    return user


@router.get("/locations")
async def locations(principal: PrincipalDep, session: DbSession) -> dict[str, Any]:
    """The lab's places as ledger location codes: {locations: code -> label, aliases: printed value -> code}.

    Derived from the cloud app's locations on every call, never stored. A
    device merges it under its own configured places (a printed label it
    already knows keeps its printed name) and keeps it for offline use.
    """
    _limit(pull_limiter, principal.key)
    return await ledger_publisher.location_catalog(session)


@router.post("/cloud/backfill")
async def cloud_backfill(principal: PrincipalDep, session: DbSession) -> dict[str, Any]:
    """Admin: register the cloud app as a ledger device and publish everything it holds.

    Idempotent: a second run publishes nothing new (see the publisher).
    """
    _require_admin(principal)
    report = await ledger_publisher.backfill(session)
    return report.as_dict()


@router.post("/cloud/deliver")
async def cloud_deliver(principal: PrincipalDep, session: DbSession) -> dict[str, Any]:
    """Admin: deliver pending outbox rows now (pulls also do this)."""
    _require_admin(principal)
    return (await ledger_publisher.deliver(session, limit=None)).as_dict()


@router.get("/cloud/status")
async def cloud_status(principal: PrincipalDep, session: DbSession) -> dict[str, Any]:
    """Admin: the cloud device's id and what it has published, is owed, or could not publish."""
    _require_admin(principal)
    return await ledger_publisher.outbox_status(session)


class LocationMapping(BaseModel):
    # A printed ledger code such as LOC-BACK-A1, or null to clear the ruling.
    ledger_code: str | None = Field(default=None, max_length=64)


async def _mapping_rows(session: AsyncSession) -> list[dict[str, Any]]:
    mapping = await ledger_publisher.location_map(session)
    rows = (await session.execute(
        select(Location.id, Location.code, Location.name, Area.name)
        .join(Area, Area.id == Location.area_id)
        .where(Location.owner_id.is_(None), Location.is_active.is_(True))
        .order_by(Location.code)
    )).all()
    labels: dict[int, list[str]] = {}
    for loc_id, value in (await session.execute(
        select(LocationBarcode.location_id, LocationBarcode.barcode_value)
        .where(LocationBarcode.location_id.in_([r[0] for r in rows] or [0]))
        .order_by(LocationBarcode.id)
    )).all():
        labels.setdefault(loc_id, []).append(value)
    out = []
    for loc_id, code, name, area in rows:
        default = ledger_publisher.ledger_location_code(code)
        out.append({
            "location_id": loc_id, "code": code, "name": name, "area": area,
            "printed_labels": labels.get(loc_id, []),
            "default_code": default,
            "ledger_code": mapping.get(loc_id),
            "publishes_as": mapping.get(loc_id) or default,
        })
    return out


@router.get("/cloud/locations")
async def cloud_locations(principal: PrincipalDep, session: DbSession) -> dict[str, Any]:
    """Each real cloud location, the ledger code it publishes as, and the lab's ruling if any.

    Unmapped is the default and is not a guess: the cloud's shelves and the
    ledger's printed labels were made separately, and only someone in the lab
    can say which are the same place.
    """
    if principal.user is None:
        raise HTTPException(status_code=403, detail="a signed-in user is required")
    rows = await _mapping_rows(session)
    return {"locations": rows, "unmapped": sum(1 for r in rows if not r["ledger_code"])}


@router.put("/cloud/locations/{location_id}")
async def set_cloud_location(
    location_id: int, body: LocationMapping, principal: PrincipalDep, session: DbSession,
) -> dict[str, Any]:
    """Admin: rule that a cloud location is a printed ledger place, or clear the ruling.

    Applies to rows published from now on; rows already in the relay are
    permanent (a correction row is the ledger's way to change one).
    """
    user = _require_admin(principal)
    loc = (await session.execute(
        select(Location).where(Location.id == location_id, Location.owner_id.is_(None))
    )).scalar_one_or_none()
    if loc is None:
        raise HTTPException(status_code=404, detail="no such location")
    existing = (await session.execute(
        select(LedgerLocationMap).where(LedgerLocationMap.location_id == location_id)
    )).scalar_one_or_none()
    code = (body.ledger_code or "").strip().upper()
    if not code:
        if existing is not None:
            await session.delete(existing)
    else:
        if not ledger_publisher.LEDGER_CODE_RE.match(code):
            raise HTTPException(status_code=422, detail="a ledger location code looks like LOC-BACK-A1")
        taken = (await session.execute(
            select(LedgerLocationMap.location_id).where(
                LedgerLocationMap.ledger_code == code, LedgerLocationMap.location_id != location_id)
        )).scalar_one_or_none()
        if taken is not None:
            raise HTTPException(status_code=409, detail=f"{code} is already mapped to another cloud location")
        if existing is None:
            session.add(LedgerLocationMap(location_id=location_id, ledger_code=code, updated_by=user.id))
        else:
            existing.ledger_code, existing.updated_by, existing.updated_at = code, user.id, _now()
    await session.flush()
    return next(r for r in await _mapping_rows(session) if r["location_id"] == location_id)


def _whereabouts(row: dict[str, str]) -> bool:
    return row.get("command_context") in ("place", "checkout", "return", "count")


@router.get("/activity")
async def activity(
    principal: PrincipalDep,
    session: DbSession,
    item_id: Annotated[int | None, Query(ge=1)] = None,
    before: Annotated[int | None, Query(ge=1)] = None,
    limit: Annotated[int, Query(ge=1, le=200)] = 50,
) -> dict[str, Any]:
    """Read-only: what phones and laptops have recorded, newest first.

    Rows the cloud app published itself are left out; this is the other
    direction. Each row is matched to a cloud item when its value is that
    item's ledger id or one of its barcodes (a GTIN in any length). Nothing
    here changes Postgres stock: the ledger's status is derived on the
    devices, and a scan that disagrees with the cloud's stock is shown, not
    applied.
    """
    _limit(pull_limiter, principal.key)
    cloud = await ledger_publisher.cloud_device_id(session)
    q = (select(LedgerRow).where(LedgerRow.device_id != cloud, LedgerRow.kind == "log")
         .order_by(LedgerRow.id.desc()).limit(limit))
    if before:
        q = q.where(LedgerRow.id < before)

    focus: Item | None = None
    if item_id is not None:
        focus = (await session.execute(
            select(Item).where(Item.id == item_id, Item.owner_id.is_(None))
        )).scalar_one_or_none()
        if focus is None:
            raise HTTPException(status_code=404, detail="no such item")
        own = await ledger_view.identifier_keys(session, [focus.id])
        q = q.where(func.upper(cast(LedgerRow.row_json, JSONB)["value"].astext).in_(sorted(own)))

    found = (await session.execute(q)).scalars().all()
    rows = [(r, json.loads(r.row_json)) for r in found]
    keys = await ledger_view.identifier_keys(session, None, values=[d.get("value", "") for _, d in rows])
    item_ids = set(keys.values())
    items = {
        i.id: i for i in (await session.execute(select(Item).where(Item.id.in_(item_ids)))).scalars().all()
    } if item_ids else {}
    catalog = (await ledger_publisher.location_catalog(session))["locations"]

    def match(value: str) -> dict[str, Any] | None:
        v = (value or "").strip().upper()
        iid = keys.get(v) or keys.get(ledger_publisher.gtin14(v) or "")
        it = items.get(iid) if iid else None
        if it is None:
            return None
        return {"id": it.id, "sku": it.sku, "name": it.name, "ledger_item_id": it.ledger_item_id}

    out = [
        {
            "cursor": r.id, "device_id": r.device_id, "received_at": r.received_at,
            "event_id": d.get("event_id", ""), "user": d.get("user", ""),
            "datetime_utc": d.get("datetime_utc", ""), "event_type": d.get("event_type", ""),
            "value": d.get("value", ""), "location_context": d.get("location_context", ""),
            "location_label": catalog.get((d.get("location_context") or "").upper()),
            "command_context": d.get("command_context", ""), "notes": d.get("notes", ""),
            "item": match(d.get("value", "")),
        }
        for r, d in rows
    ]
    body: dict[str, Any] = {
        "cloud_device_id": cloud,
        "rows": out,
        "next_before": found[-1].id if len(found) == limit else None,
    }
    if focus is not None:
        body["latest_whereabouts"] = next(
            (o for o, (_, d) in zip(out, rows) if _whereabouts(d)), None)
    return body
