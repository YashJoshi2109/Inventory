# SEAR Lab Inventory

Inventory tracking for the SEAR / RAID Lab at UTA. One scan workflow runs in three places: a
desktop program on lab computers, an installable phone app, and the cloud web app. The desktop
program and the phone app work with no network. Every device appends its own rows to an
append-only ledger and computes "where is everything" from all the rows it has. Devices converge
through a shared OneDrive folder and a cloud relay. The design follows Dr. Erick C. Jones Jr.'s
Lab Self-Hosting Manual: CSV ledgers are the record, status is derived, and no data is shown
that was not measured.

[![CI](https://github.com/YashJoshi2109/Inventory/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/YashJoshi2109/Inventory/actions/workflows/ci.yml)
[![ledger](https://github.com/YashJoshi2109/Inventory/actions/workflows/ledger.yml/badge.svg?branch=main)](https://github.com/YashJoshi2109/Inventory/actions/workflows/ledger.yml)
[![desktop](https://github.com/YashJoshi2109/Inventory/actions/workflows/desktop.yml/badge.svg?branch=main)](https://github.com/YashJoshi2109/Inventory/actions/workflows/desktop.yml)
[![Deploy](https://github.com/YashJoshi2109/Inventory/actions/workflows/deploy.yml/badge.svg?branch=main)](https://github.com/YashJoshi2109/Inventory/actions/workflows/deploy.yml)
[![release](https://github.com/YashJoshi2109/Inventory/actions/workflows/release.yml/badge.svg)](https://github.com/YashJoshi2109/Inventory/actions/workflows/release.yml)

| | Link |
|---|---|
| Web app | <https://inventory-brown-beta.vercel.app> |
| Downloads (desktop and phone) | <https://inventory-brown-beta.vercel.app/download> |
| Phone app (installable PWA) | <https://inventory-brown-beta.vercel.app/ledger/> |
| Current desktop release | [v1.0.0](https://github.com/YashJoshi2109/Inventory/releases/tag/v1.0.0) |

## Contents

1. [Quick start](#1-quick-start)
2. [System architecture](#2-system-architecture)
3. [High-level design](#3-high-level-design)
4. [Workflows](#4-workflows)
5. [Data model](#5-data-model)
6. [Repository, stack, configuration, CI/CD](#6-repository-stack-configuration-cicd)
7. [Testing and quality gates](#7-testing-and-quality-gates)
8. [Operations runbook](#8-operations-runbook)
9. [Acceptance status, known limitations, roadmap](#9-acceptance-status-known-limitations-roadmap)
10. [Contributing, licence, ownership](#10-contributing-licence-ownership)

---

## 1. Quick start

### Lab user

Pick one. The [download page](https://inventory-brown-beta.vercel.app/download) shows the same
steps and puts your device first.

| Use | Best for | Where your records live | Scanning |
|---|---|---|---|
| Desktop program | A lab computer or scan station | CSV files on the computer, readable in Excel | USB barcode scanners |
| Phone app | Scanning on the move | On the phone, copied to the cloud when you connect it | The phone's camera |
| Web app | Reviewing and managing inventory | The lab's cloud database | Camera in the browser |

**Windows** (Windows 10 or 11, 64-bit, no administrator rights needed)

1. Download `InventoryLedger-win-x64.zip` from `/download`.
2. Unzip it anywhere you can save files, such as Documents or the desktop.
3. Open the `InventoryLedger` folder and double-click `InventoryLedger.exe`.
4. If Windows says "Windows protected your PC", click **More info**, then **Run anyway**. It asks
   once, because the program is not code-signed yet.
5. Your ledgers are saved in the `data` folder beside `InventoryLedger.exe`. Keep the folder
   together when you move or back it up.

**Mac** (Apple silicon, M1 or later; Intel Macs are not supported yet)

1. Download `InventoryLedger-mac-arm64.dmg` from `/download`.
2. Open it and drag **Inventory Ledger** into **Applications**.
3. The first time, right-click (or Control-click) Inventory Ledger in Applications, choose
   **Open**, then **Open** again. It asks once, because the program is not notarized yet.
4. On macOS 15 or later, if there is no Open button: **System Settings > Privacy & Security**,
   scroll down, **Open Anyway**.
5. Your ledgers are saved in `~/Library/Application Support/Inventory Ledger/`.

**Android**: open Chrome, go to `inventory-brown-beta.vercel.app/ledger/`, tap **Install** (or
**⋮ > Install app**), then open **Inventory Ledger** from the home screen.

**iPhone or iPad**: open Safari (other iOS browsers cannot install it), go to
`inventory-brown-beta.vercel.app/ledger/`, tap **Share**, then **Add to Home Screen**, then
**Add**.

**Web**: sign in at <https://inventory-brown-beta.vercel.app>. Nothing to install.

The phone app and the desktop program work offline once installed. To share rows with the
rest of the lab, open the **Sync** tab: choose the OneDrive folder (desktop) or sign in once
to connect to the cloud (desktop or phone).

### Developer

Prerequisites: Git, Python 3.11+, Node 22+, and a local PostgreSQL 15+ for the backend and the
relay tests.

```bash
git clone https://github.com/YashJoshi2109/Inventory.git && cd Inventory

# Backend (FastAPI), http://localhost:8000/docs
cd backend
python -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
cp ../.env.example .env        # set POSTGRES_*, DATABASE_SSL=false, SECRET_KEY
alembic upgrade head
uvicorn app.main:app --reload --port 8000

# Cloud web app (React), http://localhost:5173, /api proxied to :8000
cd ../frontend && npm install && npm run dev

# Offline ledger, as the local host serves it, http://localhost:5001
cd ../ledger && npm ci && npm run build && python3 host/host.py

# Phone build against the local backend, http://localhost:4173/ledger/
npm run build:pwa && node scripts/serve-pwa.mjs --backend http://127.0.0.1:8000

# Desktop program from source (needs the ledger build above)
cd ../desktop && npm ci && npm start
```

Tests: see [Testing and quality gates](#7-testing-and-quality-gates). Subsystem detail lives in
[`backend/README.md`](backend/README.md), [`frontend/README.md`](frontend/README.md),
[`ledger/README.md`](ledger/README.md) and [`desktop/README.md`](desktop/README.md).

### Operator

| Task | How | Detail |
|---|---|---|
| Deploy the cloud app | Merge a PR to `main`. `deploy.yml` builds and ships Vercel and Cloud Run. | [Deploy pipeline](#deploy-pipeline) |
| Release the desktop program | Push a tag `vX.Y.Z` on `main`. `release.yml` builds, tests and publishes. | [`desktop/RELEASING.md`](desktop/RELEASING.md) |
| Roll back | Shift Cloud Run traffic to the previous revision, promote the previous Vercel deployment, or repoint `desktop/latest.json`. | [Runbook](#8-operations-runbook) |

---

## 2. System architecture

Container view. Dashed boxes are trust boundaries. The lab side works with no internet; the
cloud side is an optional window onto the same rows.

```mermaid
flowchart LR
  subgraph LAB["Lab network, offline-capable"]
    direction TB
    USB["USB wedge scanners"]
    DESK["Desktop program<br/>Electron, CSV ledgers"]
    RFID["RFID readers"]
    JONES["Dr. Jones's reader and<br/>energy programs (Python)"]
    FOLDER[("OneDrive sync folder")]
  end
  subgraph PHONE["Personal devices"]
    PWA["Phone app<br/>PWA at /ledger/"]
    WEB["Web browser"]
  end
  subgraph VERCEL["Vercel"]
    SPA["Cloud web app,<br/>/ledger/ and /download"]
  end
  subgraph GCP["Google Cloud, us-central1"]
    direction TB
    API["Cloud Run: inventory-backend<br/>FastAPI"]
    RELAY["Ledger relay<br/>/api/v1/ledger"]
    OUTBOX["Outbox publisher"]
    GCS[("GCS downloads bucket")]
  end
  subgraph SUPA["Supabase"]
    PG[("PostgreSQL")]
  end
  HUB["Energy hub<br/>lab-energy-monitoring"]
  GHA["GitHub Actions"]

  USB --> DESK
  RFID --> JONES
  JONES -- "log and energy CSVs" --> FOLDER
  DESK <-- "own files up, peers down" --> FOLDER
  DESK -- "rows, device token" --> RELAY
  PWA -- "rows, device token" --> RELAY
  WEB --> SPA
  PWA -. "app shell" .-> SPA
  SPA -- "/api/v1 rewrite" --> API
  API --- RELAY
  API --> OUTBOX
  OUTBOX --> RELAY
  API --> PG
  RELAY --> PG
  API -- "energy readings" --> HUB
  GHA -- "deploy" --> SPA
  GHA -- "deploy" --> API
  GHA -- "release files" --> GCS
  SPA -. "/download reads latest.json" .-> GCS
```

| Container | Runs | Owns |
|---|---|---|
| Desktop program (`desktop/`) | Electron on Windows and macOS | Its own `items_<device>.csv` and `log_<device>.csv`, `config.ini` with the admin PIN hash |
| Phone app (`ledger/`, PWA build) | Browser on iOS and Android | Its own rows in IndexedDB |
| Offline host (`ledger/host/`) | `host.py` or a PyInstaller exe, port 5001 | Same files as the desktop program; built in CI, not released |
| Cloud web app (`frontend/`) | Vercel | Nothing; reads and writes through the API |
| Backend (`backend/`) | Cloud Run `inventory-backend` | Accounts, quantity inventory, the relay tables, the cloud device's ledger rows |
| PostgreSQL | Supabase | All cloud tables; migrations run at container start |
| Ledger relay (`backend/app/api/v1/ledger_relay.py`) | Inside the backend | A mirror of every device's rows; computes no status |
| GCS bucket `sierlab-inv-downloads` | Google Cloud Storage | Desktop release files and `latest.json` |
| Dr. Jones's programs | `sear-labs/raid-ledger-baseline` | RFID reader ledger and energy collection; the Python reference implementation |

---

## 3. High-level design

### 3.1 Append-only ledger, derived status

Rows are only appended. A device writes only its own files. Status is never stored: every
device replays all rows it holds and computes it. A mistake is fixed by appending a `correction`
row, so the original stays readable.

```mermaid
flowchart LR
  A["items_DEVICE.csv<br/>add, revise, retire"] --> U["Union of all devices,<br/>dedupe by event_id"]
  B["log_DEVICE.csv<br/>scans, commands, observations"] --> U
  C["Peers' files<br/>folder and relay"] --> U
  U --> S["Sort by datetime_utc,<br/>device_id, seq"]
  S --> K["Apply corrections<br/>void, amend"]
  K --> R["Replay: core/status.ts"]
  R --> T["Status per item<br/>on-shelf, checked-out,<br/>in-zone, conflict, unknown"]
  R --> Q["Conflict queue<br/>opposing events within 10 s"]
```

- `event_id = device_id + "-" + seq`, so ids are globally unique and safe to dedupe.
- The replay is one TypeScript engine, `ledger/core`, used by the desktop program, the phone
  app and the offline host. It is cross-validated against Dr. Jones's Python reference
  (`npm run crossvalidate`, [`ledger/CROSSVALIDATION.md`](ledger/CROSSVALIDATION.md)).
- 100,000 events over 5,000 items replay in about 330 ms (`core/__tests__/perf.test.ts`).
- An RFID observation that contradicts a barcode placement makes the newer one win, marked
  `disputed`.

### 3.2 Data ownership

| Data | Written by | Read by |
|---|---|---|
| A device's `items_*.csv` and `log_*.csv` | That device only | Every device, through the folder or the relay |
| `manifest.csv`, `reconciled/` checkpoints | Each device (manifest rows); an admin with the PIN (checkpoints) | New and stale installs, to bootstrap |
| RFID observation rows, energy rows | Dr. Jones's reader and energy programs | The ledger (RFID). Energy rows are pulled but not yet shown. |
| `ledger_rows` (relay) | Each registered device, own rows only | Every device, by cursor |
| Cloud device `INV-372879` rows | The backend's outbox publisher | Phones and desktops |
| Accounts, items, locations, stock, `inventory_events` | Cloud web app users through the API | The cloud web app |
| `ledger_location_map` | A cloud admin, on the cloud app's **Ledger** page | The outbox publisher |

The cloud tracks quantities; the ledger tracks whereabouts. Ledger scans do not change cloud
stock (two-way reconciliation is not built).

### 3.3 Sync model

Two roads, both carrying the same rows, both merged by `event_id`, so a row that arrives both
ways counts once.

- **Shared folder** (desktop and offline host): push own files only, never shrink a file, copy
  atomically, append a `manifest.csv` row with `last_seq`, pull everyone else's.
- **Cloud relay** (desktop when cloud sync is on, and phones): push own rows with a per-device
  token, pull everyone's rows by cursor. Phones sync every 30 s while online, desktops every 45 s,
  both at once when the network comes back.

```mermaid
sequenceDiagram
  autonumber
  participant P as Phone app
  participant R as Cloud relay
  participant D as Desktop program
  participant A as Admin at a desktop
  Note over P,D: Both offline. The phone checks an item out, the desktop places it, 4 s apart.
  P->>P: Append row to IndexedDB
  D->>D: Append row to log CSV
  P->>R: POST /ledger/rows (own rows, ldt_ token)
  R-->>P: Stored, deduped by event_id
  D->>R: POST /ledger/rows
  D->>R: GET /ledger/rows?since=cursor
  R-->>D: Phone's rows
  P->>R: GET /ledger/rows?since=cursor
  R-->>P: Desktop's rows
  Note over P,D: Each replays all rows. Opposing events within 10 s go to the conflict queue on both.
  A->>D: Resolve, keep one event, enter admin PIN
  D->>D: Append correction rows (void the others)
  D->>R: POST /ledger/rows (corrections)
  R-->>P: Corrections on next pull
  Note over P,D: Both converge. The queue is empty on both.
```

The admin PIN never leaves a desktop's `config.ini`, so a phone shows the conflict queue
read-only. Full protocol: [`ledger/docs/MOBILE_PWA.md`](ledger/docs/MOBILE_PWA.md).

### 3.4 Cloud to ledger publishing (outbox)

The cloud app is ledger device `INV-372879` (the database's `ledger_identity`). Triggers write
an outbox row in the same transaction as the change, so a saved change cannot be lost before
it is published. Sandbox rows (`owner_id` set) are never enqueued.

```mermaid
sequenceDiagram
  autonumber
  participant U as Web app user
  participant API as Backend
  participant DB as PostgreSQL
  participant PUB as Outbox publisher
  participant Ph as Phone or desktop
  U->>API: Save item or stock movement
  API->>DB: INSERT items or inventory_events
  DB->>DB: AFTER trigger: INSERT ledger_outbox (pending), same transaction
  API-->>U: 200 OK
  Ph->>API: GET /ledger/rows?since=cursor
  API->>PUB: Deliver pending rows first
  PUB->>DB: Claim rows FOR UPDATE SKIP LOCKED
  PUB->>DB: Map, INSERT ledger_rows, stamp outbox published
  Note over PUB,DB: A failure leaves the row pending with attempts and last_error. Never fails the pull.
  API-->>Ph: Rows including the cloud device's
```

This is live. Production's backfill ran on 2026-12-06 and published 59 rows: 18 item rows,
26 events and 15 opening balances, with 0 failed and 0 sandbox rows. A second run published
nothing. A fresh phone on the live `/ledger/` loaded 18 items tracked, 17 of them on a shelf.

Mapping, the opening balances, and the rollout steps: [`docs/LEDGER_CLOUD_BRIDGE.md`](docs/LEDGER_CLOUD_BRIDGE.md).

### 3.5 Security model

| Layer | Control |
|---|---|
| Cloud accounts | JWT access and refresh tokens, passkeys (WebAuthn), email OTP; roles Admin, Manager, Viewer |
| Relay devices | `ldt_` token per device (256 random bits), issued once to a signed-in user, stored as SHA-256 only. A token can push only its own device's rows. Owner or admin can revoke it. `SBX-` (sandbox) device ids are refused. |
| Relay limits | 1 MiB and 2000 rows per push; 60 pushes and 120 reads per device per minute; 10 registrations per user per hour; 300 requests per IP per minute overall |
| Admin PIN | Salted PBKDF2 hash in `config.ini`; five free attempts, then 30 s waits; checked in the desktop's main process or by the host, so a page reload cannot reset the count. Gates revise, retire, void, amend, conflict resolution and checkpoints. A PIN protects against accidents, not against someone with file access (manual §4). |
| Desktop process | `contextIsolation` and `sandbox` on, `nodeIntegration` off; strict CSP (`default-src 'none'`); every non-`app://` request from the window is cancelled; Electron fuses `RunAsNode` and `NODE_OPTIONS` off; all permission requests denied |
| Desktop network | Off by default. With cloud sync on, the main process talks to one configured https origin only, no redirects. The device token stays in the main process. |
| Honest data | No seeded or simulated data in the ledger. Reserved demo identifiers are forced to category `demo`. Unknown or unread values are shown as unknown, never as 0. Sandbox data never reaches the relay. |
| Secrets | Never in the repo, the release files or the ledgers. CI and deploy read them from GitHub secrets and environments. |

### 3.6 Offline behaviour

| Client | With no network |
|---|---|
| Desktop program | Everything works: scan, status, conflict queue, corrections, labels. Folder sync resumes when the folder is reachable. "Last synced" shows the last successful sync. |
| Phone app | Opens from the service worker cache, scans with the camera, writes to IndexedDB. Makes no request while offline. Syncs when the network returns. |
| Offline host | Same as the desktop. Its e2e suite aborts every external request and passes. |
| Cloud web app | Service worker caches the shell and recent reads; stock movements queue in IndexedDB and replay on reconnect ([`frontend/README.md`](frontend/README.md)). |

---

## 4. Workflows

### Daily scanning

Codes are printed on shelf labels and on the laminated command sheet. Print them from the
ledger (**Items > Codes**, or **File > Print** on the desktop) on Avery 5160 (Letter), Avery
L7160 (A4) or a Zebra 4×2 in roll. **Test a scan** explains a scan without recording it.

```mermaid
flowchart TD
  START(["Type your name once"]) --> SCAN{"What was scanned?"}
  SCAN -- "LOC-... place or shelf" --> ARM["Place armed for 60 s"]
  ARM --> ITEM["Scan items"]
  ITEM --> PLACE["Each item: place at that location"]
  SCAN -- "CMD-CHECKOUT or CMD-RETURN" --> MODE["Mode armed until CMD-DONE<br/>or 5 idle minutes"]
  MODE --> ITEMS2["Scan items"]
  ITEMS2 --> OUT["Each item: checked out to you, or returned"]
  OUT --> DONE["Scan CMD-DONE"]
  SCAN -- "CMD-CYCLE-COUNT after a place" --> COUNT["Count that place"]
  COUNT --> ITEMS3["Scan everything there"]
  ITEMS3 --> DONE
  SCAN -- "Item with nothing armed" --> SEEN["Logged with no location,<br/>asks where it is"]
  SCAN -- "Unknown code" --> REG["Offer to add it to the item master"]
```

`CMD-CYCLE-COUNT` without a place scan first is refused. A finished count does not yet mark
unscanned items as missing (see [Known limitations](#known-limitations)).

### First run on a new device

```mermaid
flowchart TD
  I["Install from /download"] --> N["Enter your name"]
  N --> ID["Device id generated into config.ini<br/>or IndexedDB on a phone"]
  ID --> KIND{"Desktop or phone?"}
  KIND -- "Desktop" --> PIN["File, Set Admin PIN"]
  PIN --> FOLD["Sync tab: choose the OneDrive folder"]
  FOLD --> BOOT["Bootstrap from the latest checkpoint<br/>plus newer device files"]
  BOOT --> CLOUDQ{"Connect to cloud?"}
  KIND -- "Phone" --> SIGN["Sync tab: sign in once,<br/>name the phone"]
  CLOUDQ -- "Yes" --> SIGN
  CLOUDQ -- "No" --> READY(["Scan"])
  SIGN --> TOKEN["Relay issues a device token,<br/>password is dropped"]
  TOKEN --> LOAD["Load the lab's inventory from the cloud"]
  LOAD --> READY
```

### Release pipeline

```mermaid
flowchart LR
  TAG["git tag vX.Y.Z on main,<br/>push the tag"] --> PLAN["plan: check semver<br/>and DOWNLOADS_BUCKET"]
  PLAN --> WIN["windows-latest: build,<br/>unit and e2e tests"]
  PLAN --> MAC["macos-latest: build,<br/>unit and e2e tests"]
  WIN --> MAN["Write latest.json<br/>and SHA256SUMS.txt"]
  MAC --> MAN
  MAN --> UP["Upload to gs://sierlab-inv-downloads/<br/>desktop/VERSION/"]
  UP --> LATEST["Write desktop/latest.json<br/>stable versions only"]
  LATEST --> GHR["GitHub Release"]
  LATEST --> DL["/download shows the version,<br/>sizes and SHA-256"]
```

A manual run or a PR that touches the release path does a dry run: it builds and tests, keeps
the manifest as an artifact, and uploads nothing.

### Deploy pipeline

```mermaid
flowchart LR
  PR["Pull request"] --> CI["CI: backend, migrations on Postgres,<br/>frontend, ledger, phone e2e"]
  CI --> MERGE["Merge to main"]
  MERGE --> VER["deploy.yml: verify frontend build"]
  VER --> VC["Vercel production:<br/>web app, /ledger/, /download"]
  VER --> IMG["Build image, push to<br/>Artifact Registry"]
  IMG --> CR["gcloud run deploy<br/>new revision"]
  CR --> MIG{"alembic upgrade head<br/>succeeds?"}
  MIG -- "yes" --> UV["exec uvicorn, passes startup probe,<br/>takes traffic"]
  MIG -- "no" --> OLD["Container exits, deploy fails,<br/>traffic stays on the old revision"]
  UV --> SMOKE["Smoke test: GET /ping"]
```

The container command is `alembic upgrade head && exec uvicorn ...`. With `&&` a failed
migration stops the new revision before it listens, so Cloud Run never routes traffic to it.

---

## 5. Data model

### Cloud database (PostgreSQL, Alembic head `017_ledger_outbox`)

Main tables only. Sandbox copies carry `owner_id`; the real inventory has it null.

```mermaid
erDiagram
  users ||--o{ user_roles : has
  roles ||--o{ user_roles : grants
  users ||--o{ inventory_events : "acts in"
  users ||--o{ ledger_devices : registers
  categories ||--o{ items : groups
  items ||--o{ item_barcodes : "labelled by"
  items ||--o{ inventory_events : "moved by"
  items ||--o{ stock_levels : "held as"
  areas ||--o{ locations : contains
  locations ||--o{ location_barcodes : "labelled by"
  locations ||--o{ stock_levels : holds
  locations ||--o| ledger_location_map : "ruled as"
  ledger_devices ||--o{ ledger_rows : pushes
  items {
    int id PK
    string sku UK
    string ledger_item_id UK
    string name
    int category_id FK
    int owner_id FK
  }
  item_barcodes {
    int id PK
    int item_id FK
    string barcode_value
    string barcode_type
    bool is_primary
  }
  locations {
    int id PK
    int area_id FK
    string code UK
    int owner_id FK
  }
  location_barcodes {
    int id PK
    int location_id FK
    string barcode_value UK
  }
  inventory_events {
    int id PK
    string event_id UK
    string device_id
    bigint seq
    string event_kind
    int item_id FK
    int from_location_id FK
    int to_location_id FK
    decimal quantity
    int actor_id FK
  }
  stock_levels {
    int id PK
    int item_id FK
    int location_id FK
    decimal quantity
  }
  users {
    int id PK
    string username UK
    string email UK
    bool is_superuser
  }
  ledger_devices {
    int id PK
    string device_id UK
    string token_hash UK
    int user_id FK
    datetime revoked_at
  }
  ledger_rows {
    bigint id PK
    string event_id UK
    string device_id FK
    string kind
    text row_json
  }
  ledger_outbox {
    bigint id PK
    string source
    int source_id
    string op
    string event_id UK
    int attempts
    datetime published_at
  }
  ledger_location_map {
    int location_id PK
    string ledger_code
  }
```

`ledger_outbox` references its source row by `source` and `source_id` (item, event or stock),
not by foreign key. `inventory_events` carries the ledger envelope (`event_id`, `device_id`,
`seq`) since migration 013, and `items.ledger_item_id` (`ITM-<install>-NNNN`) since 014.

Migration chain: `001` → `de43eb1fd68f` (chat) → `003` … `009` → `f82f8485b034` (010) →
`011` … `017`. There is no `002`. Migrations 015 and 017 are additive (new tables and
triggers only).

### Ledger CSV schemas (manual §2, the cross-team contract)

Changing a column needs Dr. Jones's sign-off. Locally the files sit flat in `data/`; in the
sync folder they sit under `items/` and `logs/`.

**Item master, `items_<device_id>.csv`.** Latest row per `item_id` wins.

| Column | Meaning |
|---|---|
| `event_id` | `device_id-seq` |
| `item_id` | `ITM-NNNN` (ledger) or `ITM-<install>-NNNN` (cloud) |
| `action` | `add`, `revise` or `retire`; revise and retire need the admin PIN |
| `description`, `category` | Free text |
| `gtin` | 14 digits, zero-padded, check digit validated |
| `serial_number`, `epc` | Optional; one item may carry GTIN, serial and EPC |
| `user`, `datetime_utc` | Who and when |

**Event log, `log_<device_id>.csv`.** One row per scan, command, observation or correction.

| Column | Meaning |
|---|---|
| `event_id`, `device_id`, `seq` | Identity and order |
| `user`, `datetime_utc` | Who and when; `user` is blank only for automated readers |
| `event_type` | `location`, `gtin`, `epc`, `command`, `observation`, `correction`, `confirmation` |
| `value` | The scanned code, or the target `event_id` for a correction |
| `location_context`, `command_context` | Armed place; `place`, `checkout`, `return`, `count`, `void`, `amend` … |
| `reader_id`, `antenna_id`, `avg_rssi_dbm`, `read_count`, `window_start_utc`, `window_end_utc`, `confidence` | RFID observation fields, blank for barcode rows |
| `notes` | Free text |

**Energy log, `energy_<device_id>.csv`.** Written by the energy program, not by this repo.

| Column | Meaning |
|---|---|
| `event_id`, `device_id`, `seq`, `datetime_utc` | Identity and order |
| `source_type`, `source_id` | For example `solar`, `array-01` |
| `metric`, `value`, `unit` | Long format, one metric per row |
| `quality` | `measured`, `estimated` or `simulated`; mandatory |
| `notes` | Free text |

---

## 6. Repository, stack, configuration, CI/CD

### Repository layout

```
backend/            FastAPI service, Alembic migrations, the ledger relay and outbox publisher
  app/api/v1/       Routers: auth, passkeys, items, locations, barcodes, scans, transactions,
                    imports, dashboard, energy, energy_hub, energy_influx, rfid, ai, chat,
                    sandbox, users, ledger_relay
  migrations/       Alembic revisions 001 to 017_ledger_outbox
  scripts/          ledger_backfill.py and e2e fixtures for the relay
  tests/            pytest; relay, envelope and publisher tests need PostgreSQL
frontend/           Cloud web app (React, Vite); /download page; Ledger activity page
ledger/             Offline ledger: one engine and one UI for the host, desktop and phone
  core/             Pure domain: status replay, GS1 and EPC decode, merge, sync planning, labels
  store/ service/   IndexedDB and in-memory stores; LedgerService and CloudSync
  app/              React UI (name gate, Scan, Status, Items, Log, Health, Sync)
  bridge/ node/     Host, desktop and folder-sync transports
  host/             host.py, the stdlib-only Python host that PyInstaller packages
  pwa/ e2e-pwa/     Phone build (manifest, service worker) and its Playwright tests
  e2e/ fixtures/    Offline e2e; golden fixtures and the vendored Python reference
desktop/            Electron shell around ledger/dist; packaging, update notice, RELEASING.md
packages/ui/        @sear/ui: shared design tokens, theme, layout shell and components
docs/               Plan, cloud ledger bridge, MQTT notes, open questions for Dr. Jones
hvac_collector/     Legacy energy collector that wrote to Supabase
tools/              rfid_bridge.py (RP902 serial bridge; see Known limitations)
.github/workflows/  CI, deploy, ledger, desktop, release, keep-alive
vercel.json         Vercel build (web app plus phone app) and the /api/v1 rewrite to Cloud Run
```

### Tech stack

| Area | Technology |
|---|---|
| Backend | Python 3.12 image (CI on 3.11), FastAPI 0.115, SQLAlchemy 2.0 async, asyncpg, Alembic 1.14, Pydantic 2 |
| Database | PostgreSQL on Supabase |
| Cloud web app | React 18, TypeScript 5, Vite 6, Tailwind 3, React Query, Zustand, Dexie, ZXing |
| Offline ledger | TypeScript engine, React 18, Dexie (IndexedDB), ZXing, offline Code 128, GS1-128 and QR encoders |
| Desktop | Electron 45, electron-builder 26 (portable exe, dmg) |
| Offline host | Python standard library only; PyInstaller for the exe |
| Shared UI | `@sear/ui` (`packages/ui`), fonts vendored under the SIL Open Font Licence |
| Tests | pytest, Vitest, Playwright (browser, `_electron`, phone viewports), axe |
| Hosting | Vercel (frontend and `/ledger/`), Google Cloud Run (backend), GCS (downloads), Artifact Registry |

### Configuration

Names and purpose only. Values live in GitHub secrets and environments, Cloud Run, Vercel, or
a local `.env` that is never committed. The full backend list is in
`backend/app/core/config.py`; `.env.example` is the local template.

| Name | Where | Purpose |
|---|---|---|
| `POSTGRES_HOST`, `POSTGRES_PORT`, `POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD` | Backend | Database connection |
| `DATABASE_SSL` | Backend | Require TLS to the database (on in production) |
| `SECRET_KEY` | Backend | JWT signing |
| `ENVIRONMENT` | Backend | `development` or `production` |
| `CORS_ORIGINS`, `CORS_ORIGIN_REGEX` | Backend | Allowed browser origins |
| `WEBAUTHN_RP_ID`, `WEBAUTHN_ORIGINS` | Backend | Passkey relying party |
| `LEDGER_PUBLISH_ON_PULL` | Backend | Deliver the outbox before each relay pull (default on) |
| `LEDGER_CLOUD_LABEL` | Backend | Display name of the cloud ledger device |
| `ENERGY_HUB_URL`, `ENERGY_HUB_TIMEOUT_S` | Backend | Upstream energy hub for the Energy page |
| `GRAFANA_*`, `INFLUXDB_BUCKET` | Backend | Live energy telemetry proxy |
| `GEMINI_*`, `OPENROUTER_*`, `OPENAI_*` | Backend | SmartScan vision and the copilot |
| `BREVO_*`, `RESEND_*`, `SMTP_*` | Backend | Email OTP and alerts |
| `MQTT_*` | Backend | Optional MQTT event bus |
| `GCS_BUCKET_NAME`, `UPLOAD_DIR`, `BARCODE_DIR` | Backend | Upload and barcode image storage |
| `RFID_WEBHOOK_API_KEY` | Backend | RFID webhook authentication |
| `SANDBOX_MODE`, `SANDBOX_COPILOT_LIMIT` | Backend | Sandbox deployment switch and quota |
| `VITE_API_URL` | Frontend build | API base, `/api/v1` in production |
| `VITE_DOWNLOADS_BASE_URL` | Frontend build | Where `/download` reads `latest.json` |
| `LEDGER_PWA_OUT_DIR` | Ledger build | Output folder for the phone build inside the frontend's `dist` |
| `LEDGER_UPDATES_URL`, `LEDGER_DOWNLOAD_PAGE_URL` | Desktop build | Compiled-in update manifest and download page |
| `DOWNLOADS_BUCKET` | GitHub variable | Release bucket name |
| `GCP_SA_KEY` | GitHub secret, `production-backend` environment | Deploy and release to Google Cloud |
| `VERCEL_TOKEN`, `VERCEL_ORG_ID`, `VERCEL_PROJECT_ID` | GitHub secrets | Vercel deploy |
| `config.ini` `[app]`, `[cloud]`, `[updates]` | Each desktop or host install | Device id, admin PIN hash, sync folder, relay URL and device token, update check |

### CI/CD

| Workflow | Trigger | What it does |
|---|---|---|
| [`ci.yml`](.github/workflows/ci.yml) | PR to `main`; push to `main` or `develop` | Backend import smoke test, ruff and mypy (non-blocking); every migration on PostgreSQL, downgrade to 012 and back up, all pytest including the relay; frontend typecheck, unit tests, lint, build and the `/download` e2e; ledger tests, build, bundle audit and offline e2e; phone app e2e against a real backend. `All checks passed` gates on every job. |
| [`ledger.yml`](.github/workflows/ledger.yml) | Changes under `ledger/` or `packages/ui/` | Linux: typecheck, tests, host tests, cross-validation, bundle audit, offline e2e. Windows: PyInstaller exe, clean-folder smoke test, host tests and e2e against the exe, `InventoryLedger-windows` zip artifact. |
| [`desktop.yml`](.github/workflows/desktop.yml) | Changes under `desktop/`, `ledger/`, `packages/ui/` or the relay | Calls `desktop-build.yml`; runs the cloud-sync e2e (desktop, phone and backend on PostgreSQL) on Linux |
| [`desktop-build.yml`](.github/workflows/desktop-build.yml) | Called by `desktop.yml` and `release.yml` | Builds and tests the Windows portable exe and zip and the macOS arm64 dmg and zip, with e2e on the packaged program |
| [`release.yml`](.github/workflows/release.yml) | Tag `v*.*.*`; manual (dry run by default); PRs touching the release path (dry run) | Builds via `desktop-build.yml`, writes `latest.json` and `SHA256SUMS.txt`, uploads to GCS, creates the GitHub Release |
| [`deploy.yml`](.github/workflows/deploy.yml) | Push to `main`; manual with a target | Verifies the frontend build, deploys Vercel and Cloud Run (migrate then start), then a `/ping` smoke test |
| [`keep-alive.yml`](.github/workflows/keep-alive.yml) | Every 10 minutes | Legacy: pings the old Render backend through `BACKEND_URL`. Production runs on Cloud Run with one minimum instance. |

---

## 7. Testing and quality gates

| Package | Command | Proves |
|---|---|---|
| `backend/` | `pytest` | API, sandbox scoping, ledger envelope, relay (append-only, own rows only, dedupe, cursor, tokens, limits), outbox publisher, migration bridge. Relay tests need `LEDGER_TEST_DATABASE_URL`. |
| `backend/` | `alembic upgrade head`, `alembic downgrade 012_backfill_item_barcodes`, `alembic upgrade head` | The chain applies from empty and is reversible |
| `frontend/` | `npm test`, `npm run lint`, `npm run build`, `npm run test:e2e:download` | Unit tests, zero-warning lint, typecheck, and the `/download` page with axe in light and dark |
| `ledger/` | `npm test`, `npm run typecheck` | Engine, store conformance, service, acceptance tests 4, 5, 7 and 11 on real files, 100k-event performance |
| `ledger/` | `python3 -m unittest discover -s host` | The stdlib host |
| `ledger/` | `npm run crossvalidate` | Agreement with Dr. Jones's Python reference, field by field |
| `ledger/` | `npm run test:e2e` | The offline host with every external request aborted, plus the UX checks |
| `ledger/` | `npm run build:pwa && npm run test:e2e:pwa` | Install, airplane-mode reload, four screen sizes, two phones converging through a real relay |
| `desktop/` | `npm test`, `npm run test:e2e`, `npm run test:e2e:cloud` | Cloud and update clients; the packaged program via Playwright `_electron`; cloud sync against a local backend |

UX rules are tests, not guidance (`ledger/e2e/ux.spec.ts`):

| Rule | Check |
|---|---|
| Doherty | Every scan shows feedback in under 400 ms |
| Fitts | Primary actions are at least 44 × 44 px and do not move |
| Hick and Miller | At most 7 top-level navigation entries |
| Keyboard wedge | The scan box has focus on arrival and after every scan |
| WCAG 2.1 AA | axe finds no violations, light and dark, desktop and phone |

**Quality gates.** A PR merges only with `All checks passed` green, plus `ledger` and `desktop`
when their paths change. Ruff and mypy currently report without failing. `main` has no branch
protection rule; the gate is applied by review. Deploy runs on the merge commit and does not
wait for CI on `main`.

---

## 8. Operations runbook

### Releasing the desktop program

Follow [`desktop/RELEASING.md`](desktop/RELEASING.md). In short: `main` green, then
`git tag -a vX.Y.Z -m "Inventory Ledger X.Y.Z" && git push origin vX.Y.Z`. Check
`desktop/latest.json` in the bucket, `/download`, and the GitHub Release. A published version is
never overwritten. To withdraw one, publish a fix, or copy the previous version's `latest.json`
over `desktop/latest.json` with `--cache-control="no-cache, max-age=0"`.

### Production migrations

1. Write the migration additive where possible. Say what the downgrade removes in its docstring.
2. CI replays the chain from empty and runs the downgrade. For a risky change, rehearse on a
   restored copy of production first (as done for `017`, see
   [`docs/LEDGER_CLOUD_BRIDGE.md`](docs/LEDGER_CLOUD_BRIDGE.md)).
3. Merge. The new Cloud Run revision runs `alembic upgrade head` before it starts. If the
   migration fails, the revision never takes traffic and the old one keeps serving.
4. Check `GET /ping` and the Cloud Run logs for the new revision.

### Rollback

| What | How |
|---|---|
| Backend code | `gcloud run services update-traffic inventory-backend --region us-central1 --to-revisions <previous-revision>=100` |
| Schema | `alembic downgrade <revision>` with the production settings, after reading that migration's downgrade. Roll the code back first if the new code needs the new schema. |
| Frontend | Promote the previous production deployment in Vercel |
| Desktop release | Repoint `desktop/latest.json` (above) |
| Published ledger rows | Never deleted. Fix with a ledger correction row. |

### Relay and backfill

The cloud device publishes only after an admin's first backfill. **Production's backfill ran on
2026-12-06:** 59 rows published (18 item rows, 26 events, 15 opening balances), 0 failed,
0 sandbox rows. A second run published 0, and the relay holds 59 `ledger_rows` from the cloud
device. A fresh phone on the live `/ledger/` showed 18 items tracked, 17 on a shelf. From then
on, each cloud write is delivered before the next relay pull.

To run it again (it is idempotent), as a cloud admin:
`POST /api/v1/ledger/cloud/backfill`, or from a shell with the production settings
`cd backend && PYTHONPATH=. python scripts/ledger_backfill.py backfill`. Check with
`GET /api/v1/ledger/cloud/status` or `scripts/ledger_backfill.py status`: `pending` and `stuck`
should be 0. A second backfill publishes nothing. To stop publishing, set
`LEDGER_PUBLISH_ON_PULL=false` and revoke the cloud device. Full steps:
[`docs/LEDGER_CLOUD_BRIDGE.md`](docs/LEDGER_CLOUD_BRIDGE.md).

### Revoking a device

- From the device: **Sync > Disconnect** revokes its own token and forgets it.
- From anywhere: `DELETE /api/v1/ledger/devices/<device_id>` as the device's owner or an admin.
  The token stops working at once. Its rows stay in the relay. There is no revoke button in the
  web app yet.

### Backups

- **Cloud database:** Supabase's managed backups. Take a `pg_dump` before a risky migration. No
  backup job lives in this repository.
- **Ledgers:** each device's `data/` folder is the record. The OneDrive folder and the relay hold
  copies of every device's rows. Back up `data/` with the computer, and keep `config.ini` with
  it: it holds the device id.
- **Releases:** versioned objects in GCS are immutable and cached for a year.

---

## 9. Acceptance status, known limitations, roadmap

### Acceptance against Dr. Jones's tests

Tests 1 to 8 are from the Lab Self-Hosting Manual §7; 9 to 11 are the inventory team's. Detail
and evidence: [`ledger/ACCEPTANCE.md`](ledger/ACCEPTANCE.md).

| # | Test | Software | Hardware or witness |
|---|---|---|---|
| 1 | Zip test: fresh laptop, no Python, under 5 min | Exe built and e2e-tested in Windows CI; desktop release v1.0.0 published | Not yet run on a fresh laptop |
| 2 | Cable test: everything works offline | Proven: e2e aborts every external request | Not witnessed with the cable pulled |
| 3 | Real input: physical barcode and RFID read | Wedge path proven by typing | No physical scanner or reader used yet |
| 4 | Two-laptop sync and conflict queue | Proven: three hosts on one folder; phones through the relay | Not on two laptops and OneDrive |
| 5 | Bootstrap from a checkpoint | Proven | Not needed |
| 6 | Honesty: no fabricated data | Met: no seeded data; unknowns shown as unknown | Met |
| 7 | Correction with the PIN | Proven; original row untouched | Not needed |
| 8 | Secrets: `gitleaks` clean | Pattern scan of tree and history clean | `gitleaks` itself not yet run |
| 9 | Wedge test: shelf then item, status within 1 s | Proven by typing | No physical scanner |
| 10 | Join test: GTIN and EPC, one history | Proven against fixtures | No real RFID team ledger yet |
| 11 | Conflict test resolved with the PIN | Proven | Not on two laptops |

### Known limitations

- **Shelf mapping needs a ruling.** The cloud's shelves (`A1` …) and the printed ledger places
  (`LOC-ZONE-*`, `LOC-BACK-A1` … `G6`) were labelled separately. Without a ruling in
  `ledger_location_map`, a cloud shelf publishes as `LOC-<code>`. A ruling applies only to rows
  published after it. Rows already in the relay change only through correction rows.
- **Placeholder labels.** The real cloud items carry 22-hex `E280…` values, not GTINs and not
  valid EPCs. They work as serial numbers; the lab should relabel.
- **SGTIN-96 encoder bug in the cloud.** It packs a 30-bit company prefix under partition 5, so a
  standard decoder reads the wrong GTIN. The publisher withholds cloud-made EPCs from `epc`. The
  ownership of GS1 prefix `0024204115` is also unconfirmed.
- **Cycle count does not mark missing.** `CMD-DONE` ends the count but writes no `missing` rows.
  The baseline does.
- **No permanent-tag (relabel) flow** for moving an item from a temporary `T-` label to its final
  tag.
- **Item ids.** The ledger mints `ITM-NNNN`; the cloud and the baseline use device-qualified ids.
  An `id-collision` is queued but cannot be resolved yet (open question 5 for Dr. Jones).
- **No code signing.** Windows SmartScreen and macOS Gatekeeper ask once.
- **Platforms.** macOS builds are Apple Silicon only. No Intel Mac, Linux or ChromeOS desktop
  build. The portable exe unpacks about 250 MB on each start, and the desktop zip is about
  110 MB, which does not fit the manual's "email a zip". The PyInstaller host zip
  (about 21 MB) is built in CI but not published.
- **No physical-device evidence yet.** No physical phone, USB scanner, R700, MC3300R or
  Python-less laptop has been used.
- **Energy is not shown in the ledger.** The host pulls `energy_*` files; there is no Energy view.
- **One-way bridge.** Ledger scans do not move cloud stock. An item on several shelves shows one
  (the latest placement).
- **Phones** cannot resolve conflicts (no PIN on a phone) and cannot restore their own rows from
  the relay after IndexedDB is wiped.
- **Desktop cloud token** sits in plain text in `config.ini` (revocable, own rows only).
- **Corrections** are not yet drawn with strikethrough in the event log.
- **Open contract rulings:** command mode lasts 5 idle minutes (the printed sheet) against 60 s
  in the team instructions; `amend` encoding; manifest `last_seq`; checkpoint file names carry
  seconds. See [`docs/QUESTIONS_FOR_DR_JONES_2026-08.md`](docs/QUESTIONS_FOR_DR_JONES_2026-08.md).
- **RP902 bridge.** `tools/rfid_bridge.py` received binary frames, not tag codes, on the lab's
  reader. The working route is in the lab's RFID repository.

### Roadmap

1. Lab rulings on the shelf mapping (`ledger_location_map`).
2. A witnessed hardware session: USB scanner, R700, MC3300R export, a Python-less Windows
   laptop, two laptops on OneDrive, a physical phone.
3. Cycle-count missing marking and the relabel flow, with golden fixtures shared with the
   baseline.
4. A correct SGTIN-96 encoder with test vectors shared with `ledger/core/epc.ts`; relabel the
   real items.
5. Energy view in the ledger with quality badges and NO DATA states.
6. Code signing for Windows and macOS; an Intel macOS build.
7. Plan Phase 6: Dr. Jones's baseline restyled to match, once the integration branch can be
   pushed to `sear-labs/raid-ledger-baseline`.

Plan and phases: [`docs/PLAN_UNIFIED_APP_2026-12.md`](docs/PLAN_UNIFIED_APP_2026-12.md).

---

## 10. Contributing, licence, ownership

### Contributing

1. Branch from `main`: `feat/…`, `fix/…`, `docs/…`, `ci/…`, `chore/…`.
2. Commit with [Conventional Commits](https://www.conventionalcommits.org/) and a scope where it
   helps: `feat(ledger): …`, `fix(release): …`, `docs: …`.
3. Open a PR against `main`. Do not merge your own PR without a review.

PR checklist:

- [ ] CI green (`All checks passed`, plus `ledger` and `desktop` when they run).
- [ ] Tests added or updated; UI changes keep the UX and axe checks green.
- [ ] Ledger CSV columns unchanged, or Dr. Jones's sign-off is linked.
- [ ] Migrations are additive or the downgrade is tested; the docstring says what it does.
- [ ] No secrets, real `.env`, or undisclosed seeded data.
- [ ] Docs updated (this file, the subsystem README, `ledger/ACCEPTANCE.md` if a test's position
      changed). Never claim an unverified result.

### Licence

- **This repository** (`YashJoshi2109/Inventory`): MIT. The root [`LICENSE`](LICENSE) and
  [`ledger/LICENSE`](ledger/LICENSE) are the MIT licence, copyright Erick C. Jones Jr.
- **The lab's copy** (`sear-labs/lab-inventory-system`): not licensed yet. Dr. Jones withdrew
  the MIT licence there pending a decision on commercial use.

The vendored fonts in `packages/ui/fonts/` keep their own SIL Open Font Licence.

### Ownership

| Role | Who |
|---|---|
| Lab | SEAR / RAID Lab, Industrial, Manufacturing and Systems Engineering, The University of Texas at Arlington |
| Principal investigator | Dr. Erick C. Jones Jr. |
| Maintainer | Yash Joshi |
| Related repositories | `sear-labs/raid-ledger-baseline` (Dr. Jones's Python baseline: RFID reader ledger, energy), `sear-labs/lab-inventory-system` (the lab's copy of this repository) |

Questions and issues: open a GitHub issue on this repository.
