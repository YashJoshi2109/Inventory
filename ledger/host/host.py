"""
RAID Lab Inventory Ledger -- local host.

This is the bootstrap, static-file host, and CSV bridge. It is deliberately
NOT a second implementation of the inventory application:

  * it computes no status
  * it parses no GS1 and decodes no EPC
  * it resolves no identifiers and arbitrates no merges

All of that lives in ledger/core and runs in the browser, in both offline and
cloud mode, so the two can never disagree about what a ledger means.

What logic it does own is about files, not about what the rows mean:

  * idempotent append (append_rows): given rows to mirror, write only those
    whose event_id is not already in the file, and only this device's rows;
  * the sync folder's file side (sync_now): which files to copy where, own
    files only, never shrinking an append-only file, atomic copies, the
    manifest. The decisions are plan_sync, a line-for-line twin of
    core/sync.ts planSync; fixtures/sync/plan_cases.json is run against both;
  * the admin PIN (verify_pin, PinGate): PBKDF2 against config.ini, with an
    attempt limit that a page reload cannot reset. Same format as core/pin.ts.

A reconciled checkpoint's CONTENT (the union, the dedupe, the status
snapshot) is computed in the browser by ledger/core; the host only writes the
three files atomically once the PIN checks out.

Standard library only, on purpose: this has to run from a PyInstaller bundle on
a Windows laptop with no Python, no pip, and no internet.
"""
import configparser
import csv
import getpass
import hashlib
import hmac
import io
import json
import mimetypes
import os
import re
import secrets
import shutil
import socket
import sys
import threading
import time
import uuid
import webbrowser
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

PROGRAM_NAME = "inventory-ledger"
PROGRAM_SEMVER = "1.0.0"
SCHEMA_VERSION = 1
STATUS_ALGORITHM_VERSION = 3
PROGRAM_VERSION = (
    f"{PROGRAM_NAME}/{PROGRAM_SEMVER}"
    f"+schema.{SCHEMA_VERSION}+status.{STATUS_ALGORITHM_VERSION}"
)

# Canonical column sets -- LAB_SELF_HOSTING_MANUAL.md section 2. These are the
# cross-team contract. The host only uses them to write correct headers on an
# empty file; it never invents or reorders a column.
ITEM_COLUMNS = [
    "event_id", "item_id", "action", "description", "category",
    "gtin", "serial_number", "epc", "user", "datetime_utc",
]
EVENT_COLUMNS = [
    "event_id", "device_id", "seq", "user", "datetime_utc",
    "event_type", "value", "location_context", "command_context",
    "reader_id", "antenna_id", "avg_rssi_dbm", "read_count",
    "window_start_utc", "window_end_utc", "confidence", "notes",
]

# Written into config.ini on first run. This list is printed on real labels, so
# core/locations.ts owns it and core/__tests__/locations.test.ts compares the two
# copies -- the host cannot import TypeScript, and a silent divergence here means
# a technician scans a shelf the program does not know.
DEFAULT_LOCATIONS = {
    # The 15 place labels, exactly as 5S Lab Inventory/Place labels.pdf prints them.
    "LOC-ZONE-A": "Door",
    "LOC-ZONE-B": "Conveyor",
    "LOC-ZONE-C": "Front North",
    "LOC-ZONE-D": "Back South / Storage",
    "LOC-BACK-SHELVES": "Back shelves",
    "LOC-BACK-BOOKCASE": "Back bookcase",
    "LOC-FRONT-RACKS": "Front racks",
    "LOC-WINDOW-BENCH": "Window bench",
    "LOC-HVAC-BENCH": "HVAC bench",
    "LOC-BREAKER-TABLE": "Computer table by the breaker",
    "LOC-COMPUTER-DESKS": "Computer desks",
    "LOC-GREEN-SCREEN": "Green screen table",
    "LOC-RFID-DESK": "RFID desk",
    "LOC-CONVEYOR-INSIDE": "Inside the conveyor",
    "LOC-UNDER-BEDS": "Under the hospital beds",
    # The back shelf grid, A-1 to G-6, from Back shelf labels.pdf.
    "LOC-BACK-A1": "Back shelves A-1",
    "LOC-BACK-A2": "Back shelves A-2",
    "LOC-BACK-A3": "Back shelves A-3",
    "LOC-BACK-A4": "Back shelves A-4",
    "LOC-BACK-A5": "Back shelves A-5",
    "LOC-BACK-A6": "Back shelves A-6",
    "LOC-BACK-B1": "Back shelves B-1",
    "LOC-BACK-B2": "Back shelves B-2",
    "LOC-BACK-B3": "Back shelves B-3",
    "LOC-BACK-B4": "Back shelves B-4",
    "LOC-BACK-B5": "Back shelves B-5",
    "LOC-BACK-B6": "Back shelves B-6",
    "LOC-BACK-C1": "Back shelves C-1",
    "LOC-BACK-C2": "Back shelves C-2",
    "LOC-BACK-C3": "Back shelves C-3",
    "LOC-BACK-C4": "Back shelves C-4",
    "LOC-BACK-C5": "Back shelves C-5",
    "LOC-BACK-C6": "Back shelves C-6",
    "LOC-BACK-D1": "Back shelves D-1",
    "LOC-BACK-D2": "Back shelves D-2",
    "LOC-BACK-D3": "Back shelves D-3",
    "LOC-BACK-D4": "Back shelves D-4",
    "LOC-BACK-D5": "Back shelves D-5",
    "LOC-BACK-D6": "Back shelves D-6",
    "LOC-BACK-E1": "Back shelves E-1",
    "LOC-BACK-E2": "Back shelves E-2",
    "LOC-BACK-E3": "Back shelves E-3",
    "LOC-BACK-E4": "Back shelves E-4",
    "LOC-BACK-E5": "Back shelves E-5",
    "LOC-BACK-E6": "Back shelves E-6",
    "LOC-BACK-F1": "Back shelves F-1",
    "LOC-BACK-F2": "Back shelves F-2",
    "LOC-BACK-F3": "Back shelves F-3",
    "LOC-BACK-F4": "Back shelves F-4",
    "LOC-BACK-F5": "Back shelves F-5",
    "LOC-BACK-F6": "Back shelves F-6",
    "LOC-BACK-G1": "Back shelves G-1",
    "LOC-BACK-G2": "Back shelves G-2",
    "LOC-BACK-G3": "Back shelves G-3",
    "LOC-BACK-G4": "Back shelves G-4",
    "LOC-BACK-G5": "Back shelves G-5",
    "LOC-BACK-G6": "Back shelves G-6",
}

