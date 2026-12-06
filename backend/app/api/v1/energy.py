"""
Energy Dashboard API
Exposes energy readings stored in Supabase (energy_readings table).
The HVAC Python collector writes directly to Supabase; this router reads it back
for the React dashboard using the same SQLAlchemy connection pool.
"""

from __future__ import annotations

import asyncio
import logging
import math
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from typing import Any

from fastapi import APIRouter, Depends, Query, Request
from sqlalchemy import text

from app.api.v1 import energy_hub
from app.api.v1.auth import CurrentUser, require_roles
from app.core.config import settings
from app.core.database import AsyncSessionLocal, DbSession
from app.core.sandbox import is_sandbox_request
from app.models.user import RoleName

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/energy", tags=["energy"])

# ── 5-min aggregation SQL (idempotent: only collapses buckets with >1 raw row) ─
_AGGREGATE_SQL = """
WITH cutoff AS (
    SELECT
        id, timestamp,
        date_trunc('hour', timestamp) +
            (FLOOR(EXTRACT(MINUTE FROM timestamp) / 5.0) * INTERVAL '5 minutes') AS bucket_ts,
        ac_device_name, ac_power_mode, ac_operation_mode, ac_run_state,
        ac_current_temp_c, ac_target_temp_c, ac_current_temp_f, ac_target_temp_f,
        ac_fan_speed, ac_recommendation, ac_consumption_w,
        hwh_set_point_f, hwh_mode, hwh_mode_name, hwh_running,
        hwh_tank_health, hwh_compressor_health, hwh_todays_energy_kwh,
        hwh_connected, hwh_recommendation, hwh_consumption_w,
        solar_current_power_w, solar_energy_lifetime_wh, solar_system_status,
        total_consumption_w, net_balance_w,
        overall_recommendation, recommendation_reason
    FROM energy_readings
    WHERE timestamp < NOW() - INTERVAL '10 minutes'
),
multi_buckets AS (
    SELECT bucket_ts FROM cutoff GROUP BY bucket_ts HAVING COUNT(*) > 1
),
agg_insert AS (
    INSERT INTO energy_readings (
        timestamp,
        ac_device_name, ac_power_mode, ac_operation_mode, ac_run_state,
        ac_current_temp_c, ac_target_temp_c, ac_current_temp_f, ac_target_temp_f,
        ac_fan_speed, ac_recommendation, ac_consumption_w,
        hwh_set_point_f, hwh_mode, hwh_mode_name, hwh_running,
        hwh_tank_health, hwh_compressor_health, hwh_todays_energy_kwh,
        hwh_connected, hwh_recommendation, hwh_consumption_w,
        solar_current_power_w, solar_energy_lifetime_wh, solar_system_status,
        total_consumption_w, net_balance_w,
        overall_recommendation, recommendation_reason
    )
    SELECT
        b.bucket_ts,
        (array_agg(c.ac_device_name ORDER BY c.timestamp DESC)
            FILTER (WHERE c.ac_device_name IS NOT NULL))[1],
        (array_agg(c.ac_power_mode ORDER BY c.timestamp DESC)
            FILTER (WHERE c.ac_power_mode IS NOT NULL))[1],
        (array_agg(c.ac_operation_mode ORDER BY c.timestamp DESC)
            FILTER (WHERE c.ac_operation_mode IS NOT NULL))[1],
        (array_agg(c.ac_run_state ORDER BY c.timestamp DESC)
            FILTER (WHERE c.ac_run_state IS NOT NULL))[1],
        AVG(c.ac_current_temp_c), AVG(c.ac_target_temp_c),
        AVG(c.ac_current_temp_f), AVG(c.ac_target_temp_f),
        (array_agg(c.ac_fan_speed ORDER BY c.timestamp DESC)
            FILTER (WHERE c.ac_fan_speed IS NOT NULL))[1],
        (array_agg(c.ac_recommendation ORDER BY c.timestamp DESC)
            FILTER (WHERE c.ac_recommendation IS NOT NULL))[1],
        AVG(c.ac_consumption_w),
        AVG(c.hwh_set_point_f),
        (array_agg(c.hwh_mode ORDER BY c.timestamp DESC)
            FILTER (WHERE c.hwh_mode IS NOT NULL))[1],
        (array_agg(c.hwh_mode_name ORDER BY c.timestamp DESC)
            FILTER (WHERE c.hwh_mode_name IS NOT NULL))[1],
        BOOL_OR(c.hwh_running),
        AVG(c.hwh_tank_health), AVG(c.hwh_compressor_health),
        AVG(c.hwh_todays_energy_kwh),
        BOOL_OR(c.hwh_connected),
        (array_agg(c.hwh_recommendation ORDER BY c.timestamp DESC)
            FILTER (WHERE c.hwh_recommendation IS NOT NULL))[1],
        AVG(c.hwh_consumption_w),
        AVG(c.solar_current_power_w), AVG(c.solar_energy_lifetime_wh),
        (array_agg(c.solar_system_status ORDER BY c.timestamp DESC)
            FILTER (WHERE c.solar_system_status IS NOT NULL))[1],
        AVG(c.total_consumption_w), AVG(c.net_balance_w),
        (array_agg(c.overall_recommendation ORDER BY c.timestamp DESC)
            FILTER (WHERE c.overall_recommendation IS NOT NULL))[1],
        (array_agg(c.recommendation_reason ORDER BY c.timestamp DESC)
            FILTER (WHERE c.recommendation_reason IS NOT NULL))[1]
    FROM cutoff c
    JOIN multi_buckets b ON c.bucket_ts = b.bucket_ts
    GROUP BY b.bucket_ts
    RETURNING id
),
to_delete AS (
    SELECT c.id FROM cutoff c JOIN multi_buckets b ON c.bucket_ts = b.bucket_ts
)
DELETE FROM energy_readings WHERE id IN (SELECT id FROM to_delete)
"""


