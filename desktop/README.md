# Inventory Ledger, desktop program

The offline ledger as a desktop program for Windows and macOS: the same screens as the
browser ledger (`ledger/app`), the same engine (`ledger/core`), the same CSV files. No
Python, no browser, no network, no admin rights. Phase 3 of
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
- The preload exposes exactly `DesktopApi` (11 members, one `ipcRenderer.invoke` each). The
  type lives in `ledger/bridge/desktop.ts`, so the main process, the preload and the
  ledger cannot drift apart without failing a typecheck.

## Security settings

| Setting | Value |
|---|---|
| `contextIsolation` / `sandbox` / `nodeIntegration` | on / on / off, in every window |
| `webSecurity`, `webviewTag`, `spellcheck`, `navigateOnDragDrop` | on, off, off, off |
| Content-Security-Policy (response header on every `app://` file) | `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; ...; form-action 'none'; frame-ancestors 'none'; object-src 'none'` |
| Network | `session.webRequest` cancels every request that is not `app://`, `data:` or `blob:`. The refused requests are recorded, and the e2e suite asserts that list stays empty. Chromium background networking, component updates and the spell-check download are switched off |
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
data/items_<id>.csv        this device's ledgers, exactly as host.py writes them
data/log_<id>.csv
data/last_sync.txt
data/synced/               peers' files and reconciled checkpoints
data/profile/              Chromium's profile (IndexedDB index, window-state.json)
```

A `config.ini` from a `host.py` install works here unchanged, and the other way round.
**Help > Where Is My Data?** shows the paths, and **File > Open Data Folder** opens them.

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
npm run test:e2e      # Playwright _electron; uses release/'s packaged binary when present
npm run screenshots   # light and dark shots into ../.playwright-mcp/
```

`LEDGER_DESKTOP_SOURCE=1` forces the source build. CI (`.github/workflows/desktop.yml`)
builds and runs the e2e suite on `windows-latest` and `macos-latest`. It also unzips the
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