_write_lock = threading.Lock()

# Response bodies go out in pieces this size. 64 KB is the standard library's
# own default in shutil.copyfileobj.
SEND_CHUNK_BYTES = 64 * 1024


# -- paths -------------------------------------------------------------------

def base_dir() -> Path:
    """Directory the user sees: next to the exe, not inside the bundle."""
    if getattr(sys, "frozen", False):
        return Path(sys.executable).resolve().parent
    return Path(__file__).resolve().parent


def bundled_dir(here=None) -> Path:
    """
    Where PyInstaller unpacked our static assets, or the built bundle on disk.

    Two on-disk layouts exist: the zip's fallback/ folder (and the e2e source
    run) put dist/ beside host.py; the source tree has host/ beside dist/.
    """
    meipass = getattr(sys, "_MEIPASS", None)
    if meipass:
        return Path(meipass) / "static"
    here = here or Path(__file__).resolve().parent
    sibling = here / "dist"
    return sibling if sibling.is_dir() else (here / ".." / "dist").resolve()


# -- config ------------------------------------------------------------------

DEVICE_ID_HEX_CHARS = 10          # 40 bits: P(collision among 500 devices) ~ 1e-7


def generate_device_id() -> str:
    """
    Unique per machine.

    Two installs sharing a device_id mint the same event_ids, which is exactly
    the id-collision failure the conflict queue exists to catch -- so the id has
    to be wide enough that it effectively never happens. Five hex chars (20 bits)
    collided once in 500 draws in testing; ten hex chars puts it at ~1e-7.
    """
    return "INV" + uuid.uuid4().hex[:DEVICE_ID_HEX_CHARS].upper()


def load_config(path: Path) -> configparser.ConfigParser:
    cp = configparser.ConfigParser()
    cp.optionxform = str          # preserve LOC-SHELF-A casing
    if path.exists():
        cp.read(path, encoding="utf-8-sig")

    changed = False
    if not cp.has_section("app"):
        cp.add_section("app")
        changed = True
    if not cp.get("app", "device_id", fallback="").strip():
        cp.set("app", "device_id", generate_device_id())
        changed = True
    for key, value in (("port", "5001"), ("bind", "127.0.0.1")):
        if not cp.get("app", key, fallback="").strip():
            cp.set("app", key, value)
            changed = True
    if not cp.has_option("app", "admin_pin_sha256"):
        # Deliberately empty. A shipped default PIN is a PIN nobody changes.
        cp.set("app", "admin_pin_sha256", "")
        changed = True
    if not cp.has_option("app", "sync_folder"):
        # Empty: no shared folder until someone chooses one (manual section 3).
        cp.set("app", "sync_folder", "")
        changed = True
    if not cp.has_section("locations"):
        cp.add_section("locations")
        for code, label in DEFAULT_LOCATIONS.items():
            cp.set("locations", code, label)
        changed = True

    if changed:
        path.parent.mkdir(parents=True, exist_ok=True)
        with open(path, "w", encoding="utf-8") as f:
            cp.write(f)
    return cp


# -- CSV files ---------------------------------------------------------------

def ensure_ledger(path: Path, columns) -> None:
    """Create a header-only ledger if absent. Never rewrites an existing file."""
    if path.exists():
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", newline="", encoding="utf-8") as f:
        csv.writer(f).writerow(columns)


def read_text(path: Path) -> str:
    if not path.exists():
        return ""
    return path.read_text(encoding="utf-8-sig")


