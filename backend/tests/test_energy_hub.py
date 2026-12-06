"""The energy hub payloads, as the lab's dashboard served them on 2026-10-29, reshaped."""
from datetime import timezone

from app.api.v1.energy_hub import history_from_hub, latest_from_hub

DATA = {
    "timestamp": "2026-10-29T18:10:17.550247",
    "timestamp_utc": "2026-10-29T18:10:17+00:00",
    "ac": {"device_name": "LG AC (Offline)", "power_mode": "OFFLINE", "current_temp_f": None,
           "target_temp_f": None, "current_temp_c": None, "target_temp_c": None,
           "power_w": None, "energy_kwh": None},
    "hwh": {"device_name": "Rheem Water Heater", "set_point_f": 125, "mode": "ENERGY_SAVING",
            "running": False, "tank_health": 100, "energy_kwh": 0.4, "current_power_w": 0.0,
            "compressor_health": 100, "connected": True},
    "solar": {"current_power_w": None, "energy_lifetime_wh": None, "status": "offline"},
}

HISTORY = [
    {"timestamp": "2026-10-29T18:10:17", "solar_current_power_w": None, "hwh_current_power_w": 0.0,
     "ac_mode": "OFFLINE", "hwh_running": False},
    {"timestamp": "2026-10-29T17:10:17", "solar_current_power_w": 812.5, "hwh_current_power_w": 4500.0,
     "ac_mode": "COOL", "hwh_running": True},
    {"timestamp": "not a date"},
]


def test_latest_uses_utc_timestamp_and_treats_offline_ac_as_zero_watts():
    row = latest_from_hub(DATA, ac_run_w=1500)
    assert row is not None
    assert row["timestamp"].tzinfo == timezone.utc
    assert row["timestamp"].hour == 18
    # An offline air conditioner must not be booked at nameplate power.
    assert row["ac_consumption_w"] == 0.0
    assert row["hwh_set_point_f"] == 125
    assert row["hwh_todays_energy_kwh"] == 0.4
    assert row["hwh_consumption_w"] == 0.0                      # a genuine 0 W reading stays 0
    assert row["solar_current_power_w"] is None                 # the inverter was not read
    assert row["solar_system_status"] == "offline"


def test_latest_without_timestamp_is_none():
    assert latest_from_hub({"ac": {}, "hwh": {}, "solar": {}}, ac_run_w=1500) is None


def test_history_is_sorted_oldest_first_and_estimates_ac_from_mode():
    rows = history_from_hub(HISTORY, ac_run_w=1500)
    assert [r["timestamp"].hour for r in rows] == [17, 18]      # the unparseable row is dropped
    assert rows[0]["ac_consumption_w"] == 1500                  # COOL, no meter: nameplate estimate
    assert rows[1]["ac_consumption_w"] == 0.0                   # OFFLINE
    assert rows[0]["solar_current_power_w"] == 812.5
    assert rows[0]["hwh_consumption_w"] == 4500.0
    assert rows[1]["solar_current_power_w"] is None             # unread, not 0 W
    assert rows[1]["hwh_consumption_w"] == 0.0                  # a genuine 0 W reading


def test_failed_refresh_is_shared_for_retry_window(monkeypatch):
    """Requests queued behind a failed fetch reuse its outcome instead of each timing out."""
    import asyncio
    from app.api.v1 import energy_hub as hub

    calls = {"n": 0}

    class _Client:
        def __init__(self, *a, **k): pass
        async def __aenter__(self): return self
        async def __aexit__(self, *a): return False
        async def get(self, *a, **k):
            calls["n"] += 1
            raise ConnectionError("down")

    monkeypatch.setattr(hub.httpx, "AsyncClient", _Client)
    monkeypatch.setitem(hub._cache, "data", None)
    monkeypatch.setitem(hub._cache, "failed_at", None)

    async def run():
        return await asyncio.gather(*(hub.fetch_hub("http://hub.test", hours=1, timeout_s=1) for _ in range(5)))

    results = asyncio.run(run())
    assert results == [None] * 5
    assert calls["n"] == 2          # one attempt (two GETs); the other four shared the failure


# ── Unread meters stay unknown, end to end ──────────────────────────────────
# Dr. Jones's rule for the lab's energy data: a missing reading is never shown
# as a measurement. `or 0.0` used to turn an unread inverter or water heater
# into "0 W", and the dashboard then derived a deficit from it.

UNREAD = {
    "timestamp_utc": "2026-10-29T18:10:17+00:00",
    "ac": {"power_mode": "OFFLINE"},
    "hwh": {},
    "solar": {"status": "unreachable: timeout"},
}


def test_unread_solar_and_water_heater_are_none_on_the_hub_path():
    row = latest_from_hub(UNREAD, ac_run_w=1500)
    assert row["solar_current_power_w"] is None
    assert row["hwh_consumption_w"] is None
    assert row["hwh_running"] is None


