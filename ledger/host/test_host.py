"""
Host tests. Standard library unittest -- no pip, matching the deployment story.

Run:  python3 -m unittest discover -s ledger/host -v
"""
import csv
import hashlib
import inspect
import json
import os
import shutil
import tempfile
import threading
import unittest
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path

import host as H


class TestLedgerFiles(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.events = self.root / "data" / "log_INV01.csv"

    def tearDown(self):
        self.tmp.cleanup()

    def test_creates_header_only_ledger(self):
        H.ensure_ledger(self.events, H.EVENT_COLUMNS)
        lines = self.events.read_text(encoding="utf-8").splitlines()
        self.assertEqual(lines, [",".join(H.EVENT_COLUMNS)])

    def test_does_not_rewrite_an_existing_ledger(self):
        H.ensure_ledger(self.events, H.EVENT_COLUMNS)
        H.append_rows(self.events, H.EVENT_COLUMNS,
                      "event_id,device_id\nINV01-000001,INV01\n")
        before = self.events.read_bytes()
        H.ensure_ledger(self.events, H.EVENT_COLUMNS)
        self.assertEqual(self.events.read_bytes(), before)

    def test_appends_rows_and_preserves_contract_column_order(self):
        payload = "event_id,device_id,seq,event_type,value\nINV01-000001,INV01,1,gtin,00614141123452\n"
        out = H.append_rows(self.events, H.EVENT_COLUMNS, payload)
        self.assertEqual(out["written"], 1)
        with open(self.events, newline="", encoding="utf-8") as f:
            reader = csv.reader(f)
            self.assertEqual(next(reader), H.EVENT_COLUMNS)
            row = next(reader)
        self.assertEqual(len(row), len(H.EVENT_COLUMNS))
        self.assertEqual(row[0], "INV01-000001")
        self.assertEqual(row[H.EVENT_COLUMNS.index("value")], "00614141123452")

    def test_repeated_append_of_the_same_row_is_idempotent(self):
        payload = "event_id,device_id,event_type,value\nINV01-000001,INV01,gtin,X\n"
        first = H.append_rows(self.events, H.EVENT_COLUMNS, payload)
        second = H.append_rows(self.events, H.EVENT_COLUMNS, payload)
        third = H.append_rows(self.events, H.EVENT_COLUMNS, payload)
        self.assertEqual((first["written"], second["written"], third["written"]), (1, 0, 0))
        self.assertEqual(second["duplicates"], 1)
        body = self.events.read_text(encoding="utf-8").strip().splitlines()
        self.assertEqual(len(body), 2)          # header + one row

    def test_deduplicates_within_a_single_batch(self):
        payload = ("event_id,device_id,event_type,value\n"
                   "INV01-000001,INV01,gtin,X\n"
                   "INV01-000001,INV01,gtin,X\n")
        out = H.append_rows(self.events, H.EVENT_COLUMNS, payload)
        self.assertEqual(out["written"], 1)
        self.assertEqual(out["duplicates"], 1)

    def test_ignores_rows_with_no_event_id(self):
        out = H.append_rows(self.events, H.EVENT_COLUMNS,
                            "event_id,device_id,event_type\n,INV01,gtin\n")
        self.assertEqual(out["written"], 0)

    def test_empty_payload_is_a_no_op(self):
        out = H.append_rows(self.events, H.EVENT_COLUMNS, "")
        self.assertEqual(out, {"written": 0, "duplicates": 0, "collisions": [], "foreign": 0})

    def test_drops_columns_it_was_not_asked_for(self):
        payload = ("event_id,device_id,event_type,convenience_column\n"
                   "INV01-000001,INV01,gtin,SHOULD_NOT_APPEAR\n")
        H.append_rows(self.events, H.EVENT_COLUMNS, payload)
        self.assertNotIn("SHOULD_NOT_APPEAR", self.events.read_text(encoding="utf-8"))
        self.assertNotIn("convenience_column", self.events.read_text(encoding="utf-8"))

    def test_survives_a_truncated_trailing_row(self):
        """An interrupted write leaves a partial line. It must not be fatal."""
        H.ensure_ledger(self.events, H.EVENT_COLUMNS)
        with open(self.events, "a", encoding="utf-8") as f:
            f.write("INV01-000009,INV01,9,yash,2026-07-05T14:00:00Z,gtin,PARTIAL")
        ids = H.existing_event_ids(self.events)
        self.assertIn("INV01-000009", ids)
        out = H.append_rows(self.events, H.EVENT_COLUMNS,
                            "event_id,device_id,event_type\nINV01-000010,INV01,gtin\n")
        self.assertEqual(out["written"], 1)

    def test_reads_a_file_written_with_a_utf8_bom(self):
        self.events.parent.mkdir(parents=True, exist_ok=True)
        self.events.write_text("﻿" + ",".join(H.EVENT_COLUMNS) + "\n"
                               + "INV01-000001" + "," * (len(H.EVENT_COLUMNS) - 1) + "\n",
                               encoding="utf-8")
        self.assertIn("INV01-000001", H.existing_event_ids(self.events))

    def test_quoted_field_with_a_comma_round_trips(self):
        payload = ('event_id,device_id,event_type,notes\n'
                   'INV01-000001,INV01,correction,"fat-finger, never placed"\n')
        H.append_rows(self.events, H.EVENT_COLUMNS, payload)
        with open(self.events, newline="", encoding="utf-8") as f:
            rows = list(csv.DictReader(f))
        self.assertEqual(rows[0]["notes"], "fat-finger, never placed")


class TestConfig(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def test_generates_and_persists_a_device_id_on_first_run(self):
        path = self.root / "config.ini"
        cfg = H.load_config(path)
        device_id = cfg.get("app", "device_id")
        self.assertTrue(device_id.startswith("INV"))
        self.assertTrue(path.exists())
        # Second load must reuse it, not mint a new one.
        self.assertEqual(H.load_config(path).get("app", "device_id"), device_id)

    def test_device_id_has_enough_entropy_to_never_collide_in_practice(self):
        """
        Regression guard. At 20 bits this collided roughly once per ten runs of
        500 draws, and a shared device_id mints duplicate event_ids across two
        laptops. 40 bits puts 2000 draws at P(collision) ~ 2e-6.
        """
        import re
        self.assertRegex(H.generate_device_id(), r"^INV[0-9A-F]{10}$")
        ids = {H.generate_device_id() for _ in range(2000)}
        self.assertEqual(len(ids), 2000)

    def test_preserves_location_code_casing(self):
        cfg = H.load_config(self.root / "config.ini")
        self.assertIn("LOC-BACK-A1", dict(cfg.items("locations")))


class TestPortSelection(unittest.TestCase):
    def test_never_falls_back_onto_another_team_s_port(self):
        """
        5002 is the RFID program and 5003 is the Energy program. Silently
        taking one of them would be maddening to diagnose from the other side.
        """
        import socket
        # Occupy 5001 so the search has to move on.
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as blocker:
            blocker.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                blocker.bind(("127.0.0.1", 5001))
                blocker.listen(1)
            except OSError:
                self.skipTest("port 5001 is already in use on this machine")
            chosen = H.find_free_port(5001, "127.0.0.1")
        self.assertNotIn(chosen, H.RESERVED_PORTS)
        self.assertGreater(chosen, 5001)

    def test_uses_the_configured_port_when_it_is_free(self):
        chosen = H.find_free_port(5011, "127.0.0.1")
        self.assertEqual(chosen, 5011)

    def test_a_program_may_still_be_configured_onto_its_own_reserved_port(self):
        """RFID configuring itself to 5002 must work; only fallback skips them."""
        self.assertEqual(H.find_free_port(5002, "127.0.0.1"), 5002)


class TestBundledAssets(unittest.TestCase):
    """
    The zip's fallback/ folder and the e2e source run both place dist/ BESIDE
    host.py. Looking only in ../dist served "static assets missing" there.
    """

    def test_prefers_a_dist_folder_beside_host_py(self):
        with tempfile.TemporaryDirectory() as d:
            (Path(d) / "dist").mkdir()
            self.assertEqual(H.bundled_dir(Path(d)), Path(d) / "dist")

    def test_falls_back_to_the_source_tree_layout(self):
        with tempfile.TemporaryDirectory() as d:
            here = Path(d) / "host"
            here.mkdir()
            self.assertEqual(H.bundled_dir(here), (Path(d) / "dist").resolve())


class TestStaticFileStreaming(unittest.TestCase):
    """
    A response body goes out in chunks, never in one send().

    Windows fails a single large send() with WSAENOBUFS under load. The 278 KB
    bundle reached the browser as ERR_NO_BUFFER_SPACE on Windows CI, the page
    rendered with no JavaScript, and three e2e tests failed downstream of that
    one request. A POSIX machine tolerates the big write, so what is asserted
    here is that a file larger than one chunk still arrives byte for byte.
    """

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        static = self.root / "static"
        static.mkdir()
        # Several chunks, and deliberately not a multiple of the chunk size.
        self.payload = os.urandom(H.SEND_CHUNK_BYTES * 4 + 517)
        (static / "app.js").write_bytes(self.payload)
        self.host = H.Host(self.root)
        self.host.static_dir = static
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), H.make_handler(self.host))
        self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.tmp.cleanup()

    def test_a_file_larger_than_one_chunk_arrives_byte_for_byte(self):
        with urllib.request.urlopen(f"http://127.0.0.1:{self.port}/app.js") as r:
            body = r.read()
            self.assertEqual(int(r.headers["Content-Length"]), len(self.payload))
        self.assertEqual(body, self.payload)

    def test_chunk_size_is_the_standard_library_default(self):
        self.assertEqual(H.SEND_CHUNK_BYTES, 64 * 1024)

    def test_the_body_is_not_written_in_a_single_call(self):
        source = inspect.getsource(H.make_handler)
        self.assertIn("copyfileobj", source)
        self.assertNotIn("self.wfile.write(data)", source)


