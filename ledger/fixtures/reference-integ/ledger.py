"""
ledger.py — shared helpers for the RAID Lab baseline ledger apps.

Standard library only, on purpose: this file must run on the embedded Python
runtime with zero installs. The canonical column schemas here are the API
contract between the Inventory, RFID, and Energy programs — see
LAB_SELF_HOSTING_MANUAL.md section 2 before changing anything.
"""
import csv
import hashlib
import hmac
import io
import json
import os
import re
import secrets
import shutil
import socket
import sys
import threading
import webbrowser
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse, parse_qs

VERSION = "1.0-baseline"

EVENT_COLS = ["event_id", "device_id", "seq", "user", "datetime_utc",
              "event_type", "value", "location_context", "command_context",
              "reader_id", "antenna_id", "avg_rssi_dbm", "read_count",
              "window_start_utc", "window_end_utc", "confidence", "notes"]

# action is the replay verb. add | revise | retire are applied directly, on
# every station, whichever station wrote them: adding needs no PIN, revise and
# retire need the admin PIN on the station that writes them. Write access to
# the shared folder is the trust boundary; see inventory_ledger/app.py,
# item_row_is_authoritative. propose is a REQUEST (from an unattended program)
# and waits until an approve row names it in ref_event_id (reject records the
# refusal) - a work queue, not a security control.
ITEM_COLS = ["event_id", "item_id", "action", "description", "category",
             "gtin", "serial_number", "epc", "user", "datetime_utc",
             "ref_event_id"]

ITEM_ACTIONS_DIRECT = ("add", "revise", "retire")
ITEM_ACTIONS_GATED = ("propose",)
ITEM_ACTIONS_DECISION = ("approve", "reject")

# An item_id names one physical thing on every install, so it is minted the
# way event_id is: by an install, from that install's own counter, with the
# install's name in it. ITM-0001 used to be minted from the highest number in
# the computed master, so two installs adding offline both minted ITM-0001,
# and approving one install's item on the other replaced the local item in the
# master - the row stayed on disk, the lookup silently resolved to the other
# thing, and nothing reported an error. Ids already written in the old form
# stay valid; that form is simply never minted again.
ITEM_ID_PREFIX = "ITM"
ITEM_ID_PAD = 4


def item_minter(device_id):
    """The install's part of an item_id: FA7535 for INV-FA7535.

    A hand-set legacy device_id with no INV- prefix (INV01) is used whole.
    """
    d = (device_id or "").strip().upper()
    if not d:
        raise ValueError("an item_id needs the install that minted it")
    return d[len("INV-"):] if d.startswith("INV-") and len(d) > len("INV-") else d


def format_item_id(device_id, n):
    """ITM-<minter>-<n>. Padding is a minimum, not a ceiling."""
    if n < 1:
        raise ValueError("item numbers start at 1")
    return f"{ITEM_ID_PREFIX}-{item_minter(device_id)}-{n:0{ITEM_ID_PAD}d}"


def parse_item_id(item_id):
    """-> (minter, n), with minter "" for a legacy ITM-0001; None if not an id.

    The number is the tail after the LAST hyphen, so a minter that contains
    one still parses.
    """
    s = (item_id or "").strip()
    head, _, tail = s.rpartition("-")
    if not tail.isdigit() or not (head == ITEM_ID_PREFIX
                                  or head.startswith(ITEM_ID_PREFIX + "-")):
        return None
    return head[len(ITEM_ID_PREFIX) + 1:], int(tail)


def next_item_number(item_ids, device_id):
    """Next free number in THIS install's series, from every id ever written.

    Every row counts, approved or not: a number that was written once is never
    handed out again, even if the row that carried it was never approved.
    Another install's ids and legacy ids are separate series and cannot
    collide with this one, so they are not counted.
    """
    mine = item_minter(device_id)
    parsed = (parse_item_id(i) for i in item_ids)
    return 1 + max((n for p in parsed if p for m, n in [p] if m == mine),
                   default=0)

ENERGY_COLS = ["event_id", "device_id", "seq", "datetime_utc", "source_type",
               "source_id", "metric", "value", "unit", "quality", "notes"]

# Physical inventory audit records (Companion Book Sec.12.4: sample N items,
# physically verify each, score = matches / sampled). Additive, not part of
# the two-ledger contract in LAB_SELF_HOSTING_MANUAL.md Sec.2 - training/QA
# data, never consulted by the status algorithm.
AUDIT_COLS = ["audit_id", "device_id", "seq", "operator", "datetime_utc",
              "item_id", "expected_state", "result", "notes"]


