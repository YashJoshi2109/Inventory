"""
Run every RFID scenario in fixtures/rfid/scenarios.json through the vendored
reference WindowEngine (fixtures/reference-integ/reader_ledger/
reader_pipeline.py) and print the observations as JSON on stdout.

    python3 scripts/xval_rfid.py fixtures/rfid/scenarios.json

Standard library only. Two kinds of scenario:

  windows  one entry per 3 s window, driven exactly as the reference's own
           tests drive it (run_windows): add the reads, flush at t0 + 3 s * n
  reads    timestamped reads on a clock that starts off any whole second
           (t0 + start_offset_s); the window closes every 3 s from there,
           whenever the next read is past the boundary, and the run ends
           with flushes up to end_s

Numbers are printed the way the reference writes them to the ledger
(f"{avg_rssi:.1f}", f"{confidence:.2f}"), so rounding is compared too.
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


def engine_for(scenario, zones, start, out):
    kw = {k: v for k, v in scenario.get("tuning", {}).items() if k in TUNING_KEYS}
    return P.WindowEngine(zones.get, out.append, clock=FakeClock(start), window_s=WINDOW_S, **kw)


def run_windows(scenario, zones, t0):
    out = []
    engine = engine_for(scenario, zones, t0, out)
    t = float(t0)
    for window in scenario["windows"]:
        for epc, ants in window.items():
            for ant, (rssi, count) in ants.items():
                engine.add(epc, ant, rssi, count)
        t += WINDOW_S
        engine.flush(now=t)
    return out


def run_reads(scenario, zones, t0):
    out = []
    start = t0 + scenario["start_offset_s"]
    engine = engine_for(scenario, zones, start, out)
    boundary = start + WINDOW_S
    for r in sorted(scenario["reads"], key=lambda r: r["at"]):
        at = start + r["at"]
        while at >= boundary:
            engine.flush(now=boundary)
            boundary += WINDOW_S
        engine.add(r["epc"], r["antenna"], r["rssi"], r.get("count", 1))
    end = start + scenario["end_s"]
    while boundary <= end:
        engine.flush(now=boundary)
        boundary += WINDOW_S
    return out


def shape(o):
    return {
        "kind": o["notes"], "epc": o["epc"], "zone": o["zone"], "label": o["label"],
        "read_count": o["read_count"],
        "avg_rssi_dbm": None if o["avg_rssi"] is None else f"{o['avg_rssi']:.1f}",
        "confidence": f"{o['confidence']:.2f}",
        "window_start_utc": o["window_start_utc"], "window_end_utc": o["window_end_utc"],
    }


def main(path):
    spec = json.loads(Path(path).read_text(encoding="utf-8"))
    result = {}
    for s in spec["scenarios"]:
        run = run_reads if "reads" in s else run_windows
        result[s["name"]] = [shape(o) for o in run(s, spec["zones"], spec["t0_s"])]
    json.dump(result, sys.stdout, indent=1, sort_keys=True)


if __name__ == "__main__":
    main(sys.argv[1])