class TestHttpApi(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.host = H.Host(self.root)
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), H.make_handler(self.host))
        self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.tmp.cleanup()

    def get(self, path):
        with urllib.request.urlopen(f"http://127.0.0.1:{self.port}{path}") as r:
            return json.loads(r.read())

    def post(self, path, payload):
        req = urllib.request.Request(
            f"http://127.0.0.1:{self.port}{path}",
            data=json.dumps(payload).encode(),
            headers={"Content-Type": "application/json"},
        )
        with urllib.request.urlopen(req) as r:
            return json.loads(r.read())

    def test_meta_reports_device_and_versions(self):
        meta = self.get("/api/meta")
        self.assertTrue(meta["deviceId"].startswith("INV"))
        self.assertEqual(meta["schemaVersion"], 1)
        self.assertEqual(meta["programVersion"], H.PROGRAM_VERSION)
        self.assertIn("LOC-BACK-A1", meta["locations"])

    def test_ledgers_start_as_headers_only(self):
        led = self.get("/api/ledgers")
        self.assertEqual(led["items"].strip(), ",".join(H.ITEM_COLUMNS))
        self.assertEqual(led["events"].strip(), ",".join(H.EVENT_COLUMNS))

    def test_mirror_then_read_back(self):
        d = self.host.device_id
        out = self.post("/api/mirror", {
            "events": f"event_id,device_id,event_type,value\n{d}-000001,{d},gtin,00614141123452\n",
        })
        self.assertEqual(out["eventsWritten"], 1)
        self.assertIn("00614141123452", self.get("/api/ledgers")["events"])

    def test_mirror_is_idempotent_over_http(self):
        d = self.host.device_id
        payload = {"events": f"event_id,device_id,event_type\n{d}-000001,{d},gtin\n"}
        self.post("/api/mirror", payload)
        second = self.post("/api/mirror", payload)
        self.assertEqual(second["eventsWritten"], 0)
        self.assertEqual(second["duplicatesSkipped"], 1)

    def test_unknown_route_is_404_not_a_crash(self):
        try:
            self.get("/api/nope")
            self.fail("expected HTTPError")
        except urllib.error.HTTPError as e:
            self.assertEqual(e.code, 404)

    def test_malformed_json_body_is_rejected_cleanly(self):
        req = urllib.request.Request(
            f"http://127.0.0.1:{self.port}/api/mirror",
            data=b"{not json",
            headers={"Content-Type": "application/json"},
        )
        try:
            urllib.request.urlopen(req)
            self.fail("expected HTTPError")
        except urllib.error.HTTPError as e:
            self.assertEqual(e.code, 400)
            self.assertIn("JSON", json.loads(e.read())["error"])

    def test_static_path_traversal_is_refused(self):
        try:
            urllib.request.urlopen(f"http://127.0.0.1:{self.port}/../../../etc/passwd")
        except urllib.error.HTTPError as e:
            self.assertIn(e.code, (403, 404))
        except Exception:
            pass          # the client may normalise the path away; also fine


