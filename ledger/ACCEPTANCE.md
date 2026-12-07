# Acceptance Tests — Position as of 2026-12-05

The eleven tests are Jones's, from `docs/PROF_DIRECTIVE_2026-07.md` §7 (tests 1–8 apply
to every team; 9–11 are the Inventory team's additions).

This document records what is **proven by execution**, what is **partially proven**, and
what is **not yet built**. A test is only marked passing if a command produces that result;
where we cannot yet know, the entry says so rather than estimating.

**Phone app and cloud relay evidence (plan Phase 4), 2026-12-05** on macOS (Darwin 25.6.0),
Node 24.12, Python 3.11 for the backend, PostgreSQL 18 locally, branch `feat/mobile-pwa-sync`
(CI runs the same in `.github/workflows/ci.yml`, jobs `backend` and `ledger-pwa`). See
[`docs/MOBILE_PWA.md`](docs/MOBILE_PWA.md).

| Command | Result |
|---|---|
| `npm test` | 376 passed, 27 files (adds `core/__tests__/cloudSync.test.ts`, `service/__tests__/cloudSync.test.ts`, and the bundle check that the host build carries no phone code) |
| `python -m pytest tests/test_ledger_relay.py` (in `backend/`) | 19 passed against PostgreSQL |
| `npm run test:e2e` | 21 passed: the host's offline suite, unchanged |
| `npm run test:e2e:pwa` | 11 passed: install metadata and icons, airplane-mode reload, install prompt and iOS steps, persistent storage, every screen at four sizes (no sideways scroll, controls at least 44 px, axe clean), and two phones converging through the relay with the place/take queued on both |

Tests 4 and 11 now also hold for phones through the cloud relay, in software. Nothing has run
on a physical phone.

