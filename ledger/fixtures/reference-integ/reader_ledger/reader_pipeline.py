"""
The reader program's two-tier pipeline, with no import-time side effects.

app.py chdir's, reads config.ini and opens its ledgers when it is imported,
so nothing in it can be tested without starting the whole program. The
pieces that decide what gets written - the raw archive, the 3-second window,
the Confidence Score arbitration, the hysteresis - live here instead, behind
an injectable clock, so a test can run an hour of reads in a second and
assert exactly which observation rows come out.

  raw reads  -> RawArchive: raw_rfid/<device_id>_<YYYYMMDD>.csv (never synced
                into the event log; the research dataset)
  3s windows -> WindowEngine: per (EPC, antenna) read count RC and avg RSSI
             -> C = w1*RC + w2*(RSSI_avg + 90)   (Companion Book §8.2.3)
             -> hysteresis -> an observation only when a tag appears, moves
                (new zone wins by MARGIN for N consecutive windows), or goes
                silent for the dwell (lost)

Batch files (Zebra MC3300R summary, Impinj ItemTest) are parsed here too.
"""
import csv
import threading
import time
from datetime import datetime, timezone

import ledger as L

# `count` is the number of reads a row stands for: 1 for a single push, the
# LLRP TagSeenCount for a fixed-reader report, the COUNT column of a Zebra
# summary. Without it a summary row of 212 reads archived as one read, and
# the research dataset under-counted every handheld scan.
RAW_COLS = ["datetime_utc", "epc", "antenna", "rssi_dbm", "reader_id",
            "source", "tid", "count"]