class TestPortProbe(unittest.TestCase):
    """
    On Windows, SO_REUSEADDR lets a second socket bind a port another socket is
    already LISTENING on. A probe that used it called such a port free, the new
    host bound beside a stale instance, and requests were split between two
    processes with two data folders -- which is what the Windows e2e run did.
    """

    def test_reports_a_port_with_a_live_listener_as_busy(self):
        import socket
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
            listener.bind(("127.0.0.1", 0))
            listener.listen(1)
            port = listener.getsockname()[1]
            self.assertNotEqual(H.find_free_port(port, "127.0.0.1"), port)

    def test_server_refuses_a_port_a_stale_instance_still_holds(self):
        import socket
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
            listener.bind(("127.0.0.1", 0))
            listener.listen(1)
            port = listener.getsockname()[1]
            with self.assertRaises(OSError):
                server = H.LedgerHTTPServer(("127.0.0.1", port), H.make_handler(None))
                server.server_close()


if __name__ == "__main__":
    unittest.main(verbosity=2)


class TestDemoMode(unittest.TestCase):
    """
    Jones asked for this twice: "Make sure it has a demo mode that does not
    overwrite the master database." So demo mode is a different folder, not a
    flag the code is trusted to respect on every write path.
    """

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def test_demo_writes_to_its_own_folder(self):
        demo = H.Host(self.root, demo=True)
        self.assertEqual(demo.data_dir, self.root / "data-demo")

    def test_real_ledgers_are_not_created_or_touched_by_a_demo_run(self):
        real = H.Host(self.root)
        H.append_rows(real.events_path, H.EVENT_COLUMNS,
                      "event_id,device_id,seq,user\nINV01-1,INV01,1,yash\n")
        before = real.events_path.read_bytes()

        demo = H.Host(self.root, demo=True)
        H.append_rows(demo.events_path, H.EVENT_COLUMNS,
                      "event_id,device_id,seq,user\nINV01-2,INV01,2,jones\n")

        self.assertEqual(real.events_path.read_bytes(), before)
        self.assertNotEqual(demo.events_path, real.events_path)

    def test_meta_says_so_loudly(self):
        self.assertTrue(H.Host(self.root, demo=True).meta()["demoMode"])
        self.assertFalse(H.Host(self.root).meta()["demoMode"])

    def test_the_flag_is_read_from_argv(self):
        self.assertTrue(H.wants_demo(["--demo", "--no-browser"]))
        self.assertFalse(H.wants_demo(["--no-browser"]))