async def _run_aggregate_cleanup() -> int:
    """Aggregate energy_readings into 5-min buckets, delete raw rows. Returns deleted count."""
    async with AsyncSessionLocal() as session:
        result = await session.execute(text(_AGGREGATE_SQL))
        await session.commit()
        return result.rowcount or 0


async def energy_cleanup_loop() -> None:
    """Background task: runs 5-min aggregation every 5 minutes after an initial 10-min wait."""
    await asyncio.sleep(600)   # first run: wait 10 min so startup data settles
    while True:
        try:
            deleted = await _run_aggregate_cleanup()
            if deleted:
                logger.info("Energy aggregation: collapsed %d raw rows into 5-min buckets", deleted)
        except Exception as exc:
            logger.warning("Energy aggregation failed: %s", exc)
        await asyncio.sleep(300)  # run every 5 minutes

# ── Power constants (kept in sync with dashboard_data.py) ─────────────────────
AC_RUN_POWER   = 1500   # W
HWH_RUN_POWER  = 4500   # W
HWH_IDLE_POWER = 5      # W
BASE_LOAD      = 200    # W
BREAKER_EST    = 300    # W


def _derive(row: dict[str, Any]) -> dict[str, Any]:
    """Add computed wattage / net-balance fields if the DB row lacks them.

    A value nobody read stays None all the way to the client. Turning it into
    0 W would present a missing reading as a measurement, and every figure
    derived from it (total load, net balance) would be invented too.
    """
    # "or" would turn a measured 0 W into the nameplate estimate, so every
    # fallback below is on None only. An offline air conditioner draws 0 W.
    ac_mode = str(row.get("ac_power_mode") or "").upper()
    ac_w = row.get("ac_consumption_w")
    if ac_w is None:
        ac_w = AC_RUN_POWER if ac_mode not in ("POWER_OFF", "OFFLINE", "OFF", "NAN", "NONE", "") else 0
    # The water heater is estimated from its reported run state; with neither a
    # wattage nor a run state there is nothing to estimate from.
    hwh_state = row.get("hwh_running")
    hwh_w = row.get("hwh_consumption_w")
    if hwh_w is None and hwh_state is not None:
        hwh_w = HWH_RUN_POWER if hwh_state in (True, "true", "True", 1) else HWH_IDLE_POWER
    total_w = row.get("total_consumption_w")
    if total_w is None and hwh_w is not None:
        total_w = ac_w + hwh_w + BASE_LOAD + BREAKER_EST
    solar_raw = row.get("solar_current_power_w")
    solar_w = None if solar_raw is None else float(solar_raw)
    # `is None` rather than `or`, so a real balance of exactly 0 W is kept.
    net_w = row.get("net_balance_w")
    if net_w is None and solar_w is not None and total_w is not None:
        net_w = solar_w - total_w

    return {
        **row,
        "ac_consumption_w":      round(ac_w, 2),
        "hwh_consumption_w":     _round(hwh_w),
        "total_consumption_w":   _round(total_w),
        "net_balance_w":         _round(net_w),
        "solar_current_power_w": _round(solar_w),
    }


def _round(val: Any, ndigits: int = 2) -> float | None:
    return None if val is None else round(float(val), ndigits)


