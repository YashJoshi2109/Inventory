"""
Run every RFID window script in fixtures/rfid/scenarios.json through the
vendored reference WindowEngine (fixtures/reference-integ/reader_ledger/
reader_pipeline.py) and print the observations as JSON on stdout.

    python3 scripts/xval_rfid.py fixtures/rfid/scenarios.json

Standard library only. The engine is driven exactly as the reference's own
tests drive it (run_windows in tests/test_reader_pipeline.py): reads are added,
then the window is flushed at t0 + 3 s * (index + 1) on a fake clock.
"""
import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
REF = HERE.parent / "fixtures" / "reference-integ"
sys.path.insert(0, str(REF))
sys.path.insert(0, str(REF / "reader_ledger"))
import reader_pipeline as P  # noqa: E402

WINDOW_S = 3.0
TUNING_KEYS = ("w1", "w2", "hyst_n", "margin", "lost_s", "min_c")


class FakeClock:
    def __init__(self, start):
        self.t = float(start)

    def __call__(self):
        return self.t


def run(scenario, zones, t0):
    out = []
    kw = {k: v for k, v in scenario.get("tuning", {}).items() if k in TUNING_KEYS}
    engine = P.WindowEngine(zones.get, out.append, clock=FakeClock(t0), window_s=WINDOW_S, **kw)
    t = float(t0)
    for window in scenario["windows"]:
        for epc, ants in window.items():
            for ant, (rssi, count) in ants.items():
                engine.add(epc, ant, rssi, count)
        t += WINDOW_S
        engine.flush(now=t)
    return [{
        "kind": o["notes"], "epc": o["epc"], "zone": o["zone"], "label": o["label"],
        "read_count": o["read_count"],
        "avg_rssi_dbm": None if o["avg_rssi"] is None else round(o["avg_rssi"], 1),
        "confidence": round(o["confidence"], 2),
        "window_start_utc": o["window_start_utc"], "window_end_utc": o["window_end_utc"],
    } for o in out]


def main(path):
    spec = json.loads(Path(path).read_text(encoding="utf-8"))
    result = {s["name"]: run(s, spec["zones"], spec["t0_s"]) for s in spec["scenarios"]}
    json.dump(result, sys.stdout, indent=1, sort_keys=True)


if __name__ == "__main__":
    main(sys.argv[1])