def existing_event_ids(path: Path) -> set:
    """event_id values already in the file. Tolerates a malformed tail."""
    ids = set()
    if not path.exists():
        return ids
    try:
        with open(path, newline="", encoding="utf-8-sig") as f:
            for row in csv.DictReader(f):
                value = (row.get("event_id") or "").strip()
                if value:
                    ids.add(value)
    except (csv.Error, UnicodeDecodeError):
        # A corrupt file must not take the program down. Callers see fewer known
        # ids, so at worst a row is offered again and skipped on the next pass.
        pass
    return ids


def existing_rows_by_id(path: Path) -> dict:
    """event_id -> row already in the file. Tolerates a malformed tail."""
    rows = {}
    if not path.exists():
        return rows
    try:
        with open(path, newline="", encoding="utf-8-sig") as f:
            for row in csv.DictReader(f):
                value = (row.get("event_id") or "").strip()
                if value and value not in rows:
                    rows[value] = row
    except (csv.Error, UnicodeDecodeError):
        pass
    return rows


def append_rows(path: Path, columns, csv_text: str, device_id: str = None) -> dict:
    """
    Idempotent append.

    Rows whose event_id is already present are skipped, so relaunching never
    duplicates events. The host does not decide between two rows sharing an
    event_id -- an id already in the file with a different payload is reported
    as a collision and not written, and ledger/core adjudicates in the browser.

    With `device_id`, a row another device wrote is refused: this device's
    file holds this device's rows only, or a sync would publish a peer's rows
    under our name.
    """
    out = {"written": 0, "duplicates": 0, "collisions": [], "foreign": 0}
    if not csv_text.strip():
        return out

    ensure_ledger(path, columns)

    try:
        incoming = list(csv.DictReader(io.StringIO(csv_text)))
    except csv.Error as exc:
        raise ValueError(f"unparseable CSV payload: {exc}") from exc

    with _write_lock:
        # Read under the lock: another request may have appended meanwhile.
        known = existing_rows_by_id(path)
        pending = []
        seen_in_batch = set()
        for row in incoming:
            event_id = (row.get("event_id") or "").strip()
            if not event_id:
                continue                       # cannot be deduplicated safely
            if device_id and not row_belongs_to(columns, row, device_id):
                out["foreign"] += 1
                continue
            if event_id in known:
                mine = {c: (known[event_id].get(c) or "") for c in columns}
                theirs = {c: (row.get(c) or "") for c in columns}
                if mine == theirs:
                    out["duplicates"] += 1
                else:
                    out["collisions"].append(event_id)
                continue
            if event_id in seen_in_batch:
                out["duplicates"] += 1
                continue
            seen_in_batch.add(event_id)
            pending.append({c: (row.get(c) or "") for c in columns})

        if pending:
            # Append-only: open in "a", never rewrite existing bytes.
            with open(path, "a", newline="", encoding="utf-8") as f:
                writer = csv.DictWriter(f, fieldnames=columns)
                for row in pending:
                    writer.writerow(row)
                f.flush()
                os.fsync(f.fileno())          # survive an abrupt shutdown
            out["written"] = len(pending)
    return out


def row_belongs_to(columns, row: dict, device_id: str) -> bool:
    """Is this mirrored row one this device wrote? Item rows are <device>-I-<seq>."""
    event_id = (row.get("event_id") or "").strip()
    if "device_id" in columns:
        return (row.get("device_id") or "").strip() == device_id \
            and event_id.startswith(device_id + "-")
    return event_id.startswith(device_id + "-I-")


def now_utc() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


# -- admin PIN (manual section 4; core/pin.ts is the TypeScript twin) --------

PIN_HASH_SCHEME = "pbkdf2_sha256"
PIN_HASH_ITERATIONS = 600_000      # OWASP 2023 figure for PBKDF2-HMAC-SHA256
PIN_FREE_FAILS = 5
PIN_LOCK_SECONDS = 30


def hash_pin(pin: str, salt: bytes = None, iterations: int = PIN_HASH_ITERATIONS) -> str:
    """`pbkdf2_sha256$<iterations>$<salt hex>$<hash hex>` for config.ini."""
    salt = salt or secrets.token_bytes(16)
    dk = hashlib.pbkdf2_hmac("sha256", str(pin).encode("utf-8"), salt, iterations)
    return f"{PIN_HASH_SCHEME}${iterations}${salt.hex()}${dk.hex()}"


def pin_hash_is_legacy(stored: str) -> bool:
    """The unsalted sha256 hex an older config holds; migrated on the next correct PIN."""
    return bool(re.fullmatch(r"[0-9a-fA-F]{64}", (stored or "").strip()))


def verify_pin(pin: str, stored: str) -> bool:
    """Constant-time check against either format. Empty or unrecognised: no match."""
    stored = (stored or "").strip()
    pin = str(pin or "")
    if not pin or not stored:
        return False
    if pin_hash_is_legacy(stored):
        return hmac.compare_digest(hashlib.sha256(pin.encode("utf-8")).hexdigest(), stored.lower())
    parts = stored.split("$")
    if len(parts) != 4 or parts[0] != PIN_HASH_SCHEME:
        return False
    try:
        iterations, salt = int(parts[1]), bytes.fromhex(parts[2])
    except ValueError:
        return False
    if iterations < 1:
        return False
    return hmac.compare_digest(hash_pin(pin, salt, iterations), stored)


