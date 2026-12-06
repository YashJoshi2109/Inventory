"""Two-way sync: the admin switch, the review list, the re-sync check, item whereabouts.

The relay itself (push, pull, devices) is ledger_relay.py. This router is the
cloud app's side of the other direction -- phone and laptop rows applied to
Postgres (app/services/ledger_ingest.py) -- and the read-backs the cloud pages
show (app/services/ledger_view.py). Every admin action is admin-only and rate
limited per user; the whereabouts read is open to any signed-in user, as the
Ledger activity read is.
"""
from __future__ import annotations

from collections.abc import Awaitable, Callable
from datetime import datetime
from typing import Annotated, Any, Literal

from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel, Field

from app.api.v1.ledger_relay import (
    Principal,
    PrincipalDep,
    _limit,
    _require_admin,
    pull_limiter,
)
from app.core.database import DbSession
from app.core.rate_limit import SlidingWindowRateLimiter
from app.models.user import User
from app.services import ledger_ingest, ledger_view
from app.services.ledger_ingest import (
    HistoryChoiceRequired,
    IngestForcedOff,
    Mode,
    ReviewError,
    TransientIngestError,
)

router = APIRouter(prefix="/ledger", tags=["ledger two-way sync"])

# Admin writes: generous for a person, a wall for a script gone wrong.
admin_limiter = SlidingWindowRateLimiter(limit=30, window_seconds=60)
MAX_WHEREABOUTS_ITEMS = 200
REVIEW_PAGE_MAX = 200


class IngestReportOut(BaseModel):
    dry_run: bool
    started_at: str
    finished_at: str
    rows_seen: int
    rows_total: int
    applied: int
    noop: int
    held: int
    skipped: int
    reversed: int
    voided: int
    waiting: int
    items_created: int
    items_revised: int
    reviews_opened: int
    retried: int
    cursor: int
    errors: list[str]
    changes: list[str] = Field(default_factory=list)


class IngestStateOut(BaseModel):
    enabled: bool
    mode: Mode
    forced_off: bool
    env_default: str
    changed_by: str | None
    changed_at: datetime | None
    last_ingest_at: str | None
    last_run: IngestReportOut | None
    last_dry_run: IngestReportOut | None
    open_reviews: int
    held_rows: int
    started: bool
    history_rows: int


class SetMode(BaseModel):
    mode: Mode
    # When switching On with rows waiting: True applies them, False skips them.
    # Required in that case (409 otherwise); ignored otherwise.
    include_history: bool | None = None


class RunIngest(BaseModel):
    dry_run: bool = True


class Resolve(BaseModel):
    keep_event_id: str = Field(min_length=1, max_length=80)


class Dismiss(BaseModel):
    void: bool = False


def _state_out(state: ledger_ingest.IngestState) -> IngestStateOut:
    last = state.last_run
    return IngestStateOut(
        enabled=state.enabled, mode=state.mode, forced_off=state.forced_off, env_default=state.env_default,
        changed_by=state.changed_by, changed_at=state.changed_at,
        last_ingest_at=(last or {}).get("finished_at") or None,
        last_run=IngestReportOut(**last) if last else None,
        last_dry_run=IngestReportOut(**state.last_dry_run) if state.last_dry_run else None,
        open_reviews=state.open_reviews, held_rows=state.held_rows,
        started=state.started, history_rows=state.history_rows,
    )


@router.get("/cloud/ingest", response_model=IngestStateOut)
async def get_ingest(principal: PrincipalDep, session: DbSession) -> IngestStateOut:
    """Admin: the two-way switch, what set it, and what the last run did."""
    _require_admin(principal)
    return _state_out(await ledger_ingest.ingest_state(session))


@router.put("/cloud/ingest", response_model=IngestStateOut)
async def put_ingest(body: SetMode, principal: PrincipalDep, session: DbSession) -> IngestStateOut:
    """Admin: off, dry_run or on. Takes effect on the next push. Audited."""
    user = _require_admin(principal)
    _limit(admin_limiter, f"user:{user.id}")
    try:
        state = await ledger_ingest.set_mode(session, body.mode, user, include_history=body.include_history)
    except (IngestForcedOff, HistoryChoiceRequired) as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    return _state_out(state)


