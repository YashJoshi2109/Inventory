# Inventory Ledger, desktop program

The offline ledger as a desktop program for Windows and macOS: the same screens as the
browser ledger (`ledger/app`), the same engine (`ledger/core`), the same CSV files. No
Python, no browser, no admin rights, and no network unless cloud sync is turned on (it is
off by default; see [Cloud sync](#cloud-sync)). Phase 3 of
[`docs/PLAN_UNIFIED_APP_2026-12.md`](../docs/PLAN_UNIFIED_APP_2026-12.md).

What a lab technician reads is [`dist-assets/README.txt`](dist-assets/README.txt), shipped in
the Windows zip.

## Process model

```
main process (Node, desktop/src/main.ts)              renderer (Chromium, sandboxed)
  config.ini            ConfigFile                      ledger/dist, unchanged
  data/*.csv, synced/   FolderInstall (ledger/node)       boot.ts finds window.ledgerDesktop
  sync folder           core/sync.ts planners             bridge/desktop.ts: DesktopMirror,
  admin PIN             AdminPin (core/pin.ts)              DesktopPinVerifier, DesktopSync
  app://ledger/*        protocol handler (files only)     LedgerService, React: no fork
        ^                                                        |
        +------- ipcMain.handle  <-- preload.ts (contextBridge) <-+
```

- The main process does `host.py`'s job. It serves the built UI from disk over a private
  `app://` scheme, so **no port is opened**. It owns `config.ini` and the two ledgers, and it
  runs `ledger/node/folderSync.ts` for the sync folder, which is built from the same
  `core/sync.ts` planners `host.py` mirrors. It also checks the admin PIN.
- The renderer is `ledger/dist`, byte for byte the bundle `host.py` serves. `app/boot.ts`
  checks for `window.ledgerDesktop`. When it is there, the service gets the desktop
  transport (`ledger/bridge/desktop.ts`) in place of the HTTP one. Nothing else in the
  ledger knows which program it is running in.
- The preload exposes exactly `DesktopApi` (15 members, one `ipcRenderer.invoke` each; the four `cloud*` ones carry a password once and bring back status only). The
  type lives in `ledger/bridge/desktop.ts`, so the main process, the preload and the
  ledger cannot drift apart without failing a typecheck.

## Security settings

| Setting | Value |
|---|---|
| `contextIsolation` / `sandbox` / `nodeIntegration` | on / on / off, in every window |
| `webSecurity`, `webviewTag`, `spellcheck`, `navigateOnDragDrop` | on, off, off, off |
| Content-Security-Policy (response header on every `app://` file) | `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; ...; form-action 'none'; frame-ancestors 'none'; object-src 'none'` |
| Network, the window | `session.webRequest` cancels every request that is not `app://`, `data:` or `blob:`, whether cloud sync is on or off. The page's CSP (`connect-src 'self'`) refuses it first. The refused requests are recorded, and the e2e suite asserts that list stays empty. Chromium background networking, component updates and the spell-check download are switched off |
| Network, the main process | Cloud sync off (the default): no request at all. Cloud sync on: Node's `fetch`, wrapped by `src/cloud.ts`, sends only to the one origin in `config.ini` `[cloud] base_url` (https only; plain http only to `127.0.0.1`/`localhost`), never follows a redirect, and times out after 20 s. Any other request is refused and recorded with the window's refusals. These requests never pass through `webRequest` (Node's fetch is not Chromium's), so `cloud.ts` enforces the rule itself. Update check off (the default): no request. On: one GET of the configured `latest.json`, enforced by `src/updates.ts` the same way (see [Updates](#updates)) |
| Navigation / popups | `will-navigate` limited to `app://ledger` and `app://desktop`; `window.open` denied; `<webview>` refused |
| Permissions | every permission request and check is denied (no camera, mic, location, notifications) |
| IPC | each handler checks that the sender frame is the program's own page, and validates its arguments. Ledger rows are reduced to the contract's columns before they reach the CSV writer |
| Admin PIN | read from `config.ini` and checked in the main process (`core/pin.ts` rules, PBKDF2). The attempt count lives in the main process, so a reload cannot reset it. The renderer only learns `adminPinSet` and ok/wrong/locked |
| Fuses | `RunAsNode` off, `NODE_OPTIONS` off, `OnlyLoadAppFromAsar` on, file-protocol privileges off. `--inspect` stays on, because Playwright's Electron driver needs it to test the shipped binary |
| Single instance | one window per data folder (the lock lives in `data/profile`). A second launch brings the first window forward and exits |

## Where the files are

The root folder holds `config.ini` and `data/`, the same shape as an unzipped `host.py`
folder (manual §6):

| Platform | Root |
|---|---|
| Windows (portable exe) | the folder `InventoryLedger.exe` is in (`PORTABLE_EXECUTABLE_DIR`; the portable wrapper runs from a temp copy, so the exe's own path would be wrong) |
| Windows (`win-unpacked`) | the folder of `InventoryLedger.exe` |
| macOS | `~/Library/Application Support/Inventory Ledger/`. Nothing is written inside the `.app`: Gatekeeper may translocate it to a read-only location, and writing inside a bundle breaks its signature |
| any, `--root=<dir>` | that folder (the e2e suite gives every instance its own) |

```
config.ini                 device_id, admin_pin_sha256, sync_folder, [locations]; host.py's format
                           [cloud] only once cloud sync has been on: base_url, device_token, cursor, ...
data/items_<id>.csv        this device's ledgers, exactly as host.py writes them
data/log_<id>.csv
data/last_sync.txt
data/synced/               peers' files and reconciled checkpoints, from the sync folder
data/synced/cloud/         peers' rows pulled from the cloud relay, as items_<id>.csv / log_<id>.csv
data/profile/              Chromium's profile (IndexedDB index, window-state.json)
```

A `config.ini` from a `host.py` install works here unchanged, and the other way round.
**Help > Where Is My Data?** shows the paths, and **File > Open Data Folder** opens them.

## Cloud sync

The program keeps both of its offline storages exactly as before: the CSV ledgers in `data/`
(the record, readable in Excel) and the shared OneDrive sync folder. Cloud sync adds a third
road, through the backend's relay (`/api/v1/ledger`, the same one the phone build uses), for
whenever the internet is there. With it off, nothing changes and nothing leaves the computer.

```
renderer (sandboxed)                main process                         cloud app
  Sync tab: Connect to cloud  ---->  src/cloud.ts  CloudController
  (username + password, once)          CloudSync (ledger/service) ---->  POST /auth/login (once)
  status only, never the token         Node fetch, one origin only  ---->  POST /ledger/devices -> ldt_ token
                                       token in config.ini [cloud]  <--->  GET /ledger/devices, POST/GET /ledger/rows
  readShared + store union  <-----     FolderInstall.importCloudRows       DELETE /ledger/devices/{id} (Disconnect)
                                       -> data/synced/cloud/*.csv
```

- **Turning it on.** Sync tab, Cloud sync card: username, password and a name for this
  computer, then **Connect to cloud**. The main process signs in once, registers the device
  id (`POST /ledger/devices`) and keeps only the per-device `ldt_` token the relay issues. The
  password is used for that one request and dropped. **Disconnect** revokes the token at the
  relay (`DELETE /ledger/devices/{id}`, authorised by the token itself) and forgets it here,
  even when the relay cannot be reached; the card then says whether the revoke reached the
  cloud.
- **Where the token lives.** `config.ini`, `[cloud] device_token`, next to the data, in
  the main process only. The page gets a status object with no token in it (the e2e suite
  checks the page's view and its `localStorage`). The token can push only this computer's
  own rows; the relay stores its SHA-256, and an owner or admin can revoke it from any
  device. Anyone who can read `config.ini` can read the token, as they can read the ledgers.
- **What goes up and what comes down.** `CloudSync` (the phone's client) plans the push from
  this device's own CSV rows and the relay's manifest with the sync folder's planner, and
  pulls everyone else's rows by cursor. Pulled rows are appended to
  `data/synced/cloud/items_<device>.csv` and `log_<device>.csv`, with the same CSV writer as
  the device's own ledgers, so the bytes match what the recording device wrote. A row
  already held (own, from the folder, a checkpoint, an earlier pull) is not written again,
  and one id with two payloads is a collision: reported, never written. The page takes the
  rows in through the same `readShared` the folder uses, and the store unions by
  `event_id`, so a row that arrives both ways counts once.
- **When.** Every 45 s while online and connected, at once when the network comes back
  (polled every 5 s, and on resume from sleep), 3 s after a scan, and on **Sync with cloud**.
  None of these block a scan: the scan is on disk before the sync starts. Offline, nothing is
  attempted; "last synced" moves only when a sync reached the relay and finished.
- **What it says.** The top bar shows `cloud: off`, `cloud: offline` or
  `cloud: last synced 14:02`; the Sync tab shows the same with the exact time, the last
  error, and the count of requests since the program started. The name gate, the sidebar
  and the Health tab say the CSV files are also copied to the cloud while it is on, and that
  nothing leaves the computer while it is off (`ledger/app/runtimeStory.ts`).
- **Base URL.** `config.ini` `[cloud] base_url`, default
  `https://inventory-brown-beta.vercel.app/api/v1`. https only; plain http is accepted only
  for `127.0.0.1` or `localhost` (a local backend under test). A refused value is shown on the
  Sync tab and cloud sync stays off.

## RFID readers

The desktop is the only build with live RFID input. The browser on `host.py` and the phone
import handheld exports (Impinj ItemTest, Zebra MC3300R summary) only. Both routes feed the
engine in `ledger/core/rfid.ts`; every row shape is listed in
[`ledger/docs/ROW_SHAPES.md`](../ledger/docs/ROW_SHAPES.md).

```
handheld bridge ── POST 127.0.0.1/api/read ──┐
R700 ── LLRP (ROSpec, RO_ACCESS_REPORT) ─────┴─> data/raw_rfid/<dev>_<day>.csv   (every read, never synced)
                                               └─> WindowEngine ─> data/rfid_outbox.jsonl ─> page ─> log_<dev>.csv ─> sync
handheld bridge ── POST /api/scan ───────────────────────────────> outbox ─> page ─> scan grammar ─> log
```

- **The hub** (`src/reader/hub.ts`) runs in the main process. It archives every raw read to
  `data/raw_rfid/` and queues observations in `data/rfid_outbox.jsonl`. The page writes them
  through its store and acknowledges, so the page stays the only place that allocates this
  device's seq numbers, and a closed window or a crash loses nothing.
- **Local push endpoint** (`src/reader/pushServer.ts`) for handheld bridges. **Off by default**;
  an admin turns it on. It binds 127.0.0.1 (port 5002), refuses a Host header other than
  127.0.0.1 or localhost and any browser Origin, needs the per-install key (compared in constant
  time), accepts at most 1 MiB and 5000 reads per request, refuses a read without an RSSI, and
  answers 503 with Retry-After while the archive or the outbox is behind.
- **LLRP client** (`src/llrp/`): a minimal subset of LLRP for a fixed reader such as the R700,
  over `node:net` only, used when `llrp_host` is set. It is tested over real TCP against
  `src/llrp/simulator.ts`, **not yet against a real R700**.
- **READER OFFLINE** shows on the Movement view whenever no source delivered input in the last
  10 s, or the LLRP session is not online (socket error, an unanswered or refused request, or
  three keepalive periods of silence).
- **Settings**, in `config.ini` under the reference reader program's section names:

  ```ini
  [reader]
  reader_id = impinj-r700-lab01
  push_enabled = false
  push_port = 5002
  push_key = <minted on first run, 48 hex>
  llrp_host =                  ; blank: no fixed reader
  llrp_port = 5084
  antennas = 0                 ; 0 = all

  [antenna_zones]
  1 = LOC-ZONE-A

  [tuning]
  ; w1 = 0.1, w2 = 1.5, window_seconds = 3, hysteresis_windows = 3,
  ; hysteresis_margin = 0.15, lost_after_seconds = 30, min_confidence_points = 10
  ```

  These are the defaults; none has been checked on the lab's antennas yet.

## Updates

The program can say when a newer version is published. It never downloads or installs
anything itself: it links to the download page (`/download` in the cloud app), and the
person replaces the program by hand. The data folder is not touched.

- **Off by default.** Help > **Check for Updates Automatically** turns it on (and off).
  While it is off, `src/updates.ts` sends nothing, and **Check for Updates Now** is greyed
  out.
- **What it fetches.** Exactly one URL, the release's `latest.json`
  ([RELEASING.md](RELEASING.md)), with Node's fetch from the main process: https only, no
  redirects, 15 s timeout, 64 KB cap, and only while `net.isOnline()`. Any other URL is
  refused and recorded with the program's other refused requests. A first check runs 15 s
  after start, then every 6 hours.
- **What it says.** A newer stable version brings up one dialog per version per session
  ("Inventory Ledger 1.2.0 is available", **Download** / **Later**), and Help gains
  **Version 1.2.0 Available: Download…**. A pre-release is offered only to a pre-release
  build. A broken or unreachable `latest.json` is reported as a failed check, never as a
  version.
- **Settings.** `config.ini`:

  ```ini
  [updates]
  check_for_updates = yes        ; yes | no, default no
  url = https://storage.googleapis.com/<bucket>/desktop/latest.json   ; optional override
  download_page = https://inventory-brown-beta.vercel.app/download    ; optional override
  ```

  The defaults for `url` and `download_page` are compiled in by `scripts/build.mjs` from
  `LEDGER_UPDATES_URL` and `LEDGER_DOWNLOAD_PAGE_URL`; the release workflow sets both. A
  local build has no update address, and the Help menu says so.
- **Version.** `app.getVersion()`, which is `desktop/package.json`'s version. The release
  workflow stamps the tag's version into it at build time; Help > About shows it.

## Desktop-only extras (and nothing else)

- **Sync tab, Choose folder…**: the native folder picker. It is shown only when the
  transport offers one (`SyncChannel.pickFolder`). The typed path still works.
- **Menus**: platform conventions. On macOS: the app menu, File, Edit, View, Window, Help,
  with Close (Cmd+W) and Quit (Cmd+Q), and the app stays in the Dock when its window closes.
  On Windows: File (Exit), Edit, View, Window, Help (About). File has **Set Admin PIN…**, the
  counterpart of `host.py --set-admin-pin`. Changing the PIN needs the current one.
  File also has **Open Data Folder** (Ctrl/Cmd+Shift+D) and **Open Sync Folder**.
- Window size and position are remembered. The window opens on the name gate with the box
  focused, then on Scan with the scan box focused.

## Building

Releases are built by `.github/workflows/release.yml` from a version tag; see
[RELEASING.md](RELEASING.md).

```bash
(cd ../ledger && npm ci && npm run build)   # the UI bundle the program serves
npm ci
npm run dist:mac      # release/InventoryLedger-mac-<arch>.dmg and .zip (ad-hoc signed)
npm run dist:win      # release/InventoryLedger.exe (portable), on Windows
npm run zip:win       # release/InventoryLedger-win-x64.zip: exe + data/ + README.txt
npm start             # run from source
```

## Testing

```bash
npm run typecheck
npm test              # vitest: src/cloud.ts against an in-memory relay, src/updates.ts, latest.json,
                      # the reader hub, push endpoint refusals, LLRP over TCP against the simulator
npm run test:e2e      # Playwright _electron; uses release/'s packaged binary when present
npm run screenshots   # light and dark shots into ../.playwright-mcp/
npm run test:e2e:cloud   # cloud sync against a LOCAL backend on PostgreSQL (below)
```

`test:e2e:cloud` (`playwright.cloud.config.ts`) starts the backend from `../backend` on
port 8766 and the phone build (`../ledger/dist-pwa`) on 4174, and points the desktop's
`[cloud] base_url` at the local backend. It needs `POSTGRES_HOST`, `POSTGRES_PORT`,
`POSTGRES_DB` (named with `e2e` or `test`: the relay tables are emptied), `POSTGRES_USER`,
`POSTGRES_PASSWORD`, `BACKEND_PYTHON` with `backend/requirements.txt`, and
`npm run build && npm run build:pwa` in `../ledger` first. It proves: an offline scan with
cloud sync off makes no request; connecting from the Sync tab pushes it and a phone pulls
it; a place on the desktop and a checkout on the phone, both offline, land in the conflict
queue on both after reconnecting (the desktop syncs by itself); Disconnect revokes the
token and the program is back to zero requests; axe finds nothing on the Sync tab in light
and dark, every control is at least 44 px; and screenshots of the off, online and offline
states land in `../.playwright-mcp/desktop-cloud-*.png`.

`LEDGER_DESKTOP_SOURCE=1` forces the source build. CI (`.github/workflows/desktop.yml`, which calls
`desktop-build.yml`, the build that `release.yml` also uses) builds and runs the unit tests and the e2e suite on `windows-latest` and `macos-latest`,
and the cloud e2e on `ubuntu-latest` (a PostgreSQL service container, the source build
under Xvfb). It also unzips the
Windows zip and checks that the portable exe writes `config.ini` and `data/log_*.csv` beside
itself.

## Known gaps

- Unsigned. Windows SmartScreen asks once ("More info", then "Run anyway"). macOS Gatekeeper
  asks once: right-click the app, choose Open, then Open again. On macOS 15+, use System
  Settings > Privacy & Security > Open Anyway.
- The portable exe unpacks about 250 MB to a temp folder on every start. That takes a few
  seconds on an old laptop. A plain unzipped folder (`win-unpacked`) starts at once, if
  that trade-off is preferred.
- There is no demo mode (`--demo`) yet. `host.py` has one.
- Not yet witnessed on a real 5-year-old Windows laptop, or by two laptops on a real
  OneDrive folder. CI runs both instances on one runner.
- Cloud sync is proven against a local backend, on macOS locally and on Linux in CI, not
  yet against the production cloud app, and not by the packaged Windows exe through a lab
  proxy. The token sits in `config.ini` in plain text (revocable, own rows only); the OS
  keychain (`safeStorage`) was left out because an unsigned macOS build would prompt for it.
- "Offline" is `net.isOnline()` plus the last request's outcome. A captive portal reads as
  online until a request fails; the card then shows the error and `cloud: offline`.