class PinGate:
    """
    Online guessing: a six-digit PIN falls to 10^6 requests, which an unlimited
    localhost API serves in minutes. After PIN_FREE_FAILS wrong PINs in a row,
    each further attempt waits PIN_LOCK_SECONDS after the last wrong one; a
    correct PIN resets the count. Global, not per client: every client of this
    port is on this machine.
    """

    def __init__(self, clock=time.monotonic):
        self._lock = threading.Lock()
        self._fails = 0
        self._last = 0.0
        self._clock = clock

    def locked_for(self) -> int:
        with self._lock:
            if self._fails < PIN_FREE_FAILS:
                return 0
            return max(0, int(self._last + PIN_LOCK_SECONDS - self._clock() + 0.999))

    def check(self, pin: str, stored: str) -> dict:
        """-> {"ok": True} or {"ok": False, "reason": wrong|locked|unset, ...}."""
        if not (stored or "").strip():
            return {"ok": False, "reason": "unset",
                    "message": "no admin PIN is set in config.ini; admin actions are "
                               "blocked until one is (run the program with --set-admin-pin)"}
        if not pin:
            return {"ok": False, "reason": "wrong", "message": "admin PIN required"}
        wait = self.locked_for()
        if wait:
            return {"ok": False, "reason": "locked", "retryAfterS": wait,
                    "message": f"too many wrong admin PINs - try again in {wait} s"}
        ok = verify_pin(pin, stored)
        with self._lock:
            if ok:
                self._fails = 0
            else:
                self._fails += 1
                self._last = self._clock()
        return {"ok": True} if ok else {"ok": False, "reason": "wrong", "message": "bad admin PIN"}


def set_admin_pin(config_path: Path, pin: str) -> str:
    """Write a salted hash of `pin` into config.ini. Returns the stored value."""
    pin = str(pin or "").strip()
    if len(pin) < 4:
        raise ValueError("an admin PIN needs at least 4 characters")
    cp = load_config(config_path)
    stored = hash_pin(pin)
    cp.set("app", "admin_pin_sha256", stored)
    with open(config_path, "w", encoding="utf-8") as f:
        cp.write(f)
    return stored


# -- the sync folder (manual section 3; core/sync.ts is the TypeScript twin) --

MANIFEST_COLUMNS = ["device_id", "file", "row_count", "last_seq",
                    "uploaded_at_utc", "program_version"]
PULL_PREFIXES = (("items", "items_"), ("logs", "log_"), ("logs", "energy_"))
SANDBOX_PREFIX = "SBX-"
CHECKPOINT_KINDS = ("items_master", "event_log")


def names_device(name: str, device_id: str) -> bool:
    """Exact match on the stem after the first underscore -- never a substring:
    INV01 must not take INV011's file for its own."""
    stem = Path(name.replace("\\", "/")).stem
    return "_" in stem and stem.split("_", 1)[1] == device_id


def data_row_count(path: Path) -> int:
    """Rows excluding the header; 0 when absent or unreadable. Counts CSV
    records, so a quoted field holding a newline is still one row."""
    p = Path(path)
    if not p.exists():
        return 0
    try:
        with open(p, newline="", encoding="utf-8-sig") as f:
            return max(0, sum(1 for _ in csv.reader(f)) - 1)
    except (OSError, csv.Error, UnicodeDecodeError):
        return 0


def event_ids_in(path: Path) -> list:
    return sorted(existing_event_ids(path))


def last_seq(ids) -> int:
    best = 0
    for i in ids:
        tail = (i or "").rsplit("-", 1)[-1]
        if tail.isdigit():
            best = max(best, int(tail))
    return best


def plan_sync(inv: dict) -> dict:
    """The pure decisions, twin of core/sync.ts planSync. `inv` has deviceId,
    local [{target, rows, lastSeq}], published {path: rows}, remote
    [{path, rows}], held {name: rows}, acceptSandbox."""
    device = inv["deviceId"]
    plan = {"push": [], "pushRefused": [], "pull": [], "rejected": [], "skipped": []}
    for f in inv.get("local", []):
        if not names_device(f["target"], device):
            plan["pushRefused"].append({"file": f["target"], "reason": f"not a {device} file"})
            continue
        published = inv.get("published", {}).get(f["target"], 0)
        if f["rows"] < published:
            plan["pushRefused"].append({"file": f["target"],
                                        "reason": f"{f['rows']} rows here, {published} already published"})
            continue
        plan["push"].append(f)
    for r in sorted(inv.get("remote", []), key=lambda r: r["path"]):
        name = r["path"].replace("\\", "/").rsplit("/", 1)[-1]
        if not name.lower().endswith(".csv"):
            continue
        if not any(name.startswith(prefix) for _, prefix in PULL_PREFIXES):
            continue
        if names_device(name, device):
            continue
        if SANDBOX_PREFIX in name.upper() and not inv.get("acceptSandbox"):
            plan["skipped"].append({"file": r["path"], "reason": "a sandbox's file"})
            continue
        have = inv.get("held", {}).get(name)
        if have is not None and r["rows"] < have:
            plan["rejected"].append({"file": name, "have": have, "incoming": r["rows"]})
            continue
        plan["pull"].append({"from": r["path"], "to": name, "rows": r["rows"]})
    return plan


