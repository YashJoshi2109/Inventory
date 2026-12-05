"""
Run every golden scenario through the vendored Python reference status
algorithm and print the result as JSON on stdout.

    python3 scripts/xval_golden.py fixtures/golden

Standard library only. The item master is folded the way the reference's
app.item_registry folds it (latest row per item_id; identifiers from every
row of an item), without the propose/approve flow, which no golden scenario
uses.
"""
import csv
import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
REF = HERE.parent / "fixtures" / "reference-integ"
sys.path.insert(0, str(REF))
sys.path.insert(0, str(REF / "inventory_ledger"))
import status_algorithm as S  # noqa: E402


def rows(path):
    with open(path, newline="", encoding="utf-8-sig") as f:
        return list(csv.DictReader(f))


def order_key(r):
    try:
        seq = int(r.get("seq") or 0)
    except ValueError:
        seq = 0
    return (r.get("datetime_utc", ""), r.get("device_id", ""), seq)


def registry(item_rows):
    item_rows = sorted(item_rows, key=order_key)
    by_id = {}
    for r in item_rows:
        if r.get("item_id"):
            by_id[r["item_id"]] = r
    ident = {}
    for r in item_rows:
        iid = r.get("item_id")
        for key in ("gtin", "epc", "serial_number"):
            v = (r.get(key) or "").strip().upper()
            if v and iid in by_id:
                ident[v] = by_id[iid]
    for it in by_id.values():
        for key in ("gtin", "epc", "serial_number", "item_id"):
            v = (it.get(key) or "").strip().upper()
            if v:
                ident[v] = it
    return by_id, ident


def main(root):
    root = Path(root)
    cfg = json.loads((root / "config.json").read_text(encoding="utf-8"))
    locs = {k.upper(): v for k, v in cfg["locations"].items()}
    out = {}
    for d in sorted(p for p in root.iterdir() if p.is_dir()):
        items, events = [], []
        for f in sorted(d.glob("*.csv")):
            if f.name.startswith("items_"):
                items += rows(f)
            elif f.name.startswith("log_"):
                events += rows(f)
        by_id, ident = registry(items)
        res = S.replay(by_id, ident, events, locs,
                       ambiguity_s=cfg["ambiguitySeconds"],
                       rfid_min_confidence=cfg.get("rfidMinConfidence", 0.0))
        out[d.name] = {
            "status": res["status"],
            "queue": res["queue"],
            "unknowns": [u.get("event_id", "") for u in res["unknowns"]],
        }
    json.dump(out, sys.stdout, indent=1, sort_keys=True)


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else HERE.parent / "fixtures" / "golden")