def _savings_status(net_balance_w: Any) -> str:
    if net_balance_w is None:
        return "UNKNOWN"
    return "SURPLUS" if float(net_balance_w) >= 0 else "DEFICIT"


def _clean(val: Any) -> Any:
    """Replace NaN with None: a NaN in energy_readings is a missing reading, not 0."""
    try:
        f = float(val)
    except (TypeError, ValueError):
        return val
    return None if math.isnan(f) else f


def _row_to_dict(row: Any) -> dict[str, Any]:
    """Convert a SQLAlchemy Row to a plain dict, cleaning numerics."""
    d = dict(row._mapping)  # type: ignore[attr-defined]
    return {k: _clean(v) if isinstance(v, (int, float, Decimal)) and not isinstance(v, bool) else v
            for k, v in d.items()}


# ── Routes ─────────────────────────────────────────────────────────────────────

@router.get("/dashboard")
async def get_dashboard(
    request: Request,
    session: DbSession,
    current_user: CurrentUser,
    hours: int = Query(default=24, ge=1, le=168),
) -> dict[str, Any]:
    """
    Single endpoint that returns latest reading + chart history + summary stats.
    Matches the shape consumed by the React EnergyDashboard component.
    """
    since = datetime.now(timezone.utc) - timedelta(hours=hours)
    _sandbox = is_sandbox_request(request)
    owner_filter = "AND owner_id = :owner_id" if _sandbox else ""
    owner_params: dict[str, Any] = {"owner_id": current_user.id} if _sandbox else {}

    # ── The lab's energy hub, when it answers ──────────────────────────────────
    # Real data comes from the standalone HVAC dashboard that polls the devices.
    # Sandbox users keep their own synthetic readings in Postgres.
    if not _sandbox and settings.ENERGY_HUB_URL:
        hub = await energy_hub.fetch_hub(
            settings.ENERGY_HUB_URL, hours=hours, timeout_s=settings.ENERGY_HUB_TIMEOUT_S,
        )
        if hub is not None:
            hub_latest = energy_hub.latest_from_hub(hub[0], ac_run_w=AC_RUN_POWER)
            if hub_latest is not None:
                return _dashboard_from_rows(
                    hub_latest,
                    [r for r in energy_hub.history_from_hub(hub[1], ac_run_w=AC_RUN_POWER)
                     if r["timestamp"] >= since],
                    source="energy-hub",
                )

    # ── Latest reading ─────────────────────────────────────────────────────────
    latest_result = await session.execute(
        text(f"""
            SELECT *
            FROM energy_readings
            WHERE 1=1 {owner_filter}
            ORDER BY timestamp DESC
            LIMIT 1
        """),
        owner_params,
    )
    latest_row = latest_result.fetchone()

    if not latest_row:
        return {
            "latest": None,
            "history": {"labels": [], "solar": [], "ac": [], "hwh": [], "consumption": [], "net": []},
            "stats": {"solar_peak_today": None, "total_consumption_avg": None, "savings_status": "UNKNOWN"},
            "live": False,
        }

    latest = _derive(_row_to_dict(latest_row))
    if isinstance(latest.get("timestamp"), datetime):
        latest["timestamp"] = latest["timestamp"].strftime("%Y-%m-%d %H:%M:%S")

    # ── Historical data for chart ──────────────────────────────────────────────
    history_result = await session.execute(
        text(f"""
            SELECT
                timestamp,
                solar_current_power_w,
                ac_consumption_w,
                hwh_consumption_w,
                total_consumption_w,
                net_balance_w,
                ac_power_mode,
                hwh_running
            FROM energy_readings
            WHERE timestamp >= :since {owner_filter}
            ORDER BY timestamp ASC
            LIMIT 288
        """),
        {"since": since, **owner_params},
    )
    history_rows = [_row_to_dict(r) for r in history_result.fetchall()]
    history_rows = [_derive(r) for r in history_rows]

    def fmt_label(ts: Any) -> str:
        if isinstance(ts, datetime):
            return ts.strftime("%H:%M")
        if isinstance(ts, str):
            try:
                return datetime.fromisoformat(ts).strftime("%H:%M")
            except ValueError:
                return str(ts)
        return str(ts)

    history = {
        "labels":      [fmt_label(r["timestamp"]) for r in history_rows],
        "solar":       [r["solar_current_power_w"] for r in history_rows],
        "ac":          [r["ac_consumption_w"] for r in history_rows],
        "hwh":         [r["hwh_consumption_w"] for r in history_rows],
        "consumption": [r["total_consumption_w"] for r in history_rows],
        "net":         [r["net_balance_w"] for r in history_rows],
    }

    # ── Today's summary stats ──────────────────────────────────────────────────
    today_start = datetime.now(timezone.utc).replace(hour=0, minute=0, second=0, microsecond=0)
    stats_result = await session.execute(
        text(f"""
            SELECT
                MAX(solar_current_power_w) AS solar_peak_today,
                AVG(total_consumption_w)   AS total_consumption_avg
            FROM energy_readings
            WHERE timestamp >= :today {owner_filter}
        """),
        {"today": today_start, **owner_params},
    )
    stats_row = stats_result.fetchone()
    # SQL MAX/AVG skip NULLs and return NULL when nothing was read today; that
    # stays None rather than becoming a 0 W peak.
    solar_peak = stats_row.solar_peak_today if stats_row else None
    cons_avg   = stats_row.total_consumption_avg if stats_row else None

    return {
        "latest":  latest,
        "history": history,
        "stats": {
            "solar_peak_today":       _round(solar_peak, 1),
            "total_consumption_avg":  _round(cons_avg, 1),
            "savings_status":         _savings_status(latest.get("net_balance_w")),
        },
        "live": True,
        "source": "postgres",
    }