def replace_atomically(src: Path, dest: Path) -> None:
    """Copy so a reader sees the old file or the new one, never half of one.
    The .tmp suffix keeps it out of every *.csv glob."""
    tmp = dest.with_name(dest.name + ".tmp")
    shutil.copy2(src, tmp)
    os.replace(tmp, dest)          # atomic on Windows and POSIX


def write_atomically(dest: Path, text: str) -> None:
    tmp = dest.with_name(dest.name + ".tmp")
    with open(tmp, "w", newline="", encoding="utf-8") as f:
        f.write(text)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, dest)


def append_manifest(folder: Path, row: dict) -> None:
    """One row per upload, following the header already in the file: an old
    five-column manifest must stay aligned."""
    mpath = Path(folder) / "manifest.csv"
    header = None
    if mpath.exists() and mpath.stat().st_size:
        with open(mpath, newline="", encoding="utf-8-sig") as f:
            header = next(csv.reader(f), None)
    with open(mpath, "a", newline="", encoding="utf-8") as mf:
        w = csv.DictWriter(mf, fieldnames=header or MANIFEST_COLUMNS,
                           extrasaction="ignore", restval="")
        if not header:
            w.writeheader()
        w.writerow(row)


def checkpoint_names(folder: Path, kind: str) -> list:
    return sorted(p.name for p in folder.glob(kind + "_*.csv")) if folder.is_dir() else []


def pull_checkpoint(sync_folder: Path, synced_dir: Path) -> list:
    """Copy the newest reconciled checkpoint of each kind into
    synced_dir/reconciled/, then drop a held older one only when the newest
    contains every one of its rows. Returns the names copied."""
    src = Path(sync_folder) / "reconciled"
    copied = []
    if not src.is_dir():
        return copied
    dest_dir = Path(synced_dir) / "reconciled"
    for kind in CHECKPOINT_KINDS:
        found = checkpoint_names(src, kind)
        if not found:
            continue
        newest = found[-1]
        dest = dest_dir / newest
        if not dest.exists():
            dest_dir.mkdir(parents=True, exist_ok=True)
            replace_atomically(src / newest, dest)
            copied.append(newest)
        keep = set(existing_event_ids(dest))
        for old in checkpoint_names(dest_dir, kind):
            if old != newest and set(existing_event_ids(dest_dir / old)) <= keep:
                (dest_dir / old).unlink()
    return copied


def sync_now(sync_folder: str, device_id: str, own: dict, synced_dir: Path,
             accept_sandbox: bool = False) -> dict:
    """Push own files, pull everyone else's, pull the newest checkpoint.

    own: {"items/items_<id>.csv": local Path, "logs/log_<id>.csv": local Path}.
    Safe when the folder is missing or vanishes mid-sync: reported, never raised.
    """
    sf = Path(sync_folder) if sync_folder else None
    if not sf or not sf.is_dir():
        return {"ok": False, "error": f"sync folder not reachable: {sync_folder or '(not set)'}"}
    try:
        local = []
        for target, path in own.items():
            if Path(path).exists():
                local.append({"target": target, "rows": data_row_count(path),
                              "lastSeq": last_seq(existing_event_ids(path)), "path": path})
        remote = []
        for sub, prefix in PULL_PREFIXES:
            d = sf / sub
            if d.is_dir():
                for f in sorted(d.glob(prefix + "*.csv")):
                    remote.append({"path": f"{sub}/{f.name}", "rows": data_row_count(f)})
        synced_dir = Path(synced_dir)
        held = {p.name: data_row_count(p) for p in synced_dir.glob("*.csv")} if synced_dir.is_dir() else {}
        plan = plan_sync({
            "deviceId": device_id, "local": local,
            "published": {f["target"]: data_row_count(sf / f["target"]) for f in local},
            "remote": remote, "held": held, "acceptSandbox": accept_sandbox,
        })
        at = now_utc()
        pushed = []
        for f in plan["push"]:
            dest = sf / f["target"]
            dest.parent.mkdir(parents=True, exist_ok=True)
            replace_atomically(Path(f["path"]), dest)
            append_manifest(sf, {"device_id": device_id, "file": f["target"],
                                 "row_count": f["rows"], "last_seq": f["lastSeq"],
                                 "uploaded_at_utc": at, "program_version": PROGRAM_VERSION})
            pushed.append(f["target"])
        synced_dir.mkdir(parents=True, exist_ok=True)
        for p in plan["pull"]:
            replace_atomically(sf / p["from"], synced_dir / p["to"])
        checkpoint = pull_checkpoint(sf, synced_dir)
    except OSError as exc:
        # The folder passed the check and then went away: OneDrive unmounted, a
        # USB drive pulled. Every write is to a temp name, so nothing is half
        # written under a real name; the next sync retries.
        return {"ok": False, "error": f"sync folder stopped responding mid-sync: {exc}"}
    out = {"ok": True, "at": at, "pushed": pushed,
           "pulled": [p["to"] for p in plan["pull"]],
           "pushRefused": plan["pushRefused"], "rejected": plan["rejected"],
           "skipped": plan["skipped"], "checkpoint": checkpoint}
    if plan["rejected"]:
        out["warning"] = (f"{len(plan['rejected'])} synced file(s) had FEWER rows than the copy "
                          "already held and were not pulled. An append-only ledger never "
                          "shrinks - check whether one was edited or truncated.")
    return out