@router.post("/cloud/ingest/run", response_model=IngestReportOut)
async def run_ingest(body: RunIngest, principal: PrincipalDep, session: DbSession) -> IngestReportOut:
    """Admin: ingest now. A dry run reports what would change and changes nothing. Audited."""
    user = _require_admin(principal)
    _limit(admin_limiter, f"user:{user.id}")
    try:
        report = await ledger_ingest.run_now(session, dry_run=body.dry_run, user=user)
    except (IngestForcedOff, ReviewError) as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except TransientIngestError as exc:
        raise HTTPException(status_code=503, detail=f"the database asked to retry: {exc}") from exc
    return IngestReportOut(**report.as_dict())


@router.get("/cloud/review")
async def list_review(
    principal: PrincipalDep, session: DbSession,
    status: Literal["open", "resolved", "dismissed"] = "open",
    limit: Annotated[int, Query(ge=1, le=REVIEW_PAGE_MAX)] = 50,
) -> dict[str, Any]:
    """Admin: the needs-review list, newest first, with each held row."""
    _require_admin(principal)
    return {"reviews": await ledger_ingest.list_reviews(session, status, limit)}


async def _review_action(principal: Principal,
                         action: Callable[[User], Awaitable[dict[str, Any]]]) -> dict[str, Any]:
    user = _require_admin(principal)
    _limit(admin_limiter, f"user:{user.id}")
    try:
        return await action(user)
    except (ReviewError, IngestForcedOff) as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except TransientIngestError as exc:
        raise HTTPException(status_code=503, detail=f"the database asked to retry: {exc}") from exc


@router.post("/cloud/review/{review_id}/resolve")
async def resolve_review(review_id: int, body: Resolve, principal: PrincipalDep,
                         session: DbSession) -> dict[str, Any]:
    """Admin: keep one side of a conflict; the others are voided on every device."""
    return await _review_action(principal, lambda u: ledger_ingest.resolve_conflict(
        session, review_id, body.keep_event_id, u))


@router.post("/cloud/review/{review_id}/retry")
async def retry_review(review_id: int, principal: PrincipalDep, session: DbSession) -> dict[str, Any]:
    """Admin: run a held row again (after adding the item, ruling the shelf, or fixing stock)."""
    return await _review_action(principal, lambda u: ledger_ingest.retry_review(session, review_id, u))


@router.post("/cloud/review/{review_id}/dismiss")
async def dismiss_review(review_id: int, body: Dismiss, principal: PrincipalDep,
                         session: DbSession) -> dict[str, Any]:
    """Admin: leave held rows unapplied; with void, void them on every device too."""
    return await _review_action(principal, lambda u: ledger_ingest.dismiss_review(
        session, review_id, u, body.void))


@router.get("/cloud/resync-check")
async def resync_check(principal: PrincipalDep, session: DbSession) -> dict[str, Any]:
    """Admin: compare Postgres with what a device derives from the relay. Read-only."""
    user = _require_admin(principal)
    _limit(admin_limiter, f"user:{user.id}")
    return await ledger_view.resync_check(session)


@router.get("/whereabouts")
async def whereabouts(
    principal: PrincipalDep, session: DbSession,
    item_ids: Annotated[str, Query(max_length=2000, pattern=r"^\d+(,\d+)*$")],
) -> dict[str, Any]:
    """Per item: the latest ledger whereabouts claim, the ledger's balance, and any open conflict."""
    if principal.user is None:
        raise HTTPException(status_code=403, detail="a signed-in user is required")
    _limit(pull_limiter, principal.key)
    ids = list(dict.fromkeys(int(i) for i in item_ids.split(",")))
    if len(ids) > MAX_WHEREABOUTS_ITEMS:
        raise HTTPException(status_code=422, detail=f"at most {MAX_WHEREABOUTS_ITEMS} items per request")
    found = await ledger_view.whereabouts(session, ids)
    return {"items": {str(k): v for k, v in found.items()}}