def _dashboard_from_rows(
    latest_row: dict[str, Any], history_rows: list[dict[str, Any]], *, source: str
) -> dict[str, Any]:
    """Shape in-memory rows (from the energy hub) exactly as the Postgres branch does."""
    latest = _derive(latest_row)
    latest["timestamp"] = latest["timestamp"].strftime("%Y-%m-%d %H:%M:%S")
    rows = [_derive(r) for r in history_rows]
    today_start = datetime.now(timezone.utc).replace(hour=0, minute=0, second=0, microsecond=0)
    today = [r for r in rows if r["timestamp"] >= today_start] or rows
    # The peak and the average cover readings that exist; an unread interval
    # is skipped, and a day with none at all has no peak rather than 0 W.
    solar_known = [r["solar_current_power_w"] for r in today if r["solar_current_power_w"] is not None]
    load_known = [r["total_consumption_w"] for r in today if r["total_consumption_w"] is not None]
    solar_peak = max(solar_known) if solar_known else None
    cons_avg = sum(load_known) / len(load_known) if load_known else None
    return {
        "latest": latest,
        "history": {
            "labels":      [r["timestamp"].strftime("%H:%M") for r in rows],
            "solar":       [r["solar_current_power_w"] for r in rows],
            "ac":          [r["ac_consumption_w"] for r in rows],
            "hwh":         [r["hwh_consumption_w"] for r in rows],
            "consumption": [r["total_consumption_w"] for r in rows],
            "net":         [r["net_balance_w"] for r in rows],
        },
        "stats": {
            "solar_peak_today":      _round(solar_peak, 1),
            "total_consumption_avg": _round(cons_avg, 1),
            "savings_status":        _savings_status(latest["net_balance_w"]),
        },
        "live": True,
        "source": source,
    }


@router.get("/latest")
async def get_latest(request: Request, session: DbSession, current_user: CurrentUser) -> dict[str, Any]:
    """Return only the latest reading."""
    _sandbox = is_sandbox_request(request)
    owner_filter = "AND owner_id = :owner_id" if _sandbox else ""
    owner_params: dict[str, Any] = {"owner_id": current_user.id} if _sandbox else {}
    result = await session.execute(
        text(f"SELECT * FROM energy_readings WHERE 1=1 {owner_filter} ORDER BY timestamp DESC LIMIT 1"),
        owner_params,
    )
    row = result.fetchone()
    if not row:
        return {}
    return _derive(_row_to_dict(row))


@router.post("/readings", status_code=201)
async def create_reading(
    payload: dict[str, Any],
    session: DbSession,
    _current_user: CurrentUser,
) -> dict[str, Any]:
    """
    Insert a new energy reading row.
    Called by the HVAC Python collector as an alternative to direct Supabase writes.
    """
    cols = [c for c in payload if c != "id"]
    placeholders = ", ".join(f":{c}" for c in cols)
    col_str = ", ".join(cols)

    await session.execute(
        text(f"INSERT INTO energy_readings ({col_str}) VALUES ({placeholders})"),
        payload,
    )
    return {"ok": True}


@router.post(
    "/aggregate",
    dependencies=[Depends(require_roles(RoleName.ADMIN))],
)
async def trigger_aggregate(_current_user: CurrentUser) -> dict[str, Any]:
    """
    Manually trigger 5-min aggregation of energy_readings.
    Collapses all raw rows older than 10 minutes into per-bucket averages.
    """
    deleted = await _run_aggregate_cleanup()
    return {"ok": True, "rows_collapsed": deleted}