def stamp_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y%m%d_%H%M%S")


def publish_checkpoint(sync_folder: str, files: dict, stamp: str = None) -> dict:
    """Write reconciled/<kind>_<stamp>.csv for each of items_master, event_log,
    status, atomically and never over an existing file. `files` maps kind ->
    CSV text, already computed by ledger/core."""
    sf = Path(sync_folder) if sync_folder else None
    if not sf or not sf.is_dir():
        return {"ok": False, "error": f"sync folder not reachable: {sync_folder or '(not set)'}"}
    stamp = stamp or stamp_now()
    expected = {"items_master": ",".join(ITEM_COLUMNS), "event_log": ",".join(EVENT_COLUMNS)}
    for kind in ("items_master", "event_log", "status"):
        text = files.get(kind)
        if not isinstance(text, str) or not text.strip():
            return {"ok": False, "error": f"{kind} is missing"}
        if kind in expected and text.lstrip("﻿").splitlines()[0].strip() != expected[kind]:
            return {"ok": False, "error": f"{kind} does not carry the contract header"}
    rec = sf / "reconciled"
    names = [f"{kind}_{stamp}.csv" for kind in ("items_master", "event_log", "status")]
    try:
        rec.mkdir(parents=True, exist_ok=True)
        if any((rec / n).exists() for n in names):
            return {"ok": False, "error": "a checkpoint with this timestamp already exists; "
                                          "wait a second and retry"}
        for kind, name in zip(("items_master", "event_log", "status"), names):
            write_atomically(rec / name, files[kind])
    except OSError as exc:
        return {"ok": False, "error": f"sync folder stopped responding: {exc}"}
    return {"ok": True, "files": names}


# -- HTTP --------------------------------------------------------------------

