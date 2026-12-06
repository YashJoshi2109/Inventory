# One product, three ways to run it — plan (Dec 2026)

## Goal

One UI (the cloud app's design, `frontend/`) running in three places, all working offline and
converging when they reconnect, on Dr. Jones's ledger contract
(`Lab Code/LAB_SELF_HOSTING_MANUAL.md` §2–§4):

| Where | Shell | Data when offline | Syncs with |
|---|---|---|---|
| Lab desktop / laptop (Windows, macOS) | Electron, portable `.exe` (Windows), `.app` (macOS) | CSV ledgers on disk (system of record) + IndexedDB index | shared sync folder (OneDrive) and the cloud |
| Phone / tablet (iOS, Android) | Installable PWA of the same build; Capacitor native wrapper later | IndexedDB (Dexie) ledger rows | the cloud when online; desktop via cloud relay |
| Internet | Existing Vercel + Cloud Run deploy | — | reads reconciled ledgers; writes its own device ledger |

Dr. Jones's §8 rule holds throughout: no core feature exists in the cloud layer that the local
program lacks.

## Decisions (with reasons)

1. **Electron for the desktop, not Tauri.** Tauri builds are ~10× smaller, but they need the
   Rust toolchain (not installed here) and WebView2 on the target machine. Electron bundles
   Chromium, so it runs on any Windows laptop from the last 5 years with no admin rights
   (manual §1). It also gets driven by Playwright's `_electron` API, so every desktop test is a
   real Playwright test. The size cost (~100 MB zip) is the accepted trade-off.
2. **One engine in TypeScript (`ledger/core`).** It already passes cross-validation against
   Dr. Jones's Python reference. It runs inside the desktop app, the PWA and the browser, so no
   Python is needed on any device. The Python baseline (`sear-labs/raid-ledger-baseline`) stays
   as his reference implementation and the RFID/energy collectors (5002/5003). Golden fixtures
   keep the two engines in agreement, and CI fails if they diverge.
3. **The CSV ledger is the database of record.** Locally: CSV files (desktop) or IndexedDB rows
   (phone), with status always derived (manual §1). In the cloud: Postgres stays for accounts and
   the cloud dashboard, plus a `ledger_events` table that is a *mirror* of reconciled ledgers,
   never an authority.
4. **Phone ↔ desktop sync goes through the cloud first.** A PWA served over HTTPS cannot call
   `http://` on the LAN (mixed-content blocking), and a PWA served from a LAN IP gets no service
   worker. So phase 1 syncs phones through the cloud relay when either side is online. Direct LAN
   sync comes later via a Capacitor Android/iOS wrapper of the same build.
5. **One UI.** Move `frontend/`'s design system (Tailwind tokens, layout shell, components) into
   a shared package, and point both the cloud pages and the ledger pages at it. `ledger/app`'s
   own panels are replaced by pages in the cloud app's style.
6. **UX laws as acceptance checks, not slogans.** Doherty: every scan gives feedback in under
   400 ms (measured in e2e). Fitts: primary actions are ≥44 px targets and stay in fixed places.
   Hick and Miller: at most 7 top-level nav items, with admin tools one level deeper. Jakob:
   platform-native menus and shortcuts on the desktop. Accessibility: WCAG 2.1 AA, checked with
   axe in CI.

## Phases

Each phase is one or more PRs on `YashJoshi2109/Inventory`, with CI green and Playwright
evidence before merge.

0. **Sync and inventory** — local `main` brought up to date; this plan; the gap list below.
1. **Shared UI package** — extract the design system; the ledger app renders in the cloud app's
   look; visual regression screenshots before and after.
2. **TS ledger Gate 4** — port the fixes proven in the Python baseline today: the sync folder
   with manifest `last_seq`, own-file-only push, no shrinking, atomic copies, reconciled
   checkpoints and bootstrap, the conflict queue with PIN resolution, `amend`, confirmations,
   the admin PIN (PBKDF2, rate-limited), the RFID blend with `disputed`, and full GS1 / Digital
   Link parsing. Golden fixtures are shared with the Python engine.
3. **Desktop app** — Electron shell around the shared UI and `ledger/core`. The CSV ledgers live
   in a `data/` folder beside the exe, and the sync folder is chosen in settings. Portable
   Windows exe and macOS app are built in CI. Playwright `_electron` e2e covers the wedge,
   conflict and correction tests, plus a no-network run.
4. **Mobile PWA** — manifest, service worker, offline shell, and the install prompt (Android /
   desktop Chrome) or instructions (iOS). Layouts are checked in portrait and landscape at phone
   and tablet sizes. Rows are queued in IndexedDB and pushed on reconnect.
   *Built 2026-12-05 (`feat/mobile-pwa-sync`): hosted at `/ledger/` on the Vercel project,
   with the cloud relay (`ledger_rows`, see below) as the phone's sync path. Design and what
   is left: `ledger/docs/MOBILE_PWA.md`.*
5. **Cloud as the dashboard layer** — the backend ingests reconciled ledgers into
   `ledger_events`, and cloud writes become rows in the cloud's own device ledger. The dashboard
   and status pages read the derived status. The existing inventory pages are moved onto the
   ledger model one at a time.
   *The relay half is built: `ledger_devices` and `ledger_rows` (migration 013), push own rows
   and pull by cursor under `/api/v1/ledger`. The table is named `ledger_rows`, not
   `ledger_events`, because it holds item rows as well as event rows.*
   *Cloud writes as ledger rows are built (`feat/cloud-ledger-bridge`, Dec 2026): the cloud app is
   a ledger device that publishes its real items, events and opening balances to the relay through
   a trigger-filled outbox, phones and laptops load the lab's inventory from it, and the cloud app
   shows phone and laptop scans read-only (Ledger page, item card). Design, mapping and rollout:
   `docs/LEDGER_CLOUD_BRIDGE.md`.*
   *Two-way sync is built (`feat/two-way-inventory-sync`, Dec 2026, migration 018, off by
   default): the cloud publishes quantities per shelf as stock rows the status algorithm skips,
   and applies other devices' rows to Postgres exactly once, holding conflicts and anything it
   cannot decide on a review list whose resolutions append void rows for every device. An admin
   switches it Off / Dry run / On from the top bar.*
6. **Dr. Jones's baseline restyled to match** — blocked until the account has push access to
   `sear-labs/raid-ledger-baseline`. The integration branch `integration/jones-acceptance`
   (331 tests green) is waiting there.

## Known gaps carried in from today

- Hardware witnessing: a real R700 via `sllurp`, a USB scanner, an MC3300R export, a Python-less
  Windows laptop, and the two-laptop OneDrive test.
- Open decisions for Dr. Jones: the reader's `/api/import` is keyless on the LAN; `raidctl --pin`
  puts the PIN in argv; command mode is 300 s against his 60 s; the `.exe` vs vendored-runtime
  packaging question.