def now_utc():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def sha256(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


# The admin PIN is six digits, so its whole space is 10^6. A bare sha256 of it
# (the original format) is reversed by a lookup table built in about a second,
# by anyone who can read config.ini. Salted PBKDF2 makes each install's hash
# its own search, and each guess cost a fraction of a second. It cannot make a
# six-digit PIN strong against an attacker holding the file - the manual (4)
# says the PIN guards against accidents, not that - but it stops the stored
# value from being the PIN in disguise.
PIN_HASH_SCHEME = "pbkdf2_sha256"
PIN_HASH_ITERATIONS = 600_000   # OWASP 2023 figure for PBKDF2-HMAC-SHA256


def hash_pin(pin, salt=None, iterations=PIN_HASH_ITERATIONS):
    """`pbkdf2_sha256$<iterations>$<salt hex>$<hash hex>` for config.ini."""
    salt = salt or secrets.token_bytes(16)
    dk = hashlib.pbkdf2_hmac("sha256", str(pin).encode("utf-8"), salt, iterations)
    return f"{PIN_HASH_SCHEME}${iterations}${salt.hex()}${dk.hex()}"


def pin_hash_is_legacy(stored):
    """True for the original unsalted sha256 hex, which is migrated on the
    next correct PIN (the PIN itself is needed to compute the new hash)."""
    return bool(re.fullmatch(r"[0-9a-fA-F]{64}", (stored or "").strip()))


def verify_pin(pin, stored):
    """Constant-time check of a PIN against either stored format. An empty or
    unrecognised stored value matches nothing: fail closed."""
    stored = (stored or "").strip()
    pin = str(pin)
    if pin_hash_is_legacy(stored):
        return hmac.compare_digest(sha256(pin), stored.lower())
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


def ensure_config(path="config.ini"):
    """Create config.ini from config.ini.example when it's missing.

    config.ini is per-install (device_id, sync folder, generated PIN hash) so
    it's gitignored; the .example is what's committed. This keeps a fresh
    `git clone` working the same as a fresh unzip - no setup step either way.
    """
    p = Path(path)
    example = p.with_suffix(p.suffix + ".example")
    if not p.exists() and example.exists():
        shutil.copy2(example, p)
        print(f"Created {p.name} from {example.name}.")
    return p


def write_config_value(path, key, value, section=None):
    """Rewrite a single `key = value` line in place, preserving comments.

    configparser.write() would drop every comment in the file, and these
    config files are half documentation - so do a targeted line edit instead.
    With `section`, only that [section] is searched: `port` is in both [app]
    and [reporting]. Returns True if the key was found and rewritten.
    """
    p = Path(path)
    lines = p.read_text(encoding="utf-8-sig").splitlines()
    pattern = re.compile(r"^(\s*" + re.escape(key) + r"\s*=).*$", re.IGNORECASE)
    current = None
    for i, line in enumerate(lines):
        head = re.match(r"^\s*\[([^\]]+)\]", line)
        if head:
            current = head.group(1).strip().lower()
            continue
        if section is not None and current != section.lower():
            continue
        if pattern.match(line):
            # A function, not a template string: the value is written
            # literally. As a template, C:\Users raised "bad escape \U" and a
            # \1 or \t inside a path would have been rewritten silently.
            lines[i] = pattern.sub(lambda m: m.group(1) + " " + value, line)
            p.write_text("\n".join(lines) + "\n", encoding="utf-8")
            return True
    return False


def load_config(path):
    """Tiny INI reader (section -> key -> value). Values kept as strings."""
    import configparser
    ensure_config(path)
    cp = configparser.ConfigParser()
    cp.read(path, encoding="utf-8-sig")   # -sig: tolerate Notepad's BOM
    return cp


SANDBOX_PREFIX = "SBX-"


def home_dir(app_dir, argv=None, start_dir=None):
    """The folder a program keeps its config and data in.

    Its own folder, unless started with `--home DIR`: then DIR. The code
    always runs from app_dir; only config.ini, data and the per-install
    files (actions.json, verify.json) live in the home. This is how the
    sandbox (Start_Sandbox.bat) runs the same programs on separate data.

    A relative DIR is relative to start_dir, the folder the program was
    started from: the programs chdir into their own folder at once, and
    resolving against that put a sandbox's data somewhere else. DIR must
    already hold a config.ini (sandbox_setup.py makes one); a missing one
    is refused rather than created, because a config made here would not
    be a sandbox's.
    """
    argv = sys.argv if argv is None else argv
    if "--home" not in argv:
        return Path(app_dir)
    i = argv.index("--home")
    if i + 1 >= len(argv) or argv[i + 1].startswith("--"):
        sys.exit("--home needs a folder")
    home = Path(argv[i + 1])
    if not home.is_absolute():
        home = Path(start_dir or Path.cwd()) / home
    home = home.resolve()
    if not (home / "config.ini").exists():
        sys.exit(f"\nREFUSING TO START: {home} has no config.ini. For the sandbox, run "
                 f"Start_Sandbox.bat (or sandbox_setup.py), which makes one.\n")
    return home


def check_sandbox(is_sandbox, device_id, sync_folder):
    """Refuse to start when sandbox and real data could mix.

    A sandbox is for demos and practice; its rows must never reach the real
    ledger. Its device_id starts with SBX- (so its files are recognisable
    anywhere), and its sync folder is blank or a sandbox-only one. A real
    install never runs under an SBX- id. Returns None, or exits with the
    reason and the fix.
    """
    sbx_id = (device_id or "").upper().startswith(SANDBOX_PREFIX)
    if is_sandbox and not sbx_id:
        sys.exit(f"\nREFUSING TO START: this config says sandbox = true, but its device_id "
                 f"{device_id} is not a sandbox id (SBX-...). It was probably copied from a "
                 f"real install. Clear device_id in this sandbox's config.ini and restart; a "
                 f"sandbox id is generated.\n")
    if sbx_id and not is_sandbox:
        sys.exit(f"\nREFUSING TO START: device_id {device_id} belongs to a sandbox, but this "
                 f"config doesn't say sandbox = true. A real install must never run on sandbox "
                 f"data. Use Start_Sandbox.bat for the sandbox.\n")
    if is_sandbox and sync_folder and "sandbox" not in str(sync_folder).lower():
        sys.exit(f"\nREFUSING TO START: a sandbox may not sync to {sync_folder}. Leave "
                 f"sync_folder blank, or use a sandbox-only folder with 'sandbox' in its "
                 f"path, so demo rows can never reach the real ledger.\n")


def ensure_device_id(cfg_path, cfg, prefix):
    """Return this install's device_id, generating a unique one on first run.

    Every event_id is device_id + "-" + seq, and merged_rows() dedupes by
    event_id. So two installs that share a device_id mint *identical*
    event_ids, and the union merge silently discards the second install's
    rows as duplicates - data loss with no error and no conflict.

    That is not hypothetical: the program is distributed by emailing a zip,
    so every fresh unzip started from the same shipped default. The shipped
    config therefore leaves device_id blank, and a random suffix is generated
    and written back to config.ini the first time the program runs.

    An install that already has a device_id keeps it - renaming it would
    orphan the ledger files already named after it.
    """
    current = cfg.get("app", "device_id", fallback="").strip()
    if current:
        return current

    device_id = f"{prefix}-{secrets.token_hex(3).upper()}"
    if not write_config_value(cfg_path, "device_id", device_id):
        raise RuntimeError(
            f"Could not write device_id into {cfg_path}. The file must contain "
            f"a 'device_id =' line under [app]; add one and restart."
        )
    bar = "=" * 62
    # flush=True: when stdout is a pipe rather than a console this banner is
    # buffered and can be lost entirely, which is how the admin PIN banner
    # went missing once. The id is not recoverable from anywhere else.
    print(
        "\n" + bar
        + "\n  This install's DEVICE ID is: " + device_id
        + "\n  Generated because config.ini had none. It names every ledger"
        + "\n  file this machine writes, and must stay unique across the lab."
        + "\n" + bar + "\n",
        flush=True,
    )
    return device_id


def extend_csv_header(path, columns):
    """Extend a CSV file's older, shorter header to `columns`, in place.

    A writer that appends one value per column in `columns` to a file whose
    header is still shorter puts the extra values past the end of the header,
    and csv.DictReader files them under the key None - a silent corruption.
    Only *appending* columns is a legal change, and only the header line is
    rewritten: every data row stays byte-identical, and the new fields read
    as empty for older rows. Anything else (a renamed or reordered column) is
    refused rather than guessed at. Returns the old header if it changed it.
    """
    path = Path(path)
    with open(path, newline="", encoding="utf-8") as f:
        existing = next(csv.reader(f), None)
    if existing is None or existing == list(columns):
        return None
    if list(columns[:len(existing)]) != existing:
        raise RuntimeError(
            f"{path.name}: header does not match this program's schema "
            f"and is not an older prefix of it. Refusing to touch the file.\n"
            f"  on disk: {existing}\n  expected: {list(columns)}"
        )
    # newline="" on both ends: without it the read translates CRLF to LF and
    # the write puts CRLF back, so every *data* row is rewritten too. The
    # whole point is that only line 0 changes.
    with open(path, "r", newline="", encoding="utf-8") as f:
        text = f.readlines()
    buf = io.StringIO(newline="")
    csv.writer(buf).writerow(columns)
    header = buf.getvalue()
    if len(text) > 1 and not header.endswith(("\r\n", "\n")):
        header += "\r\n"
    text[0] = header
    tmp = path.with_suffix(path.suffix + ".tmp")
    with open(tmp, "w", newline="", encoding="utf-8") as f:
        f.writelines(text)
    tmp.replace(path)          # atomic on Windows and POSIX
    return existing


class Ledger:
    """One append-only CSV owned by THIS device. Never edited, only appended.

    A threading lock serializes appends; seq is derived from the file so the
    counter survives restarts.
    """

    def __init__(self, path, columns, id_prefix):
        self.path = Path(path)
        self.columns = columns
        self.id_prefix = id_prefix          # e.g. "INV01" or "INV01-I"
        self._lock = threading.Lock()
        if not self.path.exists():
            self.path.parent.mkdir(parents=True, exist_ok=True)
            with open(self.path, "w", newline="", encoding="utf-8") as f:
                csv.writer(f).writerow(columns)
        else:
            self._migrate_header()

    def _migrate_header(self):
        """Extend an older, shorter header to match self.columns, at open
        time. See extend_csv_header: data rows are never rewritten."""
        existing = extend_csv_header(self.path, self.columns)
        if existing is not None:
            print(f"{self.path.name}: header extended to {len(self.columns)} columns "
                  f"(was {len(existing)}); data rows untouched.", flush=True)

    def rows(self):
        with open(self.path, newline="", encoding="utf-8") as f:
            # restval="": a row written before a column was appended is
            # short, and DictReader would otherwise give None for the
            # missing field - which every .strip()/.lower() call downstream
            # would raise on.
            return list(csv.DictReader(f, restval=""))

    def _next_seq(self):
        rows = self.rows()
        best = 0
        for r in rows:
            eid = r.get("event_id", "")
            if eid.startswith(self.id_prefix + "-"):
                tail = eid.rsplit("-", 1)[-1]
                if tail.isdigit():
                    best = max(best, int(tail))
        return best + 1

    def append(self, row):
        """Append one event. Fills event_id/seq/datetime if missing. Returns row."""
        with self._lock:
            seq = self._next_seq()
            row = dict(row)
            row.setdefault("seq", str(seq))
            row.setdefault("event_id", f"{self.id_prefix}-{seq:06d}")
            row.setdefault("datetime_utc", now_utc())
            with open(self.path, "a", newline="", encoding="utf-8") as f:
                csv.DictWriter(f, fieldnames=self.columns).writerow(
                    {c: row.get(c, "") for c in self.columns})
            return row


def read_csv_rows(path):
    try:
        with open(path, newline="", encoding="utf-8") as f:
            return list(csv.DictReader(f, restval=""))
    except Exception:
        return []


def merged_rows(local_paths, synced_dir, name_prefix):
    """Union of rows across our files + synced copies, deduped by event_id,
    deterministically ordered by (datetime_utc, device_id, seq)."""
    files = [Path(p) for p in local_paths if Path(p).exists()]
    sd = Path(synced_dir)
    if sd.exists():
        files += sorted(p for p in sd.glob(name_prefix + "*.csv"))
    rows, seen = [], set()
    for fp in files:
        for r in read_csv_rows(fp):
            eid = r.get("event_id", "")
            if eid and eid in seen:
                continue
            seen.add(eid)
            rows.append(r)
    def _key(r):
        try:
            s = int(r.get("seq") or 0)
        except ValueError:
            s = 0
        return (r.get("datetime_utc", ""), r.get("device_id", ""), s)
    rows.sort(key=_key)
    return rows


SYNC_BACKENDS = ("folder",)

# manifest.csv in the sync folder: one row per upload (manual section 3 rule 2).
MANIFEST_COLS = ["device_id", "file", "row_count", "last_seq",
                 "uploaded_at_utc", "program_version"]


def sync_now(sync_folder, device_id, push_map, pull_specs, synced_dir,
             backend="folder", accept_sandbox=False):
    """push_map: {local_path: subpath_in_sync_folder}
       pull_specs: [(subdir, glob_pattern), ...] — copies others' files locally.
       Appends a manifest row per pushed file. Safe to call when offline
       (returns ok=False, nothing breaks).

    `backend` names how files move. "folder" - a synced directory, a mapped
    drive, a NAS share - is the only one implemented. It is a parameter rather
    than an assumption because every other part of the system already treats
    file movement as opaque: nothing outside this function knows how a row
    reaches another machine. Swapping in object storage or an HTTP endpoint
    means writing another branch here and changing no other file.

    Whatever the backend, it stores IMMUTABLE records keyed by name and the
    current state is computed by replay. A backend that lets a row be edited
    in place breaks the merge that everything else depends on.
    """
    if backend not in SYNC_BACKENDS:
        return {"ok": False,
                "error": f"sync_backend '{backend}' is not implemented; "
                         f"known backends: {', '.join(SYNC_BACKENDS)}"}
    sf = Path(sync_folder) if sync_folder else None
    if not sf or not sf.exists():
        return {"ok": False, "error": f"sync folder not reachable: {sync_folder}"}
    try:
        return _sync_folder(sf, device_id, push_map, pull_specs, synced_dir,
                            accept_sandbox)
    except OSError as e:
        # The folder passed the check above and then went away: OneDrive
        # unmounted, a USB drive pulled, a share dropped. Raising here used
        # to kill the auto-sync thread for the rest of the program's life.
        # Every write below is to a temp name or appends whole rows, so
        # stopping part-way leaves nothing half-written under a real name.
        return {"ok": False, "error": f"sync folder stopped responding mid-sync: {e}",
                "at": now_utc()}


def _names_device(name, device_id):
    """Is `name` (log_INV01.csv, items/items_INV01.csv) this device's file?

    An exact match on the part after the first underscore. This was a
    substring test, so INV01 treated INV011's files as its own and never
    pulled them.
    """
    stem = Path(name).stem
    return "_" in stem and stem.split("_", 1)[1] == device_id


def _replace_atomically(src, dest):
    """Copy src over dest so a reader sees the old file or the new one,
    never half of one. The .tmp suffix keeps it out of every *.csv glob."""
    tmp = dest.with_name(dest.name + ".tmp")
    shutil.copy2(src, tmp)
    os.replace(tmp, dest)      # atomic on Windows and POSIX


def _last_seq(rows):
    """Highest sequence number in a device's file, from its event_ids."""
    best = 0
    for r in rows:
        tail = (r.get("event_id") or "").rsplit("-", 1)[-1]
        if tail.isdigit():
            best = max(best, int(tail))
    return best


def append_manifest(sf, row):
    """One row per upload, in the layout of the manifest already there.

    A folder made from the old skeleton has a five-column header with no
    last_seq, and machines on older versions keep appending five values to
    it. Writing six would shift every column after the fourth, so the row
    follows the file's own header; a new manifest gets MANIFEST_COLS.
    """
    mpath = Path(sf) / "manifest.csv"
    header = None
    if mpath.exists() and mpath.stat().st_size:
        with open(mpath, newline="", encoding="utf-8") as f:
            header = next(csv.reader(f), None)
    with open(mpath, "a", newline="", encoding="utf-8") as mf:
        w = csv.DictWriter(mf, fieldnames=header or MANIFEST_COLS,
                           extrasaction="ignore", restval="")
        if not header:
            w.writeheader()
        w.writerow(row)


def _sync_folder(sf, device_id, push_map, pull_specs, synced_dir, accept_sandbox):
    pushed, pulled, refused = [], 0, []
    for local, sub in push_map.items():
        lp = Path(local)
        if not lp.exists():
            continue
        dest = sf / sub
        if not _names_device(sub, device_id):
            refused.append({"file": sub, "reason": f"not a {device_id} file"})
            continue
        mine, published = data_row_count(lp), data_row_count(dest)
        if mine < published:
            # The device's own file is append-only too. A shorter local copy
            # (restored from an old backup, edited in Excel) would replace
            # the only full copy left, and every peer would refuse it.
            refused.append({"file": sub, "reason": f"{mine} rows here, "
                                                   f"{published} already published"})
            continue
        dest.parent.mkdir(parents=True, exist_ok=True)
        _replace_atomically(lp, dest)
        rows = read_csv_rows(lp)
        append_manifest(sf, {"device_id": device_id, "file": sub,
                             "row_count": len(rows), "last_seq": _last_seq(rows),
                             "uploaded_at_utc": now_utc(), "program_version": VERSION})
        pushed.append(sub)
    Path(synced_dir).mkdir(parents=True, exist_ok=True)
    rejected = []
    for sub, pattern in pull_specs:
        d = sf / sub
        if not d.exists():
            continue
        for f in d.glob(pattern):
            if _names_device(f.name, device_id):
                continue  # never pull our own file back over ourselves
            if SANDBOX_PREFIX in f.name.upper() and not accept_sandbox:
                # A sandbox's file in a real sync folder: someone pointed a
                # sandbox at it. Demo rows must never enter the real ledger.
                print(f"  SYNC SKIPPED {f.name}: a sandbox's file", flush=True)
                continue
            local = Path(synced_dir) / f.name
            incoming, have = data_row_count(f), data_row_count(local)
            if local.exists() and incoming < have:
                # An append-only file cannot legitimately shrink. Someone
                # opened it in Excel and saved, a sync half-wrote it, or a
                # disk filled. Copying it would overwrite good rows with a
                # truncated copy and say nothing, so refuse and report.
                rejected.append({"file": f.name, "have": have,
                                 "incoming": incoming})
                continue
            _replace_atomically(f, local)
            pulled += 1
    out = {"ok": True, "pushed": pushed, "pulled": pulled, "at": now_utc()}
    if refused:
        out["push_refused"] = refused
        for r in refused:
            print(f"  PUSH REFUSED {r['file']}: {r['reason']}", flush=True)
    if rejected:
        out["rejected"] = rejected
        out["warning"] = (
            f"{len(rejected)} synced file(s) had FEWER rows than the copy already "
            f"held and were not pulled. An append-only ledger never shrinks - "
            f"check whether one was edited or truncated."
        )
        for r in rejected:
            print(f"  SYNC REFUSED {r['file']}: {r['incoming']} rows incoming "
                  f"vs {r['have']} already held", flush=True)
    return out


def data_row_count(path):
    """Rows excluding the header; 0 when the file is absent or unreadable."""
    p = Path(path)
    if not p.exists():
        return 0
    try:
        with open(p, newline="", encoding="utf-8") as f:
            return max(0, sum(1 for _ in f) - 1)
    except OSError:
        return 0


# A reconciled checkpoint (manual section 3 rule 3): what an admin publishes
# to reconciled/ and what a fresh or stale install starts from.
CHECKPOINT_NAMES = ("items_master", "event_log")


def checkpoint_files(local_dir, name):
    """The checkpoint files of one kind this install holds, oldest first."""
    d = Path(local_dir) / "reconciled"
    return sorted(d.glob(name + "_*.csv")) if d.is_dir() else []


def pull_checkpoint(sync_folder, local_dir):
    """Copy the newest reconciled checkpoint into local_dir/reconciled/.

    The program reads it as one more source in the union, after its own
    files and before the per-device copies, so a new install reaches the
    lab's status without every device's full history, and the per-device
    files newer than the checkpoint fill in the tail. Dedupe by event_id
    makes the overlap harmless.

    A checkpoint already held is dropped only when the newer one contains
    every one of its rows: two admins can publish from instances that had
    not yet seen each other, and the older one is then not a subset.
    Returns the names copied. An unreachable folder copies nothing.
    """
    src = Path(sync_folder) / "reconciled" if sync_folder else None
    copied = []
    try:
        if not src or not src.is_dir():
            return copied
        dest_dir = Path(local_dir) / "reconciled"
        for name in CHECKPOINT_NAMES:
            found = sorted(src.glob(name + "_*.csv"))
            if not found:
                continue
            dest = dest_dir / found[-1].name
            if not dest.exists():
                dest_dir.mkdir(parents=True, exist_ok=True)
                _replace_atomically(found[-1], dest)
                copied.append(dest.name)
            newest = {r.get("event_id") for r in read_csv_rows(dest)}
            for old in checkpoint_files(local_dir, name):
                if old != dest and {r.get("event_id") for r in read_csv_rows(old)} <= newest:
                    old.unlink()
    except OSError:
        pass        # the folder went away mid-copy; the next sync retries
    return copied


def write_snapshot(snapshot_dir, name, columns, rows):
    """Write a point-in-time snapshot under a timestamped name, never reused.

    Every other copy of the ledger is online and writable, so one bad script
    or one ransomware event reaches all of them at once. These files are the
    cheap part of the answer: dated, written once, never opened for append.
    Copy the folder somewhere the running system cannot reach and the rest of
    the answer is covered too.

    Returns the path written, or None if that exact name already exists - a
    snapshot is never overwritten, since overwriting is the failure it exists
    to survive.
    """
    d = Path(snapshot_dir)
    d.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H%M%SZ")
    out = d / f"{name}_{stamp}.csv"
    if out.exists():
        return None
    # Written under a temp name and renamed: a snapshot in a synced folder is
    # copied by other installs as soon as it appears, and one copied half
    # written would be held as complete, since a snapshot never changes.
    tmp = out.with_name(out.name + ".tmp")
    with open(tmp, "w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=columns)
        w.writeheader()
        for r in rows:
            w.writerow({c: r.get(c, "") for c in columns})
    if out.exists():
        tmp.unlink()
        return None
    os.replace(tmp, out)
    return out


# ── GS1 / identifier helpers (Companion Book §3.2) ──────────────────────────

def gtin_check_digit_ok(g14):
    s = sum(int(d) * (3 if i % 2 == 0 else 1) for i, d in enumerate(g14[:13]))
    return (10 - s % 10) % 10 == int(g14[13])


def normalize_gtin(code):
    """Accept GTIN-8/12/13/14, return zero-padded GTIN-14 or None."""
    if not code or not code.isdigit():
        return None
    if len(code) in (8, 12, 13, 14):
        g = code.zfill(14)
        if gtin_check_digit_ok(g):
            return g
    return None


GS = "\x1d"     # ASCII group separator: how a scanner transmits FNC1

# Element strings with a fixed length (GS1 General Specifications 3.2).
# Every other AI is variable-length and ends at GS or at the end of the
# scan. Only the fixed ones matter for splitting: an unbracketed string can
# only be cut where the length is known or a GS says so.
GS1_FIXED_LEN = {"00": 18, "01": 14, "02": 14, "11": 6, "12": 6, "13": 6,
                 "15": 6, "16": 6, "17": 6, "20": 2}
# Variable-length AIs this station reads (batch/lot, serial). Up to 20 chars.
GS1_VARIABLE = ("10", "21")
# AIM symbology identifiers a scanner may be set to prefix: ]C1 GS1-128,
# ]e0 GS1 DataBar, ]d2 GS1 DataMatrix, ]Q3 GS1 QR.
GS1_AIM_PREFIXES = ("]C1", "]e0", "]d2", "]Q3")


def _gs1_element_string(code):
    """Unbracketed element string: '01'+14 digits, '10'+lot, '21'+serial,
    variable fields ended by GS. Stops at an AI it cannot measure."""
    out, rest = {}, code.lstrip(GS)
    while rest:
        ai = rest[:2]
        if ai in GS1_FIXED_LEN:
            n = GS1_FIXED_LEN[ai]
            val, rest = rest[2:2 + n], rest[2 + n:]
            if len(val) != n:
                return out or None
        elif ai in GS1_VARIABLE:
            end = rest.find(GS, 2)
            val, rest = (rest[2:], "") if end == -1 else (rest[2:end], rest[end:])
        else:
            break
        out[ai] = val
        rest = rest.lstrip(GS)
    return out or None


def _gs1_digital_link(code):
    """GS1 Digital Link URI: https://<any domain>/01/<gtin>[/10/<lot>][/21/<serial>]
    [?<ai>=<value>...]. The domain is the brand's choice (id.gs1.org is only
    the default resolver), so it is not checked: the /01/ path is the key."""
    from urllib.parse import unquote, urlsplit, parse_qsl
    u = urlsplit(code)
    if u.scheme.lower() not in ("http", "https") or not u.netloc:
        return None
    segs = [unquote(s) for s in u.path.split("/") if s]
    aliases = {"gtin": "01", "lot": "10", "ser": "21"}  # DL 1.0 convenience names
    segs = [aliases.get(s.lower(), s) for s in segs]
    if "01" not in segs:
        return None
    i = segs.index("01")
    out = {}
    while i + 1 < len(segs):
        ai, val = segs[i], segs[i + 1]
        if not (ai.isdigit() and 2 <= len(ai) <= 4):
            break
        out[ai] = val
        i += 2
    for k, v in parse_qsl(u.query):
        if k.isdigit() and k not in out:
            out[k] = v
    return out if out.get("01") else None


def parse_gs1(code):
    """GS1 Application Identifier parse (Companion Book §3.2). Returns a dict
    of AI -> raw value, or None if the scan is not GS1.

    Accepts the three ways a GS1 code reaches a keyboard-wedge box:
      bracketed      (01)00012345678905(10)LOT7(21)SN123
      element string 0100012345678905 10LOT7 <GS> 21SN123  (FNC1 sent as GS,
                     optionally led by an AIM prefix such as ]C1)
      Digital Link   https://id.gs1.org/01/00012345678905/21/SN123
                     (any domain; QR codes on new packaging carry this)
    Values are returned raw. A GTIN is not validated here: gs1_gtin() does
    that, so a bad check digit is reported rather than silently dropped."""
    code = (code or "").strip()
    for p in GS1_AIM_PREFIXES:
        if code.startswith(p):
            code = code[len(p):]
            break
    if code.startswith("(") and ")" in code:
        out, rest = {}, code
        while rest.startswith("(") and ")" in rest:
            ai, rest = rest[1:].split(")", 1)
            nxt = rest.find("(")
            val = rest if nxt == -1 else rest[:nxt]
            rest = "" if nxt == -1 else rest[nxt:]
            out[ai] = val.strip(GS)
        return out or None
    if "://" in code:
        return _gs1_digital_link(code)
    if code.lstrip(GS)[:2] == "01" and code.lstrip(GS)[2:16].isdigit() \
            and len(code.lstrip(GS)) >= 16:
        return _gs1_element_string(code)
    return None


def gs1_gtin(parsed):
    """(gtin14, error) for a parse_gs1 result. A GTIN-8/12/13 inside a
    Digital Link is padded to 14; a bad check digit is an error, never a
    guess, because a wrong GTIN files the scan under some other product."""
    raw = (parsed or {}).get("01", "")
    if not raw.isdigit() or len(raw) not in (8, 12, 13, 14):
        return None, f"GS1 (01) must be 8, 12, 13 or 14 digits, got {raw!r}"
    g = normalize_gtin(raw)
    if not g:
        return None, f"GTIN {raw} has a bad check digit (expected {gtin_expected_check(raw)})"
    return g, ""


def gtin_expected_check(code):
    """The check digit this GTIN should end in. `code` is the whole GTIN,
    its (possibly wrong) last digit included."""
    g = code.zfill(14)
    s = sum(int(d) * (3 if i % 2 == 0 else 1) for i, d in enumerate(g[:13]))
    return str((10 - s % 10) % 10)


def normalize_tid(value):
    """A tag's factory chip ID (TID) as upper-case hex, or ValueError.

    Readers report it as hex. Real TIDs are 32 to 256 bits; anything outside
    that, or not whole bytes of hex, is refused rather than stored, because
    the verify screen compares it exactly.
    """
    t = str(value).strip().upper()
    if not (8 <= len(t) <= 64) or len(t) % 2 or any(ch not in "0123456789ABCDEF" for ch in t):
        raise ValueError("tid must be the chip's TID in hex: 8 to 64 hex digits, whole bytes")
    return t


def looks_like_epc(code):
    """SGTIN-96 style: 24 hex chars."""
    c = code.strip().upper()
    return len(c) == 24 and all(ch in "0123456789ABCDEF" for ch in c)


# SGTIN-96 (GS1 EPC Tag Data Standard; Companion Book Sec.3.3.1). 96 bits:
#   header 8 (0x30) | filter 3 | partition 3 | company prefix + item
#   reference 44, split by the partition | serial 38
# partition -> (company prefix bits, digits, item reference bits, digits).
# The item reference's first digit is the GTIN's indicator digit.
SGTIN96_HEADER = 0x30
SGTIN96_PARTITIONS = {0: (40, 12, 4, 1), 1: (37, 11, 7, 2), 2: (34, 10, 10, 3),
                      3: (30, 9, 14, 4), 4: (27, 8, 17, 5), 5: (24, 7, 20, 6),
                      6: (20, 6, 24, 7)}


def gtin_check_digit(g13):
    """The check digit that completes a 13-digit GTIN body to a GTIN-14."""
    s = sum(int(d) * (3 if i % 2 == 0 else 1) for i, d in enumerate(g13))
    return (10 - s % 10) % 10


def decode_sgtin96(epc):
    """An SGTIN-96 EPC -> {gtin (14 digits), serial, filter, partition,
    company_prefix, item_reference}, or None if it is not one.

    This is the join between the two halves of the twin: a reader reports
    the EPC, a barcode scanner reports the GTIN, and both must land on the
    same item. Anything that is not a well-formed SGTIN-96 - another header,
    partition 7, a field too large for its digit count - is None, never a
    guessed GTIN.
    """
    c = (epc or "").strip().upper()
    if not looks_like_epc(c):
        return None
    v = int(c, 16)
    if v >> 88 != SGTIN96_HEADER:
        return None
    partition = (v >> 82) & 0b111
    if partition not in SGTIN96_PARTITIONS:
        return None
    c_bits, c_digits, i_bits, i_digits = SGTIN96_PARTITIONS[partition]
    company = (v >> (82 - c_bits)) & ((1 << c_bits) - 1)
    item_ref = (v >> 38) & ((1 << i_bits) - 1)
    if company >= 10 ** c_digits or item_ref >= 10 ** i_digits:
        return None
    cp, ir = f"{company:0{c_digits}d}", f"{item_ref:0{i_digits}d}"
    body = ir[0] + cp + ir[1:]
    return {"gtin": body + str(gtin_check_digit(body)),
            "serial": str(v & ((1 << 38) - 1)),
            "filter": (v >> 85) & 0b111, "partition": partition,
            "company_prefix": cp, "item_reference": ir}


# ── Confidence score (Companion Book §8.2.3) ────────────────────────────────

def confidence_score(read_count, avg_rssi, w1=0.1, w2=1.5):
    """C = w1*RC + w2*(RSSI_avg + 90). Raw points; callers may normalize."""
    return w1 * float(read_count) + w2 * (float(avg_rssi) + 90.0)


# ── Tiny HTTP framework (stdlib http.server) ────────────────────────────────

def make_handler(routes, static_dir):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass  # keep the console quiet

        def _send(self, code, body, ctype="application/json"):
            data = body if isinstance(body, bytes) else json.dumps(body).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            # In pieces, never one large send(): on Windows a single big write
            # (a 278 KB bundle, a doorbell .wav) intermittently fails under
            # load with WSAENOBUFS, and the browser gets a truncated file.
            # Found by the inventory team's ledger work (2026-10-16).
            for i in range(0, len(data), SEND_CHUNK):
                self.wfile.write(data[i:i + SEND_CHUNK])

        def do_GET(self):
            self._route("GET")

        def do_POST(self):
            self._route("POST")

        def _route(self, method):
            u = urlparse(self.path)
            if method == "GET" and u.path in ("/", "/index.html"):
                fp = Path(static_dir) / "index.html"
                if fp.exists():
                    return self._send(200, fp.read_bytes(), "text/html; charset=utf-8")
            if method == "GET" and u.path == "/favicon.ico":
                # Browsers ask for it on every page load; a 404 put a red
                # error in the console of all three programs.
                return self._send(204, b"", "image/x-icon")
            fn = routes.get((method, u.path))
            if not fn:
                return self._send(404, {"error": "no route: " + u.path})
            body = {}
            if method == "POST":
                # Bounded: a missing, negative or huge Content-Length used to
                # be read as given - rfile.read(-1) waits for the client to
                # close, and a forged 2 GB length is a 2 GB allocation.
                try:
                    ln = int(self.headers.get("Content-Length") or 0)
                except ValueError:
                    ln = -1
                if ln < 0:
                    self.close_connection = True
                    return self._send(400, {"error": "bad Content-Length"})
                if ln > MAX_BODY_BYTES:
                    self.close_connection = True
                    return self._send(413, {"error": f"body over {MAX_BODY_BYTES} bytes"})
                raw = self.rfile.read(ln) if ln else b""
                if raw:
                    try:
                        body = json.loads(raw)
                    except Exception:
                        return self._send(400, {"error": "body must be JSON"})
            query = {k: v[0] for k, v in parse_qs(u.query).items()}
            try:
                # A route returns (code, json-able) - or (code, bytes, content
                # type) for a file, such as the station's action sounds.
                self._send(*fn(query, body, self.headers))
            except Exception as e:  # surface errors to the UI, don't crash
                self._send(500, {"error": f"{type(e).__name__}: {e}"})
    return Handler


SEND_CHUNK = 64 * 1024  # the standard library's own file-copy chunk
# Largest POST body any route accepts. A bulk catalog import is the biggest
# legitimate body, and a few thousand rows of CSV is well under 1 MB.
MAX_BODY_BYTES = 16 * 1024 * 1024


class LedgerHTTPServer(ThreadingHTTPServer):
    """A server that will not share its port.

    http.server turns SO_REUSEADDR on, and on Windows that lets a second
    process bind a port another is already listening on. A forgotten copy of
    a station and a new one then split the requests between two data folders,
    silently. Windows gets SO_EXCLUSIVEADDRUSE instead; elsewhere SO_REUSEADDR
    never allows two listeners, so it stays on (it only skips TIME_WAIT)."""

    allow_reuse_address = not hasattr(socket, "SO_EXCLUSIVEADDRUSE")

    def server_bind(self):
        if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()


def serve(port, routes, static_dir, bind="127.0.0.1", open_browser=True):
    try:
        srv = LedgerHTTPServer((bind, port), make_handler(routes, static_dir))
    except OSError as e:
        print(f"Port {port} is already in use ({e}). Is another copy of this "
              f"program still running? Close it, or set a different port in "
              f"config.ini.", file=sys.stderr, flush=True)
        raise SystemExit(1)
    url = f"http://localhost:{port}"
    if open_browser:
        threading.Timer(0.8, lambda: webbrowser.open(url)).start()
    print(f"RAID Lab ledger app serving at {url}   (Ctrl+C to stop)")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("bye")