class Host:
    def __init__(self, root: Path, demo: bool = False):
        self.root = root
        self.demo = demo
        self.config_path = root / "config.ini"
        self.config = load_config(self.config_path)
        self.device_id = self.config.get("app", "device_id")
        self.port = self.config.getint("app", "port", fallback=5001)
        self.bind = self.config.get("app", "bind", fallback="127.0.0.1")
        # Demo mode is a different folder, not a flag every write path has to
        # remember. Jones asked twice for a demo that cannot overwrite the real
        # ledgers, and a separate directory is the only version of that promise
        # which cannot be broken by a missed branch.
        self.data_dir = root / ("data-demo" if demo else "data")
        self.items_path = self.data_dir / f"items_{self.device_id}.csv"
        self.events_path = self.data_dir / f"log_{self.device_id}.csv"
        ensure_ledger(self.items_path, ITEM_COLUMNS)
        ensure_ledger(self.events_path, EVENT_COLUMNS)
        self.static_dir = bundled_dir()
        # Peers' files pulled from the sync folder, and the reconciled
        # checkpoints under synced/reconciled/. Never written by this device.
        self.synced_dir = self.data_dir / "synced"
        self.last_sync_path = self.data_dir / "last_sync.txt"
        self.pin_gate = PinGate()
        self._sync_lock = threading.Lock()

    # -- config-backed settings ----------------------------------------------

    def admin_pin_hash(self) -> str:
        return self.config.get("app", "admin_pin_sha256", fallback="").strip()

    def sync_folder(self) -> str:
        return self.config.get("app", "sync_folder", fallback="").strip()

    def _save_config(self) -> None:
        with open(self.config_path, "w", encoding="utf-8") as f:
            self.config.write(f)

    def set_sync_folder(self, path: str) -> dict:
        path = (path or "").strip()
        self.config.set("app", "sync_folder", path)
        self._save_config()
        return self.sync_status()

    def last_synced(self):
        """When this install last synced; kept on disk so it survives a restart
        taken while the folder is away (the 'last synced' banner)."""
        try:
            return self.last_sync_path.read_text(encoding="utf-8").strip() or None
        except OSError:
            return None

    def sync_status(self) -> dict:
        folder = self.sync_folder()
        return {"syncFolder": folder,
                "reachable": bool(folder) and Path(folder).is_dir(),
                "lastSyncedUtc": self.last_synced()}

    # -- admin PIN -----------------------------------------------------------

    def check_pin(self, pin) -> dict:
        stored = self.admin_pin_hash()
        verdict = self.pin_gate.check(str(pin or ""), stored)
        if verdict["ok"] and pin_hash_is_legacy(stored):
            # Migrate on read: the unsalted sha256 an older install wrote is
            # replaced by a salted hash the first time the right PIN is typed.
            self.config.set("app", "admin_pin_sha256", hash_pin(str(pin)))
            try:
                self._save_config()
            except OSError:
                pass
        return verdict

    # -- sync ----------------------------------------------------------------

    def sync(self) -> dict:
        with self._sync_lock:
            out = sync_now(self.sync_folder(), self.device_id, {
                f"items/items_{self.device_id}.csv": self.items_path,
                f"logs/log_{self.device_id}.csv": self.events_path,
            }, self.synced_dir, accept_sandbox=self.demo)
            if out.get("ok"):
                try:
                    self.last_sync_path.write_text(out["at"], encoding="utf-8")
                except OSError:
                    pass
            out["lastSyncedUtc"] = self.last_synced()
            out["syncFolder"] = self.sync_folder()
            return out

    def publish(self, payload: dict) -> tuple:
        verdict = self.check_pin(payload.get("pin"))
        if not verdict["ok"]:
            return (429 if verdict["reason"] == "locked" else 403), dict(verdict, error=verdict["message"])
        out = publish_checkpoint(self.sync_folder(), {
            "items_master": payload.get("items"),
            "event_log": payload.get("events"),
            "status": payload.get("status"),
        })
        return (200 if out["ok"] else 409), out

    def synced_files(self) -> dict:
        def read_all(folder: Path, prefixes) -> list:
            if not folder.is_dir():
                return []
            return [{"name": p.name, "text": read_text(p)}
                    for p in sorted(folder.glob("*.csv"))
                    if p.name.startswith(prefixes)]
        return {
            "synced": read_all(self.synced_dir, ("items_", "log_")),
            "checkpoints": read_all(self.synced_dir / "reconciled", CHECKPOINT_KINDS),
        }

    def meta(self) -> dict:
        locations = dict(self.config.items("locations")) if self.config.has_section("locations") else {}
        return {
            "deviceId": self.device_id,
            "port": self.port,
            "programVersion": PROGRAM_VERSION,
            "schemaVersion": SCHEMA_VERSION,
            "statusAlgorithmVersion": STATUS_ALGORITHM_VERSION,
            "locations": locations,
            "dataDir": str(self.data_dir),
            "demoMode": self.demo,
            # Whether a PIN is set -- never the hash. The host checks the PIN
            # itself (POST /api/admin/pin) and keeps the attempt count, so the
            # hash stays in config.ini and a reload cannot reset the limit.
            "adminPinSet": bool(self.admin_pin_hash()),
            "itemsFile": self.items_path.name,
            "eventsFile": self.events_path.name,
            "offline": True,
            **self.sync_status(),
        }

    def ledgers(self) -> dict:
        return {
            "items": read_text(self.items_path),
            "events": read_text(self.events_path),
            **self.synced_files(),
        }

    def mirror(self, payload: dict) -> dict:
        items = append_rows(self.items_path, ITEM_COLUMNS, payload.get("items") or "", self.device_id)
        events = append_rows(self.events_path, EVENT_COLUMNS, payload.get("events") or "", self.device_id)
        return {
            "itemsWritten": items["written"],
            "eventsWritten": events["written"],
            "duplicatesSkipped": items["duplicates"] + events["duplicates"],
            "collisions": items["collisions"] + events["collisions"],
            "foreignRefused": items["foreign"] + events["foreign"],
        }


def make_handler(host: Host):
    class Handler(BaseHTTPRequestHandler):
        server_version = "RaidLedgerHost/1.0"

        def log_message(self, *args):
            pass                                # keep the console quiet

        def _send_json(self, code, payload):
            body = json.dumps(payload).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _send_file(self, path: Path):
            ctype, _ = mimetypes.guess_type(str(path))
            self.send_response(200)
            self.send_header("Content-Type", ctype or "application/octet-stream")
            self.send_header("Content-Length", str(path.stat().st_size))
            # The whole point is offline operation: never let a stale cache win.
            self.send_header("Cache-Control", "no-cache")
            self.end_headers()
            # Stream in chunks, never one big write. Winsock fails a single
            # large send() with WSAENOBUFS under load: the 278 KB bundle came
            # back as ERR_NO_BUFFER_SPACE on Windows CI, the page loaded with
            # no JavaScript, and three e2e tests failed downstream of it. This
            # is what the standard library's own file handler does.
            with open(path, "rb") as f:
                shutil.copyfileobj(f, self.wfile, SEND_CHUNK_BYTES)

        def do_GET(self):
            path = urlparse(self.path).path
            try:
                if path == "/api/meta":
                    return self._send_json(200, host.meta())
                if path == "/api/ledgers":
                    return self._send_json(200, host.ledgers())
                if path == "/api/sync":
                    return self._send_json(200, host.sync_status())
                if path.startswith("/api/"):
                    # Never let an API path fall through to the SPA fallback: a
                    # typo would return index.html with a 200 and look like it
                    # worked. Unknown API routes are a JSON 404.
                    return self._send_json(404, {"error": "no route: " + path})
                return self._serve_static(path)
            except Exception as exc:                      # surface, never crash
                return self._send_json(500, {"error": f"{type(exc).__name__}: {exc}"})

        def do_POST(self):
            path = urlparse(self.path).path
            try:
                length = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(length) if length else b"{}"
                try:
                    payload = json.loads(raw)
                except json.JSONDecodeError:
                    return self._send_json(400, {"error": "body must be JSON"})
                if not isinstance(payload, dict):
                    return self._send_json(400, {"error": "body must be a JSON object"})
                if path == "/api/mirror":
                    return self._send_json(200, host.mirror(payload))
                if path == "/api/sync":
                    return self._send_json(200, host.sync())
                if path == "/api/sync/folder":
                    return self._send_json(200, host.set_sync_folder(str(payload.get("path") or "")))
                if path == "/api/admin/pin":
                    verdict = host.check_pin(payload.get("pin"))
                    code = 200 if verdict["ok"] else 429 if verdict["reason"] == "locked" else 403
                    return self._send_json(code, verdict)
                if path == "/api/admin/checkpoint":
                    code, out = host.publish(payload)
                    return self._send_json(code, out)
                return self._send_json(404, {"error": "no route: " + path})
            except ValueError as exc:
                return self._send_json(400, {"error": str(exc)})
            except Exception as exc:
                return self._send_json(500, {"error": f"{type(exc).__name__}: {exc}"})

        def _serve_static(self, path: str):
            rel = "index.html" if path in ("/", "") else path.lstrip("/")
            target = (host.static_dir / rel).resolve()
            try:
                target.relative_to(host.static_dir.resolve())
            except ValueError:
                return self._send_json(403, {"error": "path outside the bundle"})
            if target.is_file():
                return self._send_file(target)
            # Single-page app: unknown paths fall back to index.html.
            index = host.static_dir / "index.html"
            if index.is_file():
                return self._send_file(index)
            return self._send_json(404, {"error": "static assets missing from this build"})

    return Handler