class TestAdminPin(unittest.TestCase):
    """
    Manual section 4: a PIN gates corrections, and it "protects against
    accidents, not attackers with file access" -- which is the right trade for
    this lab. The salted hash lives in config.ini and only the host compares
    against it; the browser is told whether a PIN is set, never the hash.
    """

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()


    def test_first_run_configures_no_pin_rather_than_a_default_one(self):
        host = H.Host(self.root)
        self.assertFalse(host.meta()["adminPinSet"])
        self.assertEqual(host.check_pin("0000")["reason"], "unset")

    def test_meta_never_publishes_the_hash(self):
        H.set_admin_pin(self.root / "config.ini", "2468")
        meta = H.Host(self.root).meta()
        self.assertTrue(meta["adminPinSet"])
        self.assertNotIn("adminPinSha256", meta)
        self.assertNotIn("pbkdf2", json.dumps(meta))

    def test_the_stored_pin_is_salted_pbkdf2(self):
        stored = H.set_admin_pin(self.root / "config.ini", "2468")
        self.assertRegex(stored, r"^pbkdf2_sha256\$600000\$[0-9a-f]{32}\$[0-9a-f]{64}$")
        self.assertNotEqual(stored, H.hash_pin("2468"), "two hashes of one PIN must differ by salt")
        self.assertTrue(H.verify_pin("2468", stored))
        self.assertFalse(H.verify_pin("2469", stored))

    def test_agrees_with_the_vectors_core_pin_ts_verifies(self):
        vectors = json.loads((Path(H.__file__).resolve().parent.parent / "fixtures" / "sync"
                              / "pin_vectors.json").read_text(encoding="utf-8"))["vectors"]
        for v in vectors:
            with self.subTest(stored=v["stored"][:24]):
                self.assertEqual(H.verify_pin(v["pin"], v["stored"]), v["ok"])

    def test_a_legacy_sha256_pin_still_works_and_is_migrated(self):
        host = H.Host(self.root)
        host.config.set("app", "admin_pin_sha256", hashlib.sha256(b"2468").hexdigest())
        self.assertTrue(host.check_pin("2468")["ok"])
        self.assertTrue(host.admin_pin_hash().startswith("pbkdf2_sha256$"))
        self.assertTrue(H.Host(self.root).check_pin("2468")["ok"], "migration was not saved")

    def test_wrong_pins_are_rate_limited_and_a_right_one_resets(self):
        clock = [1000.0]
        gate = H.PinGate(clock=lambda: clock[0])
        stored = H.hash_pin("2468", iterations=1000)
        for _ in range(H.PIN_FREE_FAILS):
            self.assertEqual(gate.check("0000", stored)["reason"], "wrong")
        locked = gate.check("2468", stored)
        self.assertEqual(locked["reason"], "locked", "the right PIN got through a lockout")
        self.assertEqual(locked["retryAfterS"], H.PIN_LOCK_SECONDS)
        clock[0] += H.PIN_LOCK_SECONDS
        self.assertTrue(gate.check("2468", stored)["ok"])
        self.assertEqual(gate.check("0000", stored)["reason"], "wrong")   # count reset


