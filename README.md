# SEAR Lab Inventory

Inventory tracking for the SEAR / RAID Lab at UTA. One scan workflow runs in three places: a
desktop program on lab computers, an installable phone app, and the cloud web app. The desktop
program and the phone app work with no network. Every device appends its own rows to an
append-only ledger and computes "where is everything" from all the rows it has. Devices converge
through a shared OneDrive folder and a cloud relay. The cloud app is itself a ledger device: it
publishes its items, movements and per-shelf balances to the relay, and an ingester can apply
other devices' rows to its database exactly once. That second direction sits behind an admin
switch and is **off in production**. The design follows Dr. Erick C. Jones Jr.'s Lab
Self-Hosting Manual: CSV ledgers are the record, status is derived, and no data is shown that
was not measured.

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
| Turn two-way sync on or off | Admin switch in the top bar: Off, Dry run, On. `LEDGER_INGEST_ENABLED=force-off` overrides it. | [Enabling two-way sync](#enabling-two-way-sync) |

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
    R700["Fixed RFID reader<br/>R700, LLRP"]
    HH["Handheld bridge<br/>RP902, MC3300R"]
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
    OUTBOX["Outbox publisher<br/>items, events, stock rows"]
    INGEST["Ingester<br/>device rows into Postgres"]
    SWITCH{{"Admin switch<br/>Off, Dry run, On"}}
    GCS[("GCS downloads bucket")]
  end
  subgraph SUPA["Supabase"]
    PG[("PostgreSQL")]
  end
  HUB["Energy hub<br/>lab-energy-monitoring"]
  GHA["GitHub Actions"]

  USB --> DESK
  R700 -. "LLRP, off unless configured" .-> DESK
  HH -. "POST 127.0.0.1, off by default" .-> DESK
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
  RELAY -- "device rows" --> INGEST
  SWITCH -. "gates" .-> INGEST
  INGEST -- "events, stock, review list" --> PG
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
| Desktop program (`desktop/`) | Electron on Windows and macOS | Its own `items_<device>.csv` and `log_<device>.csv`, `config.ini` with the admin PIN hash; the raw RFID archive `data/raw_rfid/` and `data/rfid_outbox.jsonl` |
| Phone app (`ledger/`, PWA build) | Browser on iOS and Android | Its own rows in IndexedDB |
| Offline host (`ledger/host/`) | `host.py` or a PyInstaller exe, port 5001 | Same files as the desktop program; built in CI, not released |
| Cloud web app (`frontend/`) | Vercel | Nothing; reads and writes through the API |
| Backend (`backend/`) | Cloud Run `inventory-backend` | Accounts, quantity inventory, the relay tables, the cloud device's ledger rows |
| PostgreSQL | Supabase | All cloud tables; migrations run at container start |
| Ledger relay (`backend/app/api/v1/ledger_relay.py`) | Inside the backend | A mirror of every device's rows; computes no status |
| Outbox publisher (`backend/app/services/ledger_publisher.py`) | Inside the backend, before each relay pull | The cloud device `INV-372879`'s rows: items, events, opening balances, per-shelf stock rows |
| Ingester (`backend/app/services/ledger_ingest.py`, decisions in `ledger_mapping.py`) | Inside the backend, after each push and before each pull, when the switch allows | `ledger_ingest` (one outcome per device row), `ledger_review`, `ledger_reversals`; applied rows become `inventory_events` with `source='ledger'` |
| Admin switch (`ledger_settings.ingest_mode`) | Top bar of the cloud web app, admins only | `off`, `dry_run` or `on`; audited. `LEDGER_INGEST_ENABLED=force-off` overrides it |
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
  `disputed` ([RFID movement detection](#36-rfid-movement-detection)).
- The status algorithm is version 3 (`+status.3` in the manifest's `program_version`): a cycle
  count's `missing` command row makes an item `unknown`, labelled "missing from <place> (cycle
  count)". Every other `command` row, the cloud's `stock` rows included, moves nothing.
- Every row shape the ledger writes is listed in
  [`ledger/docs/ROW_SHAPES.md`](ledger/docs/ROW_SHAPES.md).

### 3.2 Data ownership

| Data | Written by | Read by |
|---|---|---|
| A device's `items_*.csv` and `log_*.csv` | That device only | Every device, through the folder or the relay |
| `manifest.csv`, `reconciled/` checkpoints | Each device (manifest rows); an admin with the PIN (checkpoints) | New and stale installs, to bootstrap |
| RFID observation rows, energy rows | Dr. Jones's reader and energy programs | The ledger (RFID). Energy rows are pulled but not yet shown. |
| `ledger_rows` (relay) | Each registered device, own rows only | Every device, by cursor |
| Cloud device `INV-372879` rows, stock rows included | The backend's outbox publisher | Phones and desktops |
| Accounts, items, locations, stock, `inventory_events` | Cloud web app users through the API; the ingester, when the switch is On | The cloud web app |
| `ledger_location_map` | A cloud admin, on the cloud app's **Ledger** page | The outbox publisher and the ingester |
| `ledger_settings` (the switch) | A cloud admin, top bar or `PUT /api/v1/ledger/cloud/ingest` | The ingester |
| `ledger_ingest`, `ledger_review`, `ledger_reversals` | The ingester; review resolutions by a cloud admin | The **Ledger** page |
| Raw RFID reads (`data/raw_rfid/`) | The desktop program's reader hub | Nobody else: never synced (manual §2.4) |

The cloud tracks quantities; the ledger tracks whereabouts. Since migration 018 the cloud
publishes its quantities per shelf as stock rows, and, with the switch On, device scans move
cloud stock. With the switch Off (production today) device rows are stored and shown but
Postgres is untouched.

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

**Stock rows (migration 018).** A trigger on `stock_levels` owes the relay one stock row per
changed item, whatever wrote the change (an event, an import, a direct edit). The row states the
whole balance, never a delta, so a lost or repeated row cannot drift a count:

| Column | Value |
|---|---|
| `event_type`, `command_context` | `command`, `stock`; the status algorithm skips command rows, here and in the Python reference |
| `value` | The item's ledger id |
| `notes` | `on_hand=LOC-A1:3\|LOC-B2:1; total=4; unit=pcs`, every shelf with a non-zero balance |
| `user` | `cloud-app` |

Devices believe stock rows from the cloud device only (`ledger/core/stock.ts`) and show
"3 × LOC-F1" beside the derived status, or "not counted". After 018 was deployed, the balances
of production's 18 real items were published and the re-sync check reported `in_sync: true` with
0 differences (recorded by the maintainer on 2026-12-07; not re-checked by CI).

Mapping, the opening balances, and the rollout steps: [`docs/LEDGER_CLOUD_BRIDGE.md`](docs/LEDGER_CLOUD_BRIDGE.md).

### 3.5 Two-way sync: ledger rows into Postgres

The ingester applies rows that phones and desktops pushed to the relay to the cloud's
Postgres. It follows the same rules as every device: every writer is a device that appends its
own rows, Postgres is one device's view and not the system of record, conflicts are queued and
never settled by picking a winner, and corrections are new rows.

**The switch.** `ledger_settings.ingest_mode` is set by an admin from the top bar (the More
sheet on a phone-sized screen) or `PUT /api/v1/ledger/cloud/ingest`, and written to
`audit_logs`. Managers and viewers do not see it and get 403 from the API.
`LEDGER_INGEST_ENABLED` is the default until an admin first sets the switch; its value
`force-off` keeps ingest off whatever the switch says. **Production: Off.**

```mermaid
sequenceDiagram
  autonumber
  participant Dev as Phone or desktop
  participant Relay as Cloud relay
  participant Ing as Ingester
  participant PG as PostgreSQL
  participant Adm as Cloud admin
  Dev->>Relay: POST /ledger/rows (own rows, ldt_ token)
  Relay->>PG: INSERT ledger_rows, commit
  Relay->>Ing: Run after the push commits, own transaction
  Ing->>PG: Read ledger_settings.ingest_mode
  alt Off, or LEDGER_INGEST_ENABLED=force-off
    Note over Ing,PG: Rows stay stored and visible on the Ledger page. Postgres untouched.
  else Dry run
    Ing->>PG: SAVEPOINT, classify and plan every waiting row
    Ing->>PG: Record "would apply N, hold M", then ROLLBACK TO SAVEPOINT
  else On
    Ing->>PG: pg_try_advisory_xact_lock, skip if another run holds it
    loop Each new device row, one savepoint per row
      Ing->>PG: Skip if ledger_ingest already holds its event_id
      Ing->>PG: Lock the item's stock_levels FOR UPDATE
      alt Decidable and no rival inside 10 s
        Ing->>PG: INSERT inventory_events (device envelope, source=ledger)
        Ing->>PG: Update stock_levels, record outcome applied
        PG->>PG: Stock trigger owes one stock row (ledger.ingesting=on, no echo)
      else Conflict, unknown item or shelf, or ambiguous
        Ing->>PG: INSERT ledger_review, record outcome held
      end
    end
  end
  Dev->>Relay: GET /ledger/rows?since=cursor
  Relay->>Ing: Apply anything not yet applied (On only)
  Relay->>PG: Deliver the outbox, then read rows
  Relay-->>Dev: Rows, including the cloud's new stock row
  Adm->>PG: Resolve a review: keep one event
  PG->>PG: Cloud void rows for the others, undo newest first, all or nothing
  Relay-->>Dev: Void rows on the next pull, every device converges
```

**Exactly once.** Each applied event carries the device row's own `event_id`, `device_id` and
`seq` (the migration 013 envelope), and `inventory_events.event_id` is unique, so a row cannot
be applied twice however often it is pushed or ingested. `ledger_ingest` records every row's
outcome under the same id. `ledger_reversals` marks each undone row once, so a second void or a
resolution cannot undo it again. A row that raises is held with its cause and the rest go on; a
transient database error (deadlock, serialization failure, timeout, lost connection) rolls the
run back for the next run to retry.

**No echo.** The ingester writes with `ledger.ingesting = on`, and the outbox triggers enqueue
nothing while it is set. The event trigger also skips any event whose `source` starts with
`ledger` or whose envelope another device minted, and the cloud never publishes an `add` for an
item with `items.ledger_origin` set. Only the resulting stock row is published.

**Mapping, in short.** A scan counts 1 unit unless its notes carry `qty=N` (at most 10 000).

| Device row | Cloud | Held as, otherwise |
|---|---|---|
| `place` on L | Nothing if already on L; `STOCK_IN` if no stock; `TRANSFER` from the one shelf holding it | `ambiguous_shelf` when several shelves hold it |
| `count` on L | `CYCLE_COUNT`, balances unchanged | `count_mismatch` when none on L |
| `checkout` | `STOCK_OUT` from the one shelf, borrower = the row's user | `insufficient_stock`, `ambiguous_shelf` |
| `return` | `STOCK_IN` of the units still out on an open loan | `no_shelf`: a return never invents stock |
| `missing` verdict | Never applied by itself | `missing` |
| `correction void` / `amend` | Undo or restore under the void's id / one `TRANSFER` | `reversal_blocked` when the units moved on |
| Item `add` | New cloud item with `ledger_item_id`, `ledger_origin` and its labels | `id_collision`, `possible_duplicate` |
| Item `revise` / `retire` by the device that registered it | Rename, recategorise, add labels; deactivate | `retired_item` for a restore |
| Item `revise` / `retire` of anyone else's item | Nothing | `foreign_item`: the cloud cannot see the device's PIN |
| Observations, audit-only commands | Nothing (`skipped`) | |
| A device's own `stock` row, any other command | Nothing | `unsupported` |
| Unknown item or shelf, sandbox item | Nothing, retried each run | `unknown_item`, `unknown_location` |
| Dated more than 5 minutes ahead | Nothing until its time | `future_dated` |

**Conflicts and the review list.** The ambiguity window of the status algorithm (opposing
claims on one item within 10 s) is ported rule for rule; a cloud write counts as a claim. The
row is held and an already-applied rival joins the same review. An admin resolves it on the
**Ledger** page or with `POST /api/v1/ledger/cloud/review/{id}/resolve`: the cloud appends a
`correction void` row for every other event, undoes them newest first, and applies the kept one.
If any undo is impossible the whole resolution is refused. Other reviews can be retried, left
unapplied, or dismissed with a void that every device sees. Full table and rules:
[`docs/LEDGER_CLOUD_BRIDGE.md`](docs/LEDGER_CLOUD_BRIDGE.md#two-way-sync-ledger-rows-into-postgres-migration-018).

**Re-sync check.** `GET /api/v1/ledger/cloud/resync-check` (admin; the **Ledger** page;
`scripts/ledger_backfill.py resync`) compares every real cloud item with what a device that
pulled the whole relay derives, and lists every difference.

### 3.6 RFID movement detection

The engine is `ledger/core/rfid.ts`, a port of the reference's `reader_pipeline.py` held to it
by `npm run crossvalidate` (10 window scripts, 17 observations, 0 disagreements). Tuning lives in
`config.ini` `[tuning]` and can be changed by an admin; the defaults are below. An observation
is written only when a tag appears, moves or is lost, never once per window.

```mermaid
flowchart LR
  RAW["Raw reads<br/>EPC, antenna, RSSI, time"] --> ARCH[("data/raw_rfid/<br/>every read, never synced")]
  RAW --> WIN["3 s windows<br/>per EPC and antenna"]
  WIN --> SCORE["C = 0.1 x RC + 1.5 x (RSSI_avg + 90)<br/>below 10 points ignored"]
  SCORE --> ARB["Highest C wins<br/>the window for the tag"]
  ARB --> HYS{"New zone wins 3<br/>consecutive windows<br/>by more than 15%?"}
  HYS -- "no" --> HOLD["Stay in the current zone,<br/>nothing written"]
  HYS -- "yes" --> OBS["observation row<br/>appeared or moved,<br/>confidence = C / 140, capped at 1"]
  ARB -. "silent for 30 s" .-> LOST["observation row<br/>lost, blank zone"]
  OBS --> LOG["log_DEVICE.csv, synced"]
  LOST --> LOG
  LOG --> BLEND{"Status blend<br/>with barcode facts"}
  BLEND -- "barcode place in the same zone" --> HIGH["newer fact shown,<br/>confidence high"]
  BLEND -- "contradicts a place or checkout" --> DISP["newer one shown,<br/>disputed, pair queued"]
  BLEND -- "no barcode fact" --> ZONE["in-zone-ZONE,<br/>confidence medium"]
  BLEND -- "lost after the last barcode fact" --> UNK["unknown, not detected"]
```

| Input | Build | Notes |
|---|---|---|
| Impinj ItemTest export, Zebra MC3300R summary | Every build (desktop, offline host, phone) | Problems reported by line number; replayed on the file's own clock; an operator is required |
| Local push endpoint for handheld bridges (`POST /api/read`, `/api/scan`) | Desktop only, **off by default** | Binds 127.0.0.1, port 5002; refuses a foreign Host or any browser Origin; per-install key; at most 1 MiB and 5000 reads per request; refuses a read without an RSSI |
| LLRP client for a fixed reader (R700) | Desktop only, off unless `llrp_host` is set | A minimal subset over `node:net` (`desktop/src/llrp/`), tested against a simulated R700 only |

The **Movement** view (under Status) shows READER OFFLINE unless a source delivered input in the
last 10 s, tags per zone, recent moves, lost tags, the live window, the import, and the admin
RFID settings. None of these thresholds have been checked on the lab's antennas yet.

### 3.7 Security model

| Layer | Control |
|---|---|
| Cloud accounts | JWT access and refresh tokens, passkeys (WebAuthn), email OTP; roles Admin, Manager, Viewer ([Admin roles](#admin-roles)) |
| Two-way sync | Every `/api/v1/ledger/cloud/*` route (switch, runs, review list, re-sync check, backfill, shelf mapping) needs the Admin role; others get 403. Switch changes, runs, retries and resolutions are written to `audit_logs`. A client `source` starting with `ledger` is refused (422). |
| Desktop push endpoint | Off by default; binds 127.0.0.1 only; refuses a foreign Host header (DNS rebinding) and any browser Origin; per-install key compared in constant time; 1 MiB and 5000 reads per request |
| Relay devices | `ldt_` token per device (256 random bits), issued once to a signed-in user, stored as SHA-256 only. A token can push only its own device's rows. Owner or admin can revoke it. `SBX-` (sandbox) device ids are refused. |
| Relay limits | 1 MiB and 2000 rows per push; 60 pushes and 120 reads per device per minute; 10 registrations per user per hour; 300 requests per IP per minute overall |
| Admin PIN | Salted PBKDF2 hash in `config.ini`; five free attempts, then 30 s waits; checked in the desktop's main process or by the host, so a page reload cannot reset the count. Gates revise, retire, restore, relabel, RFID settings, void, amend, conflict resolution and checkpoints. A PIN protects against accidents, not against someone with file access (manual §4). |
| Desktop process | `contextIsolation` and `sandbox` on, `nodeIntegration` off; strict CSP (`default-src 'none'`); every non-`app://` request from the window is cancelled; Electron fuses `RunAsNode` and `NODE_OPTIONS` off; all permission requests denied |
| Desktop network | Off by default. With cloud sync on, the main process talks to one configured https origin only, no redirects. The device token stays in the main process. |
| Honest data | No seeded or simulated data in the ledger. Reserved demo identifiers are forced to category `demo`. Unknown or unread values are shown as unknown, never as 0. Sandbox data never reaches the relay. |
| Secrets | Never in the repo, the release files or the ledgers. CI and deploy read them from GitHub secrets and environments. |

### 3.8 Offline behaviour

| Client | With no network |
|---|---|
| Desktop program | Everything works: scan, status, conflict queue, corrections, labels, item register, edit, retire, restore and relabel, cycle counts, RFID imports and live readers. Folder sync resumes when the folder is reachable. "Last synced" shows the last successful sync. |
| Phone app | Opens from the service worker cache, scans with the camera, registers items, runs cycle counts and RFID imports, writes to IndexedDB. Makes no request while offline. Syncs when the network returns. |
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

`CMD-CYCLE-COUNT` without a place scan first is refused.

### Cycle count

```mermaid
flowchart TD
  P["Scan the place LOC-..."] --> C["Scan CMD-CYCLE-COUNT<br/>command row cycle-count"]
  C --> S["Scan everything on the place<br/>each scan: command_context count"]
  S --> D["Scan CMD-DONE"]
  D --> SUM["Summary: counted, and items whose<br/>status was this place but were not scanned"]
  SUM --> ACC{"Accept the summary?"}
  ACC -- "yes, at the keyboard" --> MISS["One command row missing per unseen item,<br/>then command row done: n counted, m missing"]
  ACC -- "no" --> BACK["Keep counting; nothing written yet"]
  BACK --> S
  D -. "from a handheld" .-> MISS
  MISS --> ST["Status: unknown,<br/>missing from place (cycle count)"]
  S -. "no scan for 30 minutes" .-> END["Count ends, no verdict written"]
```

A `missing` verdict never removes cloud stock by itself: the ingester holds it for a person
(`missing` on the review list).

### Item register, edit, retire, restore, relabel

All offline, all appended rows ([`ledger/docs/ROW_SHAPES.md`](ledger/docs/ROW_SHAPES.md)).
Register needs no PIN; every change after that needs the admin PIN, so it is made on a laptop.
A phone shows a note instead of the admin forms.

```mermaid
flowchart TD
  NEW["Unknown code scanned,<br/>or Items: Register"] --> FORM["Description, category from the catalog list,<br/>GTIN (check digit verified), serial, EPC (decoded preview),<br/>optional photo on a phone"]
  FORM --> CHK{"Identifier already<br/>on another item?"}
  CHK -- "yes" --> REF["Refused, names the holder"]
  CHK -- "no" --> ADD["items row add<br/>item_id ITM-install-NNNN"]
  ADD --> PAGE["Item page: identifiers as symbols,<br/>where it is, whole history"]
  PAGE --> PIN{"Admin PIN<br/>on a laptop"}
  PIN -- "Edit" --> REV["items row revise, every field"]
  PIN -- "Retire with a reason" --> RET["items row retire<br/>+ command row retire with the reason"]
  RET --> RES["Restore: items row revise<br/>+ command row restore with the reason"]
  PIN -- "Relabel T- label to EPC or GTIN" --> REL["items row revise with the new code,<br/>old T- serial kept<br/>+ command row relabel: from, to"]
  PIN -- "wrong or locked" --> WAIT["Own message: wrong, locked with seconds to wait, or not set"]
```

`ITM-<install>-NNNN` is the shape the cloud's migration 014 and the baseline's
`format_item_id` mint, so two devices working offline never mint the same id. Rows written
before this change keep their `ITM-NNNN` ids. An identifier names one item for the life of the
ledger: it is never given to another item, even after a relabel or a retire.

With two-way sync On, the cloud creates an item a device registered (`items.ledger_origin` set)
and accepts revise and retire only from that same device. A restore of a retired item, and any
change to an item the cloud or another device created, waits on the review list.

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

### Cloud database (PostgreSQL, Alembic head `018_ledger_two_way`)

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
  ledger_rows ||--o| ledger_ingest : "outcome of"
  ledger_review ||--o{ ledger_ingest : holds
  items ||--o{ ledger_review : "about"
  items ||--o{ ledger_ingest : "about"
  users ||--o{ ledger_settings : changes
  inventory_events ||--o| ledger_reversals : "undone by"
  items {
    int id PK
    string sku UK
    string ledger_item_id UK
    string ledger_origin "018, device that registered it"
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
  ledger_settings {
    string key PK "ingest_mode, cursors, last run"
    text value
    int changed_by FK
    datetime changed_at
  }
  ledger_review {
    int id PK
    string kind "conflict, unknown_item, missing ..."
    string status "open, resolved, dismissed"
    int item_id FK
    text event_ids
    text detail
    int resolved_by FK
    text resolution
  }
  ledger_ingest {
    string event_id PK "the device row's id"
    bigint relay_id
    string device_id
    string outcome "applied, noop, held, skipped, reversed, voided"
    text reason
    int item_id FK
    string pg_event_id
    int review_id FK
    string target_event_id
    string returns_event_id
    decimal quantity
  }
  ledger_reversals {
    string target_event_id PK
    string reversal_event_id
  }
```

`ledger_outbox` references its source row by `source` and `source_id` (item, event, opening
balance or stock snapshot), not by foreign key. Migration 018 adds four tables
(`ledger_settings`, `ledger_review`, `ledger_ingest`, `ledger_reversals`), the nullable
`items.ledger_origin`, a trigger on `stock_levels` that owes a stock row per changed item, a
trigger on `categories` (a rename revises each real item in it), new outbox trigger bodies that
enqueue nothing while `ledger.ingesting = on`, and indexes for the ingester's lookups. No existing
row changes. `ledger_ingest` and `ledger_reversals` refer to rows by `event_id`, not by foreign key. `inventory_events` carries the ledger envelope (`event_id`, `device_id`,
`seq`) since migration 013, and `items.ledger_item_id` (`ITM-<install>-NNNN`) since 014.

Migration chain: `001` → `de43eb1fd68f` (chat) → `003` … `009` → `f82f8485b034` (010) →
`011` … `016_barcode_qr_image` → `017_ledger_outbox` → `018_ledger_two_way`. There is no `002`.
Migrations 015, 017 and 018 are additive. 018 runs with `lock_timeout = 5s` and
`statement_timeout = 60s`, so a held lock fails the deploy instead of stalling requests; its
downgrade to `017_ledger_outbox` refuses while a resolution's void row is unpublished.

### Ledger CSV schemas (manual §2, the cross-team contract)

Changing a column needs Dr. Jones's sign-off. Locally the files sit flat in `data/`; in the
sync folder they sit under `items/` and `logs/`.

**Item master, `items_<device_id>.csv`.** Latest row per `item_id` wins.

| Column | Meaning |
|---|---|
| `event_id` | `device_id-seq` |
| `item_id` | `ITM-<install>-NNNN`, minted by the ledger, the cloud and the baseline alike; older ledger rows keep `ITM-NNNN` |
| `action` | `add`, `revise` or `retire`; revise and retire (and so edit, restore and relabel) need the admin PIN |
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
| `location_context`, `command_context` | Armed place; `place`, `checkout`, `return`, `count`, `void`, `amend`; on `command` rows also `cycle-count`, `done`, `missing`, `retire`, `restore`, `relabel`, `antenna_map`, and `stock` (cloud device only) |
| `reader_id`, `antenna_id`, `avg_rssi_dbm`, `read_count`, `window_start_utc`, `window_end_utc`, `confidence` | RFID observation fields; also kept on handheld scan rows; blank for keyboard barcode rows. An observation's `datetime_utc` is its `window_end_utc` |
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
backend/            FastAPI service, Alembic migrations, the ledger relay, outbox publisher and ingester
  app/api/v1/       Routers: auth, passkeys, items, locations, barcodes, scans, transactions,
                    imports, dashboard, energy, energy_hub, energy_influx, rfid, ai, chat,
                    sandbox, users, ledger_relay, ledger_sync (two-way switch, review, re-sync)
  app/services/     ledger_publisher, ledger_mapping (pure decisions), ledger_ingest, ledger_view
  migrations/       Alembic revisions 001 to 018_ledger_two_way
  scripts/          ledger_backfill.py (backfill, status, resync, dry-run) and e2e fixtures
  tests/            pytest; relay, envelope and publisher tests need PostgreSQL
frontend/           Cloud web app (React, Vite); /download page; Ledger activity page
ledger/             Offline ledger: one engine and one UI for the host, desktop and phone
  core/             Pure domain: status replay, GS1 and EPC decode, merge, sync planning, labels,
                    items (ids, relabel), cycleCount, rfid (window engine), rfidImport, stock, history
  docs/             ROW_SHAPES.md (every row shape written), MOBILE_PWA.md, the directive
  store/ service/   IndexedDB and in-memory stores; LedgerService and CloudSync
  app/              React UI (name gate, Scan, Status with Movement, Items, Log, Health, Sync)
  bridge/ node/     Host, desktop and folder-sync transports
  host/             host.py, the stdlib-only Python host that PyInstaller packages
  pwa/ e2e-pwa/     Phone build (manifest, service worker) and its Playwright tests
  e2e/ fixtures/    Offline e2e; golden fixtures and the vendored Python reference
desktop/            Electron shell around ledger/dist; packaging, update notice, RELEASING.md
  src/reader/       RFID hub: push endpoint, raw archive, observation outbox, [reader] settings
  src/llrp/         Minimal LLRP client for the R700 and the simulated reader its tests use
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
| `LEDGER_INGEST_ENABLED` | Backend | Two-way sync default until an admin sets the switch: `false` (default), `dry_run`, `true`; `force-off` overrides the switch |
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
| `config.ini` `[reader]`, `[antenna_zones]`, `[tuning]` | Desktop install | Reader id, push endpoint (`push_enabled = false`, `push_port = 5002`, `push_key`), `llrp_host`/`llrp_port` (5084), antenna-to-zone map, RFID tuning |

### CI/CD

| Workflow | Trigger | What it does |
|---|---|---|
| [`ci.yml`](.github/workflows/ci.yml) | PR to `main`; push to `main` or `develop` | Backend import smoke test, ruff and mypy (non-blocking); every migration on PostgreSQL, downgrade to 012 and back up, all pytest including the relay; frontend typecheck, unit tests, lint, build, the `/download` e2e and the two-way switch e2e (`test:e2e:sync`); ledger tests, build, bundle audit and offline e2e; phone app e2e against a real backend. `All checks passed` gates on every job. |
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
| `backend/` | `pytest tests/test_ledger_mapping.py tests/test_ledger_ingest.py` | Two-way sync: each mapping row, exactly once, no echo, the switch (admin only, force-off wins, audited), conflicts held and resolved, void chains against the corrections rule, real two-session races, concurrent ingests, every cloud write path, the re-sync check, and a random-sequence property test (no drift, never negative; 150 seeds passed, 12 by default, `LEDGER_PROPERTY_SEEDS` raises it). Needs PostgreSQL. |
| `backend/` | `alembic upgrade head`, `alembic downgrade 012_backfill_item_barcodes`, `alembic upgrade head` | The chain applies from empty and is reversible |
| `frontend/` | `npm test`, `npm run lint`, `npm run build`, `npm run test:e2e:download` | Unit tests, zero-warning lint, typecheck, and the `/download` page with axe in light and dark |
| `frontend/` | `npm run test:e2e:sync` | The admin switch: confirmation before On, keyboard radio group, hidden from managers and viewers with no request sent, the phone More sheet, the review list, axe in light and dark |
| `ledger/` | `npm test`, `npm run typecheck` | Engine, store conformance, service, acceptance tests 4, 5, 7 and 11 on real files, 100k-event performance; item CRUD and relabel rows, cycle-count missing, the RFID engine (hysteresis, lost after the dwell, 1M raw reads in 328 ms when measured for PR #33), the ItemTest and Zebra parsers, stock rows |
| `ledger/` | `python3 -m unittest discover -s host` | The stdlib host |
| `ledger/` | `npm run crossvalidate` | Agreement with Dr. Jones's Python reference, field by field: golden status scenarios and 10 RFID window scripts |
| `ledger/` | `npm run test:e2e` | The offline host with every external request aborted, plus the UX checks; create, edit, retire, restore, relabel, cycle count and an ItemTest import, each checked in the CSV on disk |
| `ledger/` | `npm run build:pwa && npm run test:e2e:pwa` | Install, airplane-mode reload, four screen sizes, two phones converging through a real relay; offline CRUD (`offline-crud.spec.ts`); two-way sync against a real backend (`twoway.spec.ts`: an offline move and registration applied in the cloud, a cloud stock-out reaching the phone, two devices conflicting, held, resolved, converged) |
| `desktop/` | `npm test`, `npm run test:e2e`, `npm run test:e2e:cloud` | Cloud and update clients; LLRP over real TCP against a simulated R700; push endpoint refusals; the packaged program via Playwright `_electron` (`reader.spec.ts`: push endpoint to observation rows, raw archive, no port open by default); cloud sync against a local backend |

UX rules are tests, not guidance (`ledger/e2e/ux.spec.ts`). Every e2e time limit comes from one
file, [`ledger/e2e/budgets.ts`](ledger/e2e/budgets.ts): requirements (never scaled) and
allowances for the machine (host start, settle, axe), which are 3× on Windows CI. Each spec waits
for `appReady()`, the `data-app-ready` marker the app sets on `<html>` once the first real screen
has committed, so no audit runs on the loading screen.

| Rule | Check |
|---|---|
| Doherty | Every scan paints its first feedback ("Recording…") in under 400 ms, measured in the page with User Timing marks; the recorded outcome within 1 s (`scanOutcomeMs`) |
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
   restored copy of production first (as done for `017` and `018`, see
   [`docs/LEDGER_CLOUD_BRIDGE.md`](docs/LEDGER_CLOUD_BRIDGE.md)).
3. Merge in a quiet window when the migration takes locks (018 asks for one: no scanning
   session under way). The new Cloud Run revision runs `alembic upgrade head` before it starts. If the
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
| Two-way sync | Switch to **Off**, or set `LEDGER_INGEST_ENABLED=force-off` on Cloud Run. Applied events stay as ordinary events (`source='ledger'`, the device's `event_id`). To remove the code: revert the merge, then `alembic downgrade 017_ledger_outbox`. |

### Relay and backfill

The cloud device publishes only after an admin's first backfill. **Production's backfill ran on
2026-12-06:** 59 rows published (18 item rows, 26 events, 15 opening balances), 0 failed,
0 sandbox rows. A second run published 0, and the relay holds 59 `ledger_rows` from the cloud
device. A fresh phone on the live `/ledger/` showed 18 items tracked, 17 on a shelf. From then
on, each cloud write is delivered before the next relay pull. After migration 018 the backfill
was run again to publish one stock row per real item (expected `enqueued_stock: 18`,
`published: 18`), and the re-sync check reported `in_sync: true`, 0 differences (recorded by the
maintainer on 2026-12-07).

To run it again (it is idempotent), as a cloud admin:
`POST /api/v1/ledger/cloud/backfill`, or from a shell with the production settings
`cd backend && PYTHONPATH=. python scripts/ledger_backfill.py backfill`. Check with
`GET /api/v1/ledger/cloud/status` or `scripts/ledger_backfill.py status`: `pending` and `stuck`
should be 0. A second backfill publishes nothing. To stop publishing, set
`LEDGER_PUBLISH_ON_PULL=false` and revoke the cloud device. Full steps:
[`docs/LEDGER_CLOUD_BRIDGE.md`](docs/LEDGER_CLOUD_BRIDGE.md).

### Enabling two-way sync

Production is **Off**. Turn it on only after the lab's decisions below (shelf rulings first), and
step by step. Every step is an admin action; managers and viewers never see the switch.

1. **Check the publish side.** Ledger page, or `scripts/ledger_backfill.py status`: `pending: 0`,
   `stuck: 0`. Re-sync check (`scripts/ledger_backfill.py resync`): `in_sync: true`.
2. **Dry run.** Switch the top bar to **Dry run** (or `scripts/ledger_backfill.py dry-run`, or
   **Run a dry run now** on the Ledger page). Each device sync now records what it *would*
   change, then rolls it back. Read "Last dry run" on the Ledger page: "would apply N, hold M",
   one line per change. Nothing in Postgres changes.
3. **Clear what would be held.** Shelf rulings, unknown items, ambiguous shelves. Repeat the dry
   run until the held rows are ones a person should decide.
4. **On.** Switch to **On**. It asks for confirmation and shows how many device rows are waiting.
   Tick "Also apply the N scans recorded before now" to apply that backlog, or leave it unticked
   to start from the next row; the API refuses (409) a switch to On that chooses neither. From
   the next phone or desktop sync, scans move cloud stock.
5. **Watch Needs review** on the Ledger page.
6. **Stop.** Switch to **Off**. For a hard stop that no admin can undo from the UI, set
   `LEDGER_INGEST_ENABLED=force-off` on the Cloud Run service: runs, "apply now", resolving and
   retrying then answer 409.

### The review list

The Ledger page's **Needs review** lists every held row with its kind (`conflict`,
`unknown_item`, `unknown_location`, `ambiguous_shelf`, `missing`, `foreign_item`,
`possible_duplicate`, `future_dated`, …) and the events involved.

| Action | API | Effect |
|---|---|---|
| Resolve a conflict | `POST /api/v1/ledger/cloud/review/{id}/resolve` with the event to keep | Cloud void rows for the others, undone newest first, the kept one applied; refused whole if any undo is impossible. Asks for confirmation. |
| Retry | `POST /api/v1/ledger/cloud/review/{id}/retry` | Runs the row again, for example after a shelf ruling or an item registration. Rows held for an unknown item or shelf are also retried automatically each run. |
| Dismiss | `POST /api/v1/ledger/cloud/review/{id}/dismiss` | Leave it unapplied, or dismiss with a void that every device sees. Voiding asks for confirmation. |

Resolve and retry refuse (409) while the switch is not On or `force-off` is set; dismiss still
works. A transient database error answers 503; try again.

### Admin roles

The cloud app has three roles: Admin, Manager, Viewer. Two-way sync, the review list, the re-sync
check, backfill and the shelf mapping are Admin only. A manager may stock out below zero with
`override_negative`; the ingester never does.

In production the Admin role is held by two accounts, Eric and Jane (a change to production
data, not to this repository; recorded by the maintainer on 2026-12-07). Role assignments are
made on the cloud app's **Admin** page. The admin PIN on a desktop is separate from the
cloud Admin role: it is set per install in `config.ini`.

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
| 3 | Real input: physical barcode and RFID read | Wedge path proven by typing. RFID: the engine is cross-validated against the reference; the push endpoint, the LLRP client (against a simulated R700) and ItemTest/Zebra imports are tested | No physical scanner, R700, RP902 or MC3300R used yet |
| 4 | Two-laptop sync and conflict queue | Proven: three hosts on one folder; phones through the relay | Not on two laptops and OneDrive |
| 5 | Bootstrap from a checkpoint | Proven | Not needed |
| 6 | Honesty: no fabricated data | Met: no seeded data; unknowns shown as unknown; READER OFFLINE unless a source delivered input in the last 10 s | Met |
| 7 | Correction with the PIN | Proven; original row untouched | Not needed |
| 8 | Secrets: `gitleaks` clean | Pattern scan of tree and history clean | `gitleaks` itself not yet run |
| 9 | Wedge test: shelf then item, status within 1 s | Proven by typing | No physical scanner |
| 10 | Join test: GTIN and EPC, one history | Proven against fixtures. Further proven in software since PR #33: handheld scans keep their reader fields, imported and live RFID observations are written as EPC rows that the same join resolves, and the cloud ingester treats a handheld scan as an ordinary scan | No real RFID team ledger or reader output yet |
| 11 | Conflict test resolved with the PIN | Proven between devices. Further proven in software since PR #31: two devices and the cloud conflicting on one item are held, resolved by a cloud admin with void rows, and converge (`twoway.spec.ts`, `test_ledger_ingest.py`) | Not on two laptops |

"Further proven" means more tests pass in CI. No test above has been witnessed on lab hardware.

### Known limitations

Open decisions for the lab (none of these is settled in code):

- **Shelf mapping.** The cloud's shelves (`A1` …) and the printed ledger places (`LOC-ZONE-*`,
  `LOC-BACK-A1` … `G6`) were labelled separately. Without a ruling in `ledger_location_map`, a
  cloud shelf publishes as `LOC-<code>`, and with two-way sync on, every printed-label scan is
  held as `unknown_location`. A ruling applies only to rows published after it.
- **`CHECK (quantity >= 0)` on `stock_levels` versus the manager override.** The ingester never
  takes stock below zero (it locks the rows and holds what it cannot carry out), and the copy of
  production held no negative balance. No constraint was added, because the cloud app lets a
  manager stock out past zero (`override_negative`) and a constraint would turn that into an
  error.
- **A device may revise or retire only items it registered.** The cloud cannot see a device's
  admin PIN, so a change to an item the cloud or another device created waits as `foreign_item`,
  and a restore of a retired item waits as `retired_item`.
- **One unit per scan.** A scan counts 1 unless its notes carry `qty=N`, and a placement of an
  item held on several shelves waits as `ambiguous_shelf`. Whether that suits multi-unit
  consumables is open.
- **`stock` command rows** are a new `command_context` value (no column changed). Dr. Jones to
  confirm, and to say whether the Python baseline should read them.
- **GS1 prefix ownership.** The ownership of company prefix `0024204115` is unconfirmed.
- **Placeholder labels.** The real cloud items carry 22-hex `E280…` values, not GTINs and not
  valid EPCs. They work as serial numbers; the lab should relabel them (the relabel flow now
  exists).
- **Second labels.** 5 real items carry a second label the item master has no column for, so the
  ledger cannot find them by it. Needs a contract addition.
- **When to switch two-way sync On.** Production is Off.

Unwitnessed hardware:

- **R700, RP902, MC3300R.** The LLRP client is tested only against a simulated R700 (open: whether
  it needs ENABLE_EVENTS_AND_REPORTS, its antenna numbering, keepalive and report-selector
  handling, PeakRSSI precision). No MC3300R or ItemTest export from the lab's own devices has
  confirmed the column spellings. The RP902 bridge has not posted to `/api/scan` from a paired
  handheld; `tools/rfid_bridge.py` received binary frames, not tag codes, on the lab's reader.
- **RFID tuning.** The 3 s window, N = 3, the 15% margin and the 30 s lost dwell have not been
  checked on the lab's antenna layout.
- **No physical-device evidence yet.** No physical phone, USB scanner or Python-less laptop has
  been used.

Other limitations:

- **SGTIN-96 encoder bug in the cloud.** It packs a 30-bit company prefix under partition 5, so a
  standard decoder reads the wrong GTIN. The publisher withholds cloud-made EPCs from `epc`.
- **Old item ids.** Rows written before `ITM-<install>-NNNN` keep `ITM-NNNN`; an old
  `id-collision` is queued but cannot be resolved (open question 5 for Dr. Jones).
- **Whereabouts in the cloud** (`GET /api/v1/ledger/whereabouts`) show the newest ledger claim,
  not the full status blend each device derives. An item on several shelves still shows one place
  in the ledger; quantities per shelf sit beside it.
- **Live RFID input is desktop only.** The browser on the offline host and the phone import
  handheld exports only.
- **Admin changes cannot be made on a phone** (no PIN on a phone): revise, retire, restore,
  relabel, RFID settings and conflict resolution are laptop-only. Phones also cannot restore their
  own rows from the relay after IndexedDB is wiped.
- **No code signing.** Windows SmartScreen and macOS Gatekeeper ask once.
- **Platforms.** macOS builds are Apple Silicon only. No Intel Mac, Linux or ChromeOS desktop
  build. The portable exe unpacks about 250 MB on each start, and the desktop zip is about
  110 MB, which does not fit the manual's "email a zip". The PyInstaller host zip
  (about 21 MB) is built in CI but not published.
- **Energy is not shown in the ledger.** The host pulls `energy_*` files; there is no Energy view.
- **Desktop cloud token** sits in plain text in `config.ini` (revocable, own rows only).
- **Corrections** are not yet drawn with strikethrough in the event log.
- **Open contract rulings:** command mode lasts 5 idle minutes (the printed sheet) against 60 s
  in the team instructions; `amend` encoding; manifest `last_seq`; checkpoint file names carry
  seconds; the reference writes its cycle-count verdict as `event_type=count`, outside the
  contract enum. See [`docs/QUESTIONS_FOR_DR_JONES_2026-08.md`](docs/QUESTIONS_FOR_DR_JONES_2026-08.md).

### Roadmap

1. Lab rulings: shelf mapping (`ledger_location_map`), the mapping policy for multi-unit items,
   the `stock` command rows, the `CHECK (quantity >= 0)` question.
2. Two-way sync in production: dry run, then On ([runbook](#enabling-two-way-sync)).
3. A witnessed hardware session: USB scanner, R700 over LLRP, RP902 bridge, MC3300R and ItemTest
   exports, RFID tuning on the real antennas, a Python-less Windows laptop, two laptops on
   OneDrive, a physical phone.
4. A correct SGTIN-96 encoder with test vectors shared with `ledger/core/epc.ts`; relabel the
   real items with the relabel flow.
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