def iso_utc(ts):
    return datetime.fromtimestamp(ts, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


class RawArchive:
    """Every read, one file per UTC day. Append-only, local, never merged."""

    def __init__(self, directory, device_id, clock=time.time):
        self.dir = directory
        self.device = device_id
        self.clock = clock
        self._lock = threading.Lock()

    def path_for(self, ts=None):
        day = datetime.fromtimestamp(self.clock() if ts is None else ts,
                                     timezone.utc).strftime("%Y%m%d")
        return self.dir / f"{self.device}_{day}.csv"

    def append(self, rows):
        rows = list(rows)
        if not rows:
            return
        self.dir.mkdir(parents=True, exist_ok=True)
        p = self.path_for()
        with self._lock:
            new = not p.exists()
            if not new:
                L.extend_csv_header(p, RAW_COLS)   # a day file begun before tid/count
            with open(p, "a", newline="", encoding="utf-8") as f:
                w = csv.DictWriter(f, fieldnames=RAW_COLS)
                if new:
                    w.writeheader()
                for r in rows:
                    w.writerow({c: r.get(c, "") for c in RAW_COLS})


def norm_conf(points):
    """Map raw C points to 0..1 for display. 140 pts ~ the book's 'close tag'."""
    return max(0.0, min(1.0, points / 140.0))


class WindowEngine:
    """Windowing, arbitration and hysteresis for live reads. Thread-safe.

    `zone_for(label)` returns a location code or None for an unmapped
    antenna. `emit(obs)` is called once per observation to write; `obs` is a
    dict with epc, zone, confidence (0..1), read_count, avg_rssi (None for
    `lost`), label, window_start_utc, window_end_utc, notes.
    """

    def __init__(self, zone_for, emit, w1=0.1, w2=1.5, window_s=3.0, hyst_n=3,
                 margin=0.15, lost_s=30.0, min_c=10.0, clock=time.time,
                 on_unmapped=None):
        self.zone_for = zone_for
        self.emit = emit
        self.w1, self.w2 = w1, w2
        self.window_s, self.hyst_n, self.margin = window_s, hyst_n, margin
        self.lost_s, self.min_c = lost_s, min_c
        self.clock = clock
        self.on_unmapped = on_unmapped
        self.buf = {}               # (epc, label) -> [read count, rssi sum]
        self.tags = {}              # epc -> hysteresis state
        self.window_start = clock()
        self._lock = threading.Lock()

    def add(self, epc, label, rssi, count=1):
        with self._lock:
            b = self.buf.setdefault((epc, label), [0, 0.0])
            b[0] += count
            b[1] += float(rssi) * count

    def _emit(self, epc, zone, points, rc, avg, label, w_start, w_end, notes):
        obs = {"epc": epc, "zone": zone, "confidence": norm_conf(points),
               "read_count": rc, "avg_rssi": avg, "label": label,
               "window_start_utc": w_start, "window_end_utc": w_end,
               "notes": notes}
        self.emit(obs)
        return obs

    def flush(self, now=None):
        """Close the current window. Returns the observations it emitted."""
        now = self.clock() if now is None else now
        with self._lock:
            buf, self.buf = self.buf, {}
        w_start, w_end = iso_utc(self.window_start), iso_utc(now)
        self.window_start = now
        out = []

        per_tag, per_tag_antennas, per_tag_zone = {}, {}, {}
        for (epc, ant), (rc, rssi_sum) in buf.items():
            avg = rssi_sum / rc
            c = L.confidence_score(rc, avg, self.w1, self.w2)
            # Kept for /api/live only: every antenna, losers included. The
            # ledger must not carry this - one row per window per antenna is
            # exactly the unbounded growth the two-tier design prevents.
            per_tag_antennas.setdefault(epc, []).append(
                {"antenna": ant, "read_count": rc, "avg_rssi_dbm": round(avg, 1),
                 "confidence_points": round(c, 2), "zone": self.zone_for(ant) or ""})
            zc = per_tag_zone.setdefault(epc, {})
            z = self.zone_for(ant) or f"antenna-{ant}"
            zc[z] = max(zc.get(z, 0.0), c)
            cur = per_tag.get(epc)
            if not cur or c > cur["c"]:
                per_tag[epc] = {"c": c, "ant": ant, "rc": rc, "avg": avg}

        won = set()
        for epc, best in per_tag.items():
            if best["c"] < self.min_c:
                continue  # multipath ghost / noise floor
            won.add(epc)
            zone = self.zone_for(best["ant"])
            if zone is None:
                if self.on_unmapped:
                    self.on_unmapped(best["ant"])
                zone = f"antenna-{best['ant']}"
            st = self.tags.setdefault(epc, {"zone": None, "cand": None, "cand_n": 0,
                                            "last_seen": 0, "label": ""})
            st["last_seen"] = now
            st["label"] = best["ant"]
            st["live"] = {"antennas": sorted(per_tag_antennas.get(epc, []),
                                             key=lambda a: -a["confidence_points"]),
                          "window_end_utc": w_end}
            if st["zone"] is None:
                st["zone"], st["cand"], st["cand_n"] = zone, None, 0
                out.append(self._emit(epc, zone, best["c"], best["rc"], best["avg"],
                                      best["ant"], w_start, w_end, "appeared"))
            elif zone == st["zone"]:
                st["cand"], st["cand_n"] = None, 0
            elif best["c"] < per_tag_zone[epc].get(st["zone"], 0.0) * (1.0 + self.margin):
                # The current zone is within MARGIN of the strongest: a tag
                # between two antennas stays put instead of flickering.
                st["cand"], st["cand_n"] = None, 0
            else:
                if st["cand"] == zone:
                    st["cand_n"] += 1
                else:
                    st["cand"], st["cand_n"] = zone, 1
                if st["cand_n"] >= self.hyst_n:
                    st["zone"], st["cand"], st["cand_n"] = zone, None, 0
                    out.append(self._emit(epc, zone, best["c"], best["rc"], best["avg"],
                                          best["ant"], w_start, w_end, "moved"))

        for epc, st in self.tags.items():
            if epc not in won and st["cand"]:
                # "Holds for N CONSECUTIVE windows": a window the candidate
                # did not win - silent or below the noise floor - breaks the
                # run. Otherwise three stray wins spread over a minute of
                # silence added up to a move that never held.
                st["cand"], st["cand_n"] = None, 0
            if st["zone"] and now - st["last_seen"] > self.lost_s:
                # The last antenna that heard it, never blank: an automated
                # row always says which reader and port it came from. No
                # RSSI - nothing was heard, and -99 would be an invented one.
                out.append(self._emit(epc, "", 0.0, 0, None, st.get("label", ""),
                                      w_start, w_end, "lost"))
                st["zone"], st["cand"], st["cand_n"] = None, None, 0
        return out


# ── batch CSV parsers (formats from the lab's Zebra + Impinj ItemTest files) ─

def parse_zebra(text):
    """Zebra MC3300R summary export: 'none,TAG,COUNT,RSSI' header then rows."""
    reads, in_table = [], False
    for line in text.splitlines():
        cells = [c.strip() for c in line.split(",")]
        if not in_table:
            if len(cells) >= 3 and cells[1:4] == ["TAG", "COUNT", "RSSI"][:len(cells)-1]:
                in_table = True
            continue
        if len(cells) >= 4 and L.looks_like_epc(cells[1]):
            try:
                reads.append({"epc": cells[1].upper(), "antenna": "",
                              "count": int(cells[2]), "rssi": float(cells[3]),
                              "ts": ""})
            except ValueError:
                pass
    return reads


def parse_itemtest(text):
    """Impinj ItemTest: '//' comment lines, then Timestamp,EPC,TID,Antenna,RSSI,..."""
    reads = []
    for line in text.splitlines():
        if line.startswith("//") or not line.strip():
            continue
        cells = [c.strip() for c in line.split(",")]
        if len(cells) >= 5 and L.looks_like_epc(cells[1]):
            try:
                reads.append({"epc": cells[1].upper(), "antenna": cells[3] or "1",
                              "count": 1, "rssi": float(cells[4]),
                              "ts": cells[0]})
            except ValueError:
                pass
    return reads


def detect_and_parse(text):
    if "TAG,COUNT,RSSI" in text.replace(" ", ""):
        return "zebra", parse_zebra(text)
    reads = parse_itemtest(text)
    if reads:
        return "itemtest", reads
    return "unknown", []