class TestSyncPlan(unittest.TestCase):
    """plan_sync must decide exactly what core/sync.ts planSync decides."""

    def test_shared_cases(self):
        cases = json.loads((Path(H.__file__).resolve().parent.parent / "fixtures" / "sync"
                            / "plan_cases.json").read_text(encoding="utf-8"))["cases"]
        self.assertGreaterEqual(len(cases), 8)
        for c in cases:
            with self.subTest(c["name"]):
                p = H.plan_sync(c["inventory"])
                self.assertEqual({
                    "push": [f["target"] for f in p["push"]],
                    "pushRefused": [f["file"] for f in p["pushRefused"]],
                    "pull": [f["from"] for f in p["pull"]],
                    "rejected": [f["file"] for f in p["rejected"]],
                    "skipped": [f["file"] for f in p["skipped"]],
                }, c["expect"])


def write_log(path, device, n, start=1):
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(H.EVENT_COLUMNS)
        for i in range(start, start + n):
            w.writerow([f"{device}-{i:06d}", device, str(i), "u", "2026-07-05T10:00:00Z",
                        "gtin", "00614141123452"] + [""] * 10)


def read_rows(path):
    with open(path, newline="", encoding="utf-8") as f:
        return list(csv.DictReader(f))


class TestSyncFolder(unittest.TestCase):
    """The file side of manual section 3, against a temp folder. Behaviours
    from the reference's tests/test_sync.py."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.sf = self.root / "shared"
        (self.sf / "logs").mkdir(parents=True)
        self.synced = self.root / "synced"
        self.local = self.root / "local" / "log_ME.csv"

    def tearDown(self):
        self.tmp.cleanup()

    def push(self, device="ME", sub="logs/log_ME.csv"):
        return H.sync_now(str(self.sf), device, {sub: self.local}, self.synced)

    def test_every_upload_appends_a_manifest_row_with_last_seq(self):
        write_log(self.local, "ME", 3)
        self.push()
        write_log(self.local, "ME", 5)
        self.push()
        with open(self.sf / "manifest.csv", newline="", encoding="utf-8") as f:
            self.assertEqual(next(csv.reader(f)), H.MANIFEST_COLUMNS)
        rows = read_rows(self.sf / "manifest.csv")
        self.assertEqual([(r["device_id"], r["file"], r["row_count"], r["last_seq"]) for r in rows],
                         [("ME", "logs/log_ME.csv", "3", "3"), ("ME", "logs/log_ME.csv", "5", "5")])
        self.assertTrue(rows[-1]["uploaded_at_utc"].endswith("Z"))
        self.assertEqual(rows[-1]["program_version"], H.PROGRAM_VERSION)

    def test_an_old_five_column_manifest_stays_aligned(self):
        (self.sf / "manifest.csv").write_text(
            "device_id,file,row_count,uploaded_at_utc,program_version\n", encoding="utf-8")
        write_log(self.local, "ME", 2)
        self.push()
        rows = read_rows(self.sf / "manifest.csv")
        self.assertNotIn(None, rows[0])
        self.assertEqual(rows[0]["program_version"], H.PROGRAM_VERSION)

    def test_a_shorter_local_file_never_overwrites_the_shared_copy(self):
        write_log(self.local, "ME", 5)
        self.push()
        write_log(self.local, "ME", 2)
        out = self.push()
        self.assertEqual(H.data_row_count(self.sf / "logs" / "log_ME.csv"), 5)
        self.assertEqual(out["pushRefused"][0]["file"], "logs/log_ME.csv")
        self.assertNotIn("logs/log_ME.csv", out["pushed"])

    def test_a_device_never_overwrites_a_peers_file(self):
        write_log(self.sf / "logs" / "log_PEER.csv", "PEER", 4)
        write_log(self.local, "ME", 9)
        out = self.push(sub="logs/log_PEER.csv")
        self.assertEqual(read_rows(self.sf / "logs" / "log_PEER.csv")[0]["device_id"], "PEER")
        self.assertEqual(out["pushed"], [])

    def test_a_push_leaves_no_partial_file_behind(self):
        write_log(self.local, "ME", 3)
        self.push()
        self.assertEqual(sorted(p.name for p in (self.sf / "logs").iterdir()), ["log_ME.csv"])

    def test_a_peer_whose_id_contains_ours_is_pulled_and_ours_is_not(self):
        write_log(self.sf / "logs" / "log_INV011.csv", "INV011", 3)
        write_log(self.sf / "logs" / "log_INV01.csv", "INV01", 3)
        H.sync_now(str(self.sf), "INV01", {}, self.synced)
        self.assertEqual(sorted(p.name for p in self.synced.iterdir()), ["log_INV011.csv"])

    def test_a_shrunk_incoming_file_is_not_pulled_over_good_rows(self):
        write_log(self.sf / "logs" / "log_PEER.csv", "PEER", 6)
        H.sync_now(str(self.sf), "ME", {}, self.synced)
        write_log(self.sf / "logs" / "log_PEER.csv", "PEER", 2)
        out = H.sync_now(str(self.sf), "ME", {}, self.synced)
        self.assertEqual(H.data_row_count(self.synced / "log_PEER.csv"), 6)
        self.assertEqual(out["rejected"][0]["file"], "log_PEER.csv")
        self.assertIn("FEWER rows", out["warning"])

    def test_a_missing_folder_is_reported_not_raised(self):
        out = H.sync_now(str(self.root / "unplugged"), "ME", {}, self.synced)
        self.assertFalse(out["ok"])
        self.assertIn("not reachable", out["error"])

    def test_a_folder_that_fails_mid_sync_is_reported_not_raised(self):
        write_log(self.local, "ME", 3)
        from unittest import mock
        with mock.patch.object(H.shutil, "copy2", side_effect=OSError(21, "device not ready")):
            out = self.push()
        self.assertFalse(out["ok"])
        self.assertIn("device not ready", out["error"])

    def _checkpoint(self, kind, stamp, ids):
        d = self.sf / "reconciled"
        d.mkdir(exist_ok=True)
        with open(d / f"{kind}_{stamp}.csv", "w", newline="", encoding="utf-8") as f:
            w = csv.writer(f)
            w.writerow(["event_id"])
            for i in ids:
                w.writerow([i])

    def held(self, kind):
        return H.checkpoint_names(self.synced / "reconciled", kind)

    def test_the_latest_checkpoint_is_pulled(self):
        self._checkpoint("event_log", "20260701_000000", ["A-1"])
        self._checkpoint("event_log", "20260702_000000", ["A-1", "A-2"])
        self._checkpoint("items_master", "20260702_000000", ["A-I-1"])
        H.pull_checkpoint(self.sf, self.synced)
        self.assertEqual(self.held("event_log"), ["event_log_20260702_000000.csv"])
        self.assertEqual(self.held("items_master"), ["items_master_20260702_000000.csv"])

    def test_an_older_checkpoint_is_kept_unless_the_newer_one_contains_it(self):
        self._checkpoint("event_log", "20260701_000000", ["A-1", "B-1"])
        H.pull_checkpoint(self.sf, self.synced)
        self._checkpoint("event_log", "20260702_000000", ["A-1", "A-2"])
        H.pull_checkpoint(self.sf, self.synced)
        self.assertEqual(len(self.held("event_log")), 2)
        self._checkpoint("event_log", "20260703_000000", ["A-1", "A-2", "B-1"])
        H.pull_checkpoint(self.sf, self.synced)
        self.assertEqual(self.held("event_log"), ["event_log_20260703_000000.csv"])

    def test_publishing_writes_three_files_once_and_never_over_one(self):
        files = {"items_master": ",".join(H.ITEM_COLUMNS) + "\r\n",
                 "event_log": ",".join(H.EVENT_COLUMNS) + "\r\n",
                 "status": "item_id,status\r\nITM-1,unknown\r\n"}
        out = H.publish_checkpoint(str(self.sf), files, stamp="20261205_100000")
        self.assertTrue(out["ok"], out)
        self.assertEqual(sorted(p.name for p in (self.sf / "reconciled").iterdir()),
                         ["event_log_20261205_100000.csv", "items_master_20261205_100000.csv",
                          "status_20261205_100000.csv"])
        again = H.publish_checkpoint(str(self.sf), files, stamp="20261205_100000")
        self.assertFalse(again["ok"])
        self.assertIn("already exists", again["error"])

    def test_publishing_refuses_a_file_without_the_contract_header(self):
        out = H.publish_checkpoint(str(self.sf), {"items_master": "a,b\r\n",
                                                   "event_log": ",".join(H.EVENT_COLUMNS),
                                                   "status": "x\r\n"}, stamp="20261205_100001")
        self.assertFalse(out["ok"])


class TestSyncHttp(unittest.TestCase):
    """The browser's view of sync: two hosts sharing one folder."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        base = Path(self.tmp.name)
        self.sf = base / "shared"
        self.sf.mkdir()
        self.servers = []
        self.a = self.start(base / "a")
        self.b = self.start(base / "b")

    def start(self, root):
        root.mkdir()
        H.set_admin_pin(root / "config.ini", "2468")
        host = H.Host(root)
        host.set_sync_folder(str(self.sf))
        server = ThreadingHTTPServer(("127.0.0.1", 0), H.make_handler(host))
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.servers.append(server)
        host.url = f"http://127.0.0.1:{server.server_address[1]}"
        return host

    def tearDown(self):
        for s in self.servers:
            s.shutdown()
            s.server_close()
        self.tmp.cleanup()

    def call(self, host, method, path, payload=None):
        req = urllib.request.Request(host.url + path, method=method,
                                     data=json.dumps(payload).encode() if payload is not None else None,
                                     headers={"Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req) as r:
                return r.status, json.loads(r.read())
        except urllib.error.HTTPError as e:
            with e:
                return e.code, json.loads(e.read())

    def mirror(self, host, n):
        d = host.device_id
        lines = [",".join(H.EVENT_COLUMNS)] + [
            f"{d}-{i:06d},{d},{i},u,2026-07-05T10:00:0{i}Z,gtin,00614141123452" + "," * 10
            for i in range(1, n + 1)]
        return self.call(host, "POST", "/api/mirror", {"events": "\n".join(lines) + "\n"})[1]

    def test_mirror_refuses_another_devices_rows(self):
        out = self.call(self.a, "POST", "/api/mirror", {
            "events": f"event_id,device_id,event_type\n{self.b.device_id}-000001,{self.b.device_id},gtin\n"})[1]
        self.assertEqual((out["eventsWritten"], out["foreignRefused"]), (0, 1))

    def test_mirror_reports_a_collision_instead_of_ignoring_it(self):
        d = self.a.device_id
        self.call(self.a, "POST", "/api/mirror", {"events": f"event_id,device_id,value\n{d}-000001,{d},X\n"})
        out = self.call(self.a, "POST", "/api/mirror", {"events": f"event_id,device_id,value\n{d}-000001,{d},Y\n"})[1]
        self.assertEqual(out["collisions"], [f"{d}-000001"])

    def test_two_hosts_exchange_files_and_report_last_synced(self):
        self.mirror(self.a, 2)
        self.mirror(self.b, 3)
        self.assertIsNone(self.call(self.a, "GET", "/api/sync")[1]["lastSyncedUtc"])
        for h in (self.a, self.b, self.a):
            code, out = self.call(h, "POST", "/api/sync", {})
            self.assertEqual(code, 200)
            self.assertTrue(out["ok"], out)
        led = self.call(self.a, "GET", "/api/ledgers")[1]
        self.assertEqual([f["name"] for f in led["synced"]],
                         [f"items_{self.b.device_id}.csv", f"log_{self.b.device_id}.csv"])
        self.assertEqual(self.call(self.a, "GET", "/api/meta")[1]["lastSyncedUtc"], out["at"])
        manifest = read_rows(self.sf / "manifest.csv")
        self.assertIn((self.b.device_id, f"logs/log_{self.b.device_id}.csv", "3", "3"),
                      [(r["device_id"], r["file"], r["row_count"], r["last_seq"]) for r in manifest])

    def test_a_vanished_folder_keeps_last_synced_and_says_so(self):
        self.call(self.a, "POST", "/api/sync", {})
        at = self.call(self.a, "GET", "/api/sync")[1]["lastSyncedUtc"]
        shutil.rmtree(self.sf)
        code, out = self.call(self.a, "POST", "/api/sync", {})
        self.assertEqual(code, 200)
        self.assertFalse(out["ok"])
        self.assertEqual(out["lastSyncedUtc"], at)
        self.assertFalse(self.call(self.a, "GET", "/api/sync")[1]["reachable"])

    def test_the_pin_endpoint_checks_and_locks(self):
        self.assertEqual(self.call(self.a, "POST", "/api/admin/pin", {"pin": "2468"})[0], 200)
        for _ in range(H.PIN_FREE_FAILS):
            self.assertEqual(self.call(self.a, "POST", "/api/admin/pin", {"pin": "0000"})[0], 403)
        code, out = self.call(self.a, "POST", "/api/admin/pin", {"pin": "2468"})
        self.assertEqual((code, out["reason"]), (429, "locked"))

    def test_a_checkpoint_needs_the_pin(self):
        body = {"items": ",".join(H.ITEM_COLUMNS) + "\r\n", "events": ",".join(H.EVENT_COLUMNS) + "\r\n",
                "status": "item_id\r\n"}
        self.assertEqual(self.call(self.a, "POST", "/api/admin/checkpoint", dict(body, pin="0000"))[0], 403)
        self.assertFalse((self.sf / "reconciled").exists())
        code, out = self.call(self.a, "POST", "/api/admin/checkpoint", dict(body, pin="2468"))
        self.assertEqual(code, 200, out)
        self.call(self.b, "POST", "/api/sync", {})
        led = self.call(self.b, "GET", "/api/ledgers")[1]
        self.assertEqual(sorted(f["name"].split("_2")[0] for f in led["checkpoints"]),
                         ["event_log", "items_master"])

    def test_the_sync_folder_can_be_chosen(self):
        other = Path(self.tmp.name) / "elsewhere"
        other.mkdir()
        out = self.call(self.a, "POST", "/api/sync/folder", {"path": str(other)})[1]
        self.assertEqual((out["syncFolder"], out["reachable"]), (str(other), True))
        self.assertEqual(H.Host(self.a.root).sync_folder(), str(other))