**Gate 4 evidence, 2026-12-05** on macOS (Darwin 25.6.0), Node 24.12, Python 3.14, branch
`feat/ledger-gate4` (the same commands run on ubuntu and Windows in the root workflow
`.github/workflows/ledger.yml`; the pull request's checks are the CI evidence):

| Command | Result |
|---|---|
| `npm test` | 358 passed, 25 files (includes `service/__tests__/acceptance.test.ts`: tests 4, 5, 7, 11 as three and four instances on one temp folder) |
| `npm run typecheck` | clean -- and it now covers `service`, `store`, `bridge`, `node` and `app`; before this it checked only `core` and `scripts` |
| `python3 -m unittest test_host` (in `host/`) | 62 run, 61 passed, 1 skipped (Windows-only socket test) |
| `npm run crossvalidate` | July baseline: 3/3 items in full-field agreement. Golden scenarios vs the integration branch's `replay`: 18 agree, 0 disagree, 1 skipped with a documented reason |
| `npm run test:e2e` | 21 passed after rebasing on the shared UI (#11), every external request aborted: `e2e/sync.spec.ts` (three real hosts, three browsers, one shared folder) and `e2e/ux.spec.ts` with the Sync tab in its Fitts, Hick and axe checks (0 violations, light and dark, 1440x900 and 390x844) |
| `core/__tests__/perf.test.ts` | 100,000 events over 5,000 items in **327 ms** (budget 5 s) |

**Earlier evidence, 2026-09-10** on macOS (Darwin 25.6.0), Node 22, Python 3.12, from
commit `b7191a9`:

| Command | Result |
|---|---|
| `npm test` | 198 passed, 20 files |
| `npm run typecheck` | clean |
| `python3 -m unittest test_host` (in `host/`) | 24 passed |
| `npm run crossvalidate` | 3/3 items in full-field agreement; unknown-scan counts match |
| `npm run test:e2e` | 11 passed, every external request aborted |
| `core/__tests__/perf.test.ts` | 100,000 events over 5,000 items in **497 ms** (budget 5 s) |

**Re-run on 2026-10-15** on the same machine against the uncommitted working tree (adds two
`bundled_dir` host tests and the `dist/`-beside-`host.py` lookup fix):

| Command | Result |
|---|---|
| `npm test` | 198 passed, 20 files |
| `npm run typecheck` | clean |
| `python3 -m unittest test_host` (in `host/`) | 26 passed |
| `npm run crossvalidate` | 3/3 items in full-field agreement; unknown-scan counts match |
| `npm run test:e2e` | **not run** — Playwright's Chromium is not installed on this machine (`npx playwright install` needed); the 2026-09-10 result above stands as the last e2e evidence |
| `core/__tests__/perf.test.ts` | 100,000 events over 5,000 items in **262 ms** (budget 5 s) |

---

## The eleven tests

| # | Test | Position | Evidence, or what is missing |
|---|---|---|---|
| 1 | **Zip test** — email the zip to a fresh laptop, unzip, double-click, works in under 5 min | **Built and tested in Windows CI; not tried on a fresh laptop** | The macOS equivalent passes (unzip, launch, CSV mirror, byte-identical round-trip). PyInstaller cannot cross-compile, so the `.exe` must be built on Windows. The CI job that does it (`windows-exe`) now lives in the repository-root `.github/workflows/ledger.yml`; the copy under `ledger/.github/` was never read by GitHub and has been removed. Its first run (PR #10, 2026-12-05) built the `.exe`, passed the clean-directory smoke test, ran the 62 host tests on Windows, ran all 12 e2e tests against the packaged `.exe` (the sync spec included), and uploaded `InventoryLedger-windows.zip`. That is CI on a Windows runner, which has Python installed; the zip has still not been opened on a fresh laptop without it. No Windows machine has been touched. |
| 2 | **Cable test** — no internet: scanning, ledger writes, status, dashboard all work | **Proven at the protocol level; not witnessed on disconnected hardware** | `e2e/offline.spec.ts` aborts every request that is not to the local host and runs the whole workflow anyway. `app/__tests__/bundle.test.ts` audits the built bundle for external URLs. The UI counts escaped requests at runtime and shows the number. What has not happened is a human pulling the cable on a real laptop. |
| 3 | **Real-input test** — a physical barcode scan and a physical RFID read each produce a correctly attributed row, witnessed live | **Software path proven; hardware not used** | The wedge path is implemented (a USB scanner types into a focused box) and exercised e2e by typing, which is the same input path. But no physical scanner and no RFID reader have been used. Needs hardware and a witness. |
| 4 | **Two-laptop sync test** — two offline instances sync via a shared folder, converge, and a near-simultaneous place/take lands in the conflict queue | **Met in software; not witnessed on two laptops and OneDrive** | Sync folder built: own-file-only push with a no-shrink guard, atomic replace, manifest rows with `last_seq`, exact device-id matching, pull as a union deduped by `event_id`, an unplugged folder reported rather than raised, and a "last synced" time that survives it. The decisions are pure (`core/sync.ts` `planSync`), carried out by `host.py` and by `node/folderSync.ts`; `fixtures/sync/plan_cases.json` holds both planners to the same answers. Proven by `service/__tests__/acceptance.test.ts` (two instances, node:fs) and `e2e/sync.spec.ts` (two real hosts, two browsers): both converge, both show `conflict`, both queues hold the pair. Not yet done on two physical laptops through OneDrive. |
| 5 | **Bootstrap test** — a new install pulls the latest reconciled checkpoint and reaches correct status without full history | **Met in software** | An admin publishes `reconciled/items_master_*`, `event_log_*`, `status_*` with the PIN (refused while any `event_id` carries two payloads). A fresh install pulls the newest checkpoint plus the per-device files newer than it. In both the vitest and the e2e run a laptop's files are deleted from the folder after the checkpoint, and a brand-new install and a stale one both reach the publishing instance's status exactly. |
| 6 | **Honesty test** — disconnect all sources; the UI explicitly says "no data / simulated"; no fabricated numbers | **Met, by construction** | There is no seeded or simulated data anywhere in the program to disclose. The health panel reports the unflattering numbers: unknown scans, conflicts, non-contract event types, id collisions, and the count of network requests that escaped. With no host it says so in plain words and warns that nothing is being mirrored to CSV. |
| 7 | **Correction test** — admin voids an event with the PIN; status updates everywhere after sync; the original row is untouched | **Met in software** | `voidEvent` / `amendEvent` need the PIN (salted PBKDF2, constant-time compare, five free attempts then 30 s waits, checked by the host so a reload cannot reset the count). Void-of-void and voiding an amend restore what was undone. The e2e run voids a placement on A, syncs, and B shows it gone; A's CSV still holds the original row byte for byte, plus the correction row. |
| 8 | **Secrets test** — no credentials in any zip, repo, or ledger; `gitleaks` scan clean | **Scanned clean; not with `gitleaks`** | A pattern scan (AWS, GCP, GitHub, Slack, Stripe, OpenAI, Anthropic, JWT, private-key blocks, database URLs carrying a password, and generic secret assignments) was run on 2026-09-10 over this tree and over every blob in its history: zero hits. The scanner was first shown to fire on known positives, so the clean result means something. `.env*` is gitignored and verified with `git check-ignore -v`, runtime `data/` and `config.ini` are ignored, and `scripts/package.mjs` fails the build if development clutter reaches the distributable. `gitleaks` itself is still not installed, so the test as written is not yet the one that ran. |
| 9 | **Wedge test** — a real USB scanner scans a shelf label then an item; status shows the item on that shelf within 1 s, attributed to the user | **Software path proven; hardware not used** | The arming window, the paired place, and the attribution are covered by `e2e/offline.spec.ts` and `fixtures/golden/wedge-place/`. Status recomputes in well under a second at lab scale (497 ms for 100k events). No physical scanner has been connected. |
| 10 | **Join test** — an item with both a GTIN and an EPC shows one unified history | **Proven against fixtures; not against real reader output** | `fixtures/golden/join-rfid-barcode/` merges an Inventory log and a reader log for the same item and expects one identity. SGTIN-96 → GTIN + serial decode is implemented and tested (`core/epc.ts`). We have not yet received a real ledger file from the RFID team to merge. |
| 11 | **Conflict test** — near-simultaneous place/take on two laptops, admin resolves with the PIN, both converge | **Met in software; not witnessed on two laptops** | The conflict queue is computed (never stored); resolution names the event to keep and voids the rest with ordinary correction rows, so it syncs like any scan. Wrong PIN refused, right PIN resolves, both instances converge with an empty queue: `acceptance.test.ts` and `e2e/sync.spec.ts`. Only opposing outcomes conflict (two stations placing on the same shelf agree), as in the reference. An `id-collision` entry (one item_id minted twice) is queued but cannot be resolved yet -- see below. |

---

## Summary

- **Met:** 6 (honesty).
- **Met in software, waiting on hardware or a witness:** 1, 2, 3, 4, 9, 11 — 4 and 11 need two
  physical laptops and a real OneDrive folder; test 1 needs the Windows build the CI job makes.
- **Met in software:** 5, 7.
- **Half met:** 10 (no real RFID team ledger yet).
- **Scanned, but not by the named tool:** 8.

### Since this position (2026-12-07)

More software evidence, no new hardware evidence. No position in the table above changes.

- **Test 3.** RFID input now exists in software: the window engine (`core/rfid.ts`) is
  cross-validated against the vendored `reader_pipeline.py` (10 scripts, 17 observations, 0
  disagreements); ItemTest and Zebra imports on every build; on the desktop, a local push
  endpoint for handheld bridges and an LLRP client tested against a simulated R700 (PR #33). No
  physical reader has been used.
- **Test 10.** Handheld scans keep their reader fields, and imported and live observations are
  written as EPC rows. Still no real RFID team ledger.
- **Test 11.** Two devices and the cloud conflicting on one item are held by the cloud ingester,
  resolved by a cloud admin with void rows, and converge (`e2e-pwa/twoway.spec.ts`,
  `backend/tests/test_ledger_ingest.py`, PR #31). Still not on two laptops.
- The cycle count now marks missing items, and new item ids are `ITM-<install>-<n>`; the
  `id-collision` note below applies to older rows only.

### Still open after Gate 4

- An `id-collision` queue entry (one `item_id` added on two devices) has no resolution
  action: item rows have no void, and the fix (unique allocation, or an admin `revise` that
  renames) needs Jones's ruling (`docs/QUESTIONS_FOR_DR_JONES_2026-08.md`, question 5).
- The checkpoint file names carry seconds (`YYYYMMDD_HHMMSS`) where the manual writes
  `YYYYMMDD_HHMM`, so two publishes in one minute cannot collide. They still sort by time.
- The sync folder is chosen by typing its path; the browser cannot open a folder picker for
  the host. The Electron shell (plan Phase 3) can.
- No witness has seen any of this on two laptops and OneDrive.