def test_unread_solar_and_water_heater_are_none_on_the_history_path():
    rows = history_from_hub(
        [{"timestamp": "2026-10-29T18:10:17", "ac_mode": "OFFLINE"},
         {"timestamp": "2026-10-29T18:11:17", "solar_current_power_w": "n/a",
          "hwh_current_power_w": None, "ac_mode": "OFFLINE"}],
        ac_run_w=1500,
    )
    for r in rows:
        assert r["solar_current_power_w"] is None
        assert r["hwh_consumption_w"] is None
        assert r["hwh_running"] is None


def test_genuine_zero_readings_stay_zero():
    data = {**UNREAD, "hwh": {"current_power_w": 0, "running": False},
            "solar": {"current_power_w": 0}}
    row = latest_from_hub(data, ac_run_w=1500)
    assert row["solar_current_power_w"] == 0.0
    assert row["hwh_consumption_w"] == 0.0
    rows = history_from_hub([{"timestamp": "2026-10-29T18:10:17", "solar_current_power_w": 0,
                              "hwh_current_power_w": 0, "ac_mode": "OFFLINE"}], ac_run_w=1500)
    assert rows[0]["solar_current_power_w"] == 0.0
    assert rows[0]["hwh_consumption_w"] == 0.0


def _energy():
    from app.api.v1 import energy
    return energy


def test_derive_keeps_unknowns_unknown():
    d = _energy()._derive({"ac_power_mode": "OFFLINE", "hwh_running": None,
                           "hwh_consumption_w": None, "solar_current_power_w": None})
    assert d["solar_current_power_w"] is None
    assert d["hwh_consumption_w"] is None
    assert d["total_consumption_w"] is None     # one of its parts is unknown
    assert d["net_balance_w"] is None


def test_derive_unknown_solar_with_known_load_gives_no_balance():
    d = _energy()._derive({"ac_power_mode": "OFFLINE", "hwh_running": False,
                           "hwh_consumption_w": 0.0, "solar_current_power_w": None})
    assert d["total_consumption_w"] == 500.0    # base load + breaker estimate, nothing else running
    assert d["net_balance_w"] is None


def test_derive_keeps_a_real_zero_balance():
    d = _energy()._derive({"ac_power_mode": "OFFLINE", "hwh_running": False,
                           "solar_current_power_w": 700.0, "net_balance_w": 0.0})
    assert d["net_balance_w"] == 0.0
    assert d["solar_current_power_w"] == 700.0


def test_nan_from_postgres_is_missing_not_zero():
    import math
    assert _energy()._clean(math.nan) is None
    assert _energy()._clean(0.0) == 0.0


def _hub_dashboard(latest, history):
    from datetime import datetime
    energy = _energy()
    now = datetime.now(timezone.utc)
    stamp = lambda r: {**r, "timestamp": now}  # noqa: E731
    return energy._dashboard_from_rows(stamp(latest), [stamp(r) for r in history], source="energy-hub")


def test_dashboard_with_no_solar_reading_has_no_peak_and_unknown_savings():
    unread = {"ac_power_mode": "OFFLINE", "hwh_running": False, "hwh_consumption_w": 0.0,
              "solar_current_power_w": None}
    out = _hub_dashboard(unread, [unread, unread])
    assert out["latest"]["solar_current_power_w"] is None
    assert out["history"]["solar"] == [None, None]
    assert out["history"]["net"] == [None, None]
    assert out["stats"]["solar_peak_today"] is None
    assert out["stats"]["savings_status"] == "UNKNOWN"
    assert out["stats"]["total_consumption_avg"] == 500.0


def test_peak_skips_unknown_readings_and_keeps_real_ones():
    base = {"ac_power_mode": "OFFLINE", "hwh_running": False, "hwh_consumption_w": 0.0}
    history = [{**base, "solar_current_power_w": None},
               {**base, "solar_current_power_w": 812.5},
               {**base, "solar_current_power_w": 0.0}]
    out = _hub_dashboard({**base, "solar_current_power_w": 500.0}, history)
    assert out["stats"]["solar_peak_today"] == 812.5
    assert out["history"]["solar"] == [None, 812.5, 0.0]
    assert out["stats"]["savings_status"] == "SURPLUS"     # 500 W solar, 500 W load: balance 0


def test_dashboard_with_only_zero_solar_has_a_zero_peak():
    base = {"ac_power_mode": "OFFLINE", "hwh_running": False, "hwh_consumption_w": 0.0,
            "solar_current_power_w": 0.0}
    out = _hub_dashboard(base, [base])
    assert out["stats"]["solar_peak_today"] == 0.0
    assert out["stats"]["savings_status"] == "DEFICIT"