# Ports the other lab programs own (LAB_SELF_HOSTING_MANUAL.md section 1).
# Falling back onto one of these would take the RFID or Energy program's place
# and be maddening to diagnose, so they are skipped even when free.
RESERVED_PORTS = {5002: "RFID Ledger", 5003: "Energy Ledger"}

# Winsock exposes SO_EXCLUSIVEADDRUSE; no POSIX stack does. Its presence is the
# reliable way to detect the socket semantics, not the platform name.
_WINDOWS_SOCKETS = hasattr(socket, "SO_EXCLUSIVEADDRUSE")


def find_free_port(preferred: int, bind: str) -> int:
    """Use the configured port when free, otherwise the next one that is."""
    for candidate in range(preferred, preferred + 20):
        if candidate != preferred and candidate in RESERVED_PORTS:
            continue                       # belongs to another team's program
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            if _WINDOWS_SOCKETS:
                # SO_REUSEADDR means something different on Windows: it lets this
                # bind SUCCEED on a port another process is already listening on.
                # A probe using it called such a port free, the new host bound
                # beside a stale instance, and the browser's requests were split
                # between two processes with two data folders. Ask the question
                # Windows actually answers: "is this port exclusively mine?"
                s.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
            else:
                # POSIX: reuse a port still in TIME_WAIT from our own last run.
                s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                s.bind((bind, candidate))
                return candidate
            except OSError:
                continue
    raise RuntimeError(f"no free port in {preferred}..{preferred + 19}")


class LedgerHTTPServer(ThreadingHTTPServer):
    """
    http.server turns SO_REUSEADDR on for every HTTPServer. On Windows that is
    the same hazard as in find_free_port: the server would bind a port a stale
    instance still holds and share its traffic. Keep the POSIX convenience,
    refuse the Windows sharing.
    """
    allow_reuse_address = not _WINDOWS_SOCKETS


def wants_demo(argv) -> bool:
    """`--demo` keeps everything in data-demo/ beside the program."""
    return "--demo" in argv


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    root = base_dir()
    demo = wants_demo(argv)
    if "--set-admin-pin" in argv:
        # Prompted, never taken from argv: a PIN on the command line lands in
        # shell history and in every process listing.
        pin = getpass.getpass("new admin PIN: ")
        if pin != getpass.getpass("again: "):
            print("the two PINs differ; nothing changed", flush=True)
            return 1
        set_admin_pin(root / "config.ini", pin)
        print("admin PIN set (salted PBKDF2 in config.ini)", flush=True)
        return 0
    host = Host(root, demo=demo)
    port = find_free_port(host.port, host.bind)
    host.port = port

    server = LedgerHTTPServer((host.bind, port), make_handler(host))
    url = f"http://localhost:{port}"

    # flush=True throughout: stdout is block-buffered when it is not a
    # terminal, so a user redirecting output to a file -- or a supervisor
    # killing the process -- would otherwise see nothing at all.
    print("RAID Lab Inventory Ledger", flush=True)
    if demo:
        print("  DEMO MODE : writing to data-demo/ -- the real ledgers are untouched", flush=True)
    print(f"  device id : {host.device_id}", flush=True)
    print(f"  data      : {host.data_dir}", flush=True)
    print(f"  open      : {url}", flush=True)
    print("  press Ctrl+C to stop", flush=True)

    if "--no-browser" not in argv:
        threading.Timer(0.8, lambda: webbrowser.open(url)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nstopped. your ledgers are in", host.data_dir, flush=True)
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
