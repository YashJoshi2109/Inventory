# The cloud app as a ledger device (plan Phase 5)

**Status, 2026-12-07:** cloud -> ledger is deployed and backfilled (59 rows). Two-way sync
(migration 018: quantities per shelf to the devices, device rows into Postgres) is merged
(PR #31) and deployed. After the deploy the backfill published the stock rows of the 18 real
items and the re-sync check reported `in_sync: true` with 0 differences (recorded by the
maintainer on 2026-12-07). The ingest switch is **Off** in production. Tested with pytest on PostgreSQL, vitest, and Playwright
against a local backend seeded from a fixture, and rehearsed on a restored copy of production.

## The problem

The lab's inventory lived only in the cloud app's Postgres. A phone or laptop that synced
through the relay (`ledger/docs/MOBILE_PWA.md`) saw an empty ledger: 0 items, 0 shelves, no
scans.

## The design

Dr. Jones's model (`Lab Code/LAB_SELF_HOSTING_MANUAL.md` §1): every writer is a device, each
device appends only its own rows, status is derived from the union. The cloud app has always
been a writer, so it becomes a device and appends its own ledger rows to the relay. Phones and
the desktop program pull them through the existing `CloudSync`; the relay protocol is unchanged.

**Identity.** The cloud device id is the database's `ledger_identity` (`INV-XXXXXX`,
migration 013; production's is `INV-372879`). It is not configurable: every `inventory_events`
row already carries it in its `event_id`, and those ids are published unchanged.

- Item rows: `event_id = <device>-I-<outbox id>`, `item_id = items.ledger_item_id`
  (`ITM-<install>-NNNN`, migration 014). A device's own items are `ITM-NNNN`; the two shapes
  never collide (`core/__tests__/cloudBridge.test.ts`, `service/__tests__/cloudInventory.test.ts`).
- Event rows: `event_id`, `device_id`, `seq` = the event's own envelope.

**Only the real inventory.** Rows with `owner_id` set are per-user sandbox copies (72 of
production's 90 items and 109 of its 135 events). They are never enqueued or published; the
relay already refuses sandbox devices and the manual forbids undisclosed seeded data.

## Mapping

### Items (`items/items_<device>.csv`, manual §2.1)

| Column | Value |
|---|---|
| `item_id` | `items.ledger_item_id` |
| `action` | `add` on insert; `revise` when the name, category, active flag or barcodes change; `retire` when deactivated or deleted |
| `description` | `items.name` |
| `category` | category name |
| `gtin` | the first barcode that is a GTIN-8/12/13/14 with a valid check digit, as GTIN-14 |
| `epc` | the first 24-hex barcode that the cloud did **not** generate itself (see below) |
| `serial_number` | the first other barcode, primary first. The lab's real labels (`E280…`, 22 hex) land here; the ledger finds items by serial |
| `user` | `cloud-app` (items have no creator column) |
| `datetime_utc` | `created_at` for `add`, the time of the change for `revise`/`retire` |

A barcode no column can hold (a second serial) is counted as `unrepresented_identifiers` in
the delivery report. An edit the ledger cannot see (cost, unit) publishes nothing; a `revise`
identical to the last published row is skipped.

**EPCs the cloud generated are withheld from `epc`.** The cloud's SGTIN-96 encoder
(`barcode_service.sgtin96_epc_hex`) packs a 30-bit company prefix under partition 5, so a
standard decoder (`ledger/core/epc.ts`) reads a different GTIN from it, and the ledger would
join reader observations to the wrong product. Such values (and the legacy `generate_epc_serial`
strings) go to `serial_number`, which still matches a reader reporting those exact bits, and are
counted as `withheld_cloud_epcs`. Production's real items carry none; its sandbox copies do.

### Events (`logs/log_<device>.csv`, manual §2.2)

Every row: `event_type = gtin` (the ledger's identifier-scan type; the app writes serial and
label scans the same way), `value = ledger_item_id` (exact join), `user` = the actor's username
(`unknown` when the actor was deleted), RFID columns blank.

| Postgres event | `location_context` | `command_context` | `notes` |
|---|---|---|---|
| `STOCK_IN` to L | `LOC(L)` | `place` | `cloud STOCK_IN qty=N; via <source>` |
| `IMPORT` to L | `LOC(L)` | `place` | `cloud IMPORT qty=N; via import` |
| `TRANSFER` A→B | `LOC(B)` | `place` | `cloud TRANSFER qty=N from LOC(A); via …` |
| `ADJUSTMENT` with a destination | `LOC(L)` | `place` | `cloud ADJUSTMENT qty=N (adjusted up); …; reason: …` |
| `CYCLE_COUNT` at L, qty > 0 | `LOC(L)` | `count` | `cloud CYCLE_COUNT qty=N; …` |
| `STOCK_OUT` / `ADJUSTMENT` down from A, units still on A | `LOC(A)` | `place` | `… from LOC(A); …; reason: …; K remain there` |
| … none left on A, all that is left on one shelf B | `LOC(B)` | `place` | `…; the remaining K are on LOC(B)` |
| … none left anywhere | blank | blank | `…; none left in stock; whereabouts not asserted` |
| … left on several shelves | blank | blank | `…; units remain on LOC(B) (2), LOC(C) (1); whereabouts not asserted` |
| `CYCLE_COUNT` of 0, or an unknown kind | blank | blank | `…; whereabouts not asserted` |
| any event whose shelf was deleted | blank | blank | `…; the location no longer exists in the cloud app` |

"Remaining" is replayed from the item's events in seq order plus its opening balances (below);
a cycle count is not replayed. A borrower is disclosed as "a borrower is recorded in the cloud
app" and is never turned into a `checkout`: the borrower is not the user who recorded the row.

A row with no command is, to the status algorithm, "seen, location not asserted": the item's
last placement stands with its confidence widened to `low`. The ledger has no word for "fewer"
or "consumed" (its status vocabulary is fixed by the contract), so nothing is guessed.

### Opening balances

Production holds stock rows that no event ever wrote (15 of its 27 real stock rows, 8 items
wholly). Each such row is published once as a `place` on its shelf, minted by the cloud device
with a seq from `inventory_event_seq` (so no event can ever share its id), dated when the stock
row was written (before any event of the item), `user = cloud-app`, notes
`cloud opening balance qty=N; stock recorded in the cloud with no event history`.

### Locations

A cloud location publishes as `LOC-<code>` (`A1` → `LOC-A1`). The cloud prints its shelf labels
as `LOC:A1` (a colon); the ledger reads that as `LOC-A1` in one place,
`ledger/core/locations.ts` `canonicalLocationCode`.

The cloud's shelves and the ledger's printed vocabulary (`LOC-ZONE-A…D`, the named places,
`LOC-BACK-A1…G6`) were labelled separately, and nothing says which are the same place. So no
mapping is assumed. `ledger_location_map` records the lab's ruling, empty by default; an admin
sets it on the cloud app's **Ledger** page (or `PUT /api/v1/ledger/cloud/locations/{id}`). A
ruling governs rows published after it: rows already in the relay are permanent, and changing one
is a correction row's job. **Decide this before the production backfill.**

Devices learn the cloud's places from `GET /api/v1/ledger/locations`
(`{locations: code → label, aliases: printed value → code}`), derived on each call. `CloudSync`
fetches it after each successful sync and keeps it, so the places scan offline after a restart;
`LedgerService` merges it under the configured places (a printed lab label keeps its printed
name). No ledger schema changed.

## Delivery: outbox and backfill

```
user saves in the cloud ──► items / item_barcodes / inventory_events
                               │ AFTER trigger, same transaction (migration 017)
                               ▼
                          ledger_outbox (pending)
                               │ deliver(): before every relay pull, or admin / CLI
                               ▼ one savepoint: map → INSERT ledger_rows → stamp outbox
                          ledger_rows (cloud device) ──► phones / desktops pull by cursor
```

- **Nothing is lost.** The outbox row is written in the same transaction as the change; a relay
  insert that fails leaves it pending with `attempts`/`last_error`, and the next delivery retries
  it. After 5 failures it is reported as stuck (`GET /ledger/cloud/status`).
- **Nothing is doubled.** Rows are claimed `FOR UPDATE SKIP LOCKED` under the relay's insert lock;
  `ledger_rows` dedupes by `event_id`; an item `add`, an event, and an opening balance are each
  enqueued at most once (`uq_ledger_outbox_once`).
- **Delivery runs before each pull** (`GET /ledger/rows`, `GET /ledger/devices`), in its own
  transaction, so a phone always sees the cloud's latest writes even though Cloud Run throttles
  CPU between requests. A delivery failure never fails the pull.
- **Nothing is delivered until the first backfill** registers the cloud device: an admin decides
  when the cloud joins the ledger, and no phone sees events whose items are not published yet.
- **Backfill** enqueues every real item (`add`, plus `retire` if inactive), every real event, and
  every opening balance, then delivers. It is idempotent: a second run enqueues and publishes
  nothing, and the relay's bytes do not change.

## Two-way sync: ledger rows into Postgres (migration 018)

Since migration 017 the cloud publishes its writes; since 018 it can also apply what the
other devices publish. Off by default. Dr. Jones's rules hold throughout (manual §1, §3, §4;
team instructions §4, §6, §8): every writer is a device that appends only its own rows; the
cloud's Postgres is one device's view, not the system of record; conflicts go to a queue and are
never settled by picking a winner; corrections are new rows.

```
phone / laptop ──push──► ledger_rows ──► ledger_ingest (backend/app/services/ledger_ingest.py)
                                           │ classify ─► plan ─► write, all pure (ledger_mapping.py)
                                           ├─ applied: inventory_events (the row's own envelope)
                                           │           + stock_levels ──trigger──► stock row ──► relay
                                           └─ held:    ledger_review ("Needs review" on the Ledger page)
```

### The switch

`ledger_settings.ingest_mode`: `off` | `dry_run` | `on`, set by an admin from the top bar (the
phone's More sheet on a phone) or `PUT /api/v1/ledger/cloud/ingest`, written to `audit_logs`
with before and after. `LEDGER_INGEST_ENABLED` is the default until an admin first sets it
(`false` | `dry_run` | `true`) and a hard kill: `force-off` keeps it off whatever the switch
says, and the switch refuses to turn on (409).

- **off**: rows are stored and shown on the Ledger page; Postgres is untouched.
- **dry_run**: every push runs the ingester inside a savepoint over every waiting row (all
  pages, with the total), records the report ("would apply 3, hold 1", with one line per change)
  and rolls everything back.
- **on**: every push applies new rows, and every pull applies anything not yet applied before
  it answers, so a phone sees the result in the same round trip. Cloud Run throttles CPU between
  requests, so there is no background worker; an admin can also run it from the Ledger page
  ("Apply new scans now", "Run a dry run now") or `POST /api/v1/ledger/cloud/ingest/run`;
  those runs are audited.
- **Switching On** (the first time, and again after Off or Dry run) with device rows waiting
  requires a choice: "Also apply the N scans …" (`include_history: true`) applies them, unticked
  (`false`) starts from the next row. Asked for neither, the API refuses (409) rather than apply a
  backlog nobody chose. A dry run before that shows what they would do.
- **force-off** stops every stock write: runs, "apply now", resolving a conflict and retrying a
  held row all answer 409. Leaving a review unapplied (with or without voiding) stays possible.
- A push or pull never waits for another run: it tries the ingest lock and skips when it is
  taken; the run holding it, or the next request, applies the rows.

### Mapping: a device row to a cloud event

The quantity is 1 per scan unless the row's notes carry `qty=N` (at most 10 000; more is held).
"Stock" below means the item's `stock_levels` at the moment the row is applied, read with the
rows locked (`FOR UPDATE`, in `(item_id, location_id)` order) so a cloud write in progress is
waited for, not raced. The cloud's own stock writes take the same locks in the same order and add
to a balance in one statement (`quantity = stock_levels.quantity + delta`), so neither side can
overwrite the other's change. An open loan is the item's latest stock-out with a borrower whose
returns add up to less than it took, and which no void undid.

| Device row | Cloud stock now | Cloud event (`source='ledger'`) | Otherwise held as |
|---|---|---|---|
| `place` (or a location with no command) on L | already on L | none (`noop`) | |
| | nowhere, out on loan | `STOCK_IN` to L that returns the loan | |
| | nowhere, no loan | `STOCK_IN` qty to L | |
| | on exactly one other shelf S | `TRANSFER` min(qty, S's units) S→L | |
| | on several shelves, not L | | `ambiguous_shelf` |
| `count` on L | some on L | `CYCLE_COUNT` qty at L, balances unchanged | `count_mismatch` when none on L |
| `checkout` | one shelf S with ≥ qty (or the row's own L) | `STOCK_OUT` qty from S, `borrower` = the row's user | `insufficient_stock`, `ambiguous_shelf` |
| `return` | an open loan | `STOCK_IN` of at most the units still out, to the row's L, else the shelf the loan left; partial returns add up until the loan is back | `no_shelf` when there is no open loan: a return never invents stock |
| `missing` on L | | never applied by itself | `missing` |
| scan with no place and no command | | none (`skipped`: "seen") | |
| `observation` (RFID: appeared, moved, lost, handheld imports), `location` | | none (`skipped`) | |
| `command` rows of ledger/docs/ROW_SHAPES.md: station commands, `cycle-count`, `done`, `retire`/`restore`/`relabel` reasons (the item row beside them is what is applied), `antenna_map` | | none (`skipped`, with the reason) | |
| `command` `missing` (a cycle count's verdict) | | never applied by itself | `missing` |
| any other `command` row, a device's `stock` row included | | none | `unsupported` |
| any row dated more than five minutes ahead | | none until its time comes | `future_dated`, retried every run |
| `correction void` (of anything, voids included) | | the void is followed down to the row it decides about; if that row's voided-or-not state under the corrections rule (newest first, a voided void voids nothing) changed, the cloud undoes it (the row and every amend on it, as one event) or brings it back, under the void's own id; a loan's returned units are never put back twice | `reversal_blocked` when the units moved on |
| `correction void` of a held row | | none; the held row becomes `voided` | |
| `correction amend` of an applied placement | | one `TRANSFER` from the shelf the last amend left the units on to the new one | `unsupported` for other kinds |
| `correction amend` / `confirmation` of an unapplied scan (held, unplaced) | | the scan as corrected (core/corrections.ts `apply`), under the correction's id; the original is then superseded and never applied as well | as for that scan; an amend of a scan held in a conflict waits for the resolution |
| item `add` | id unknown, no label in use | new item: `ledger_item_id` = the device's id, `ledger_origin` = the device, its GTIN/serial/EPC as barcodes | `id_collision` (id used elsewhere), `possible_duplicate` (a label already on a cloud item) |
| item `revise` / `retire` of an item that device registered | | rename, recategorise, add labels; `is_active=false`; a blank column clears nothing | `unknown_item`; `retired_item` for a revise of a retired item (re-activation is a cloud admin's) |
| item `revise` / `retire` of any other item | | none | `foreign_item`: the cloud cannot see the device's admin PIN (manual §2.1), so a change to an item the cloud or another device created waits for a cloud admin |

Before any of this: an unknown item (not a real cloud item: sandbox items are never matched) is
`unknown_item`; an unknown location (no cloud shelf, no shelf ruling, no printed cloud label) is
`unknown_location`; a retired cloud item is `retired_item`; a timestamp outside the contract, or
outside 2000–2099 (a reset clock, year 9999), is `malformed`. Rows held for an unknown item or
shelf are retried on every run, least recently tried first, and keep their one review entry
however often they are retried, so a later item registration or shelf ruling applies them.

### Exactly once, and no echo

- Every applied event carries the device row's `device_id`/`seq`/`event_id` (the envelope of
  migration 013; its trigger keeps a supplied envelope). `inventory_events.event_id` is unique,
  so a row cannot be applied twice, however often it is pushed or ingested.
- `ledger_ingest` records each row's outcome under the same `event_id`; a row already recorded
  is skipped. Runs take a transaction advisory lock, so two Cloud Run instances ingesting at
  once take turns (tested with four concurrent runs). Each row runs in its own savepoint, and
  anything that goes wrong with it — a database error, a value nothing anticipated — is logged
  with the row's id and held for review with its cause, and the rest go on: one row can never
  stop the cursor. A transient database error (deadlock, serialization failure, lock or
  statement timeout, lost connection) is not the row's fault: the run stops, its transaction rolls
  back, and the next run takes the same rows (an admin's "apply now" answers 503). The race check
  and the delivery after a run each run in a savepoint of their own, so neither can undo what was
  applied. `ledger_reversals` marks each undone row once, so neither a second void nor a conflict
  resolution can undo it again; a review dismissed with void is marked the same way, so no later
  amend or confirmation brings it back.
- Nothing the ingester writes returns to the relay as a cloud row. It runs with
  `ledger.ingesting = on`, and the outbox triggers enqueue nothing while that is set; besides,
  the event trigger never enqueues an event whose `source` starts with `ledger` or whose envelope
  another device minted, the backfill skips them, and the cloud never publishes an `add` for an
  item with a `ledger_origin`. Only the resulting stock row is published: it says what the cloud
  now holds, not what the device did.

### Conflicts

The ambiguity window of the status algorithm (`opposed`, 10 s, `LEDGER_AMBIGUITY_SECONDS`) is
ported rule for rule. A row that contradicts another device's claim on the same item inside the
window — a phone's, a laptop's, or one the cloud published itself — is held, and an applied
rival stays applied and joins the same review. A cloud write that lands after a device row it
contradicts is caught the same way on the next run. As on the devices, a later unambiguous claim
outside the window settles the conflict.

Resolution (`POST /ledger/cloud/review/{id}/resolve` with the event to keep, or the Ledger page)
appends a `correction void` row from the cloud device for every other event, undoes what was
applied of them newest first (so a device that moved an item twice gives the units back in
order), and applies the kept one if it was held. If any undo is impossible the whole resolution
is refused and nothing changes. Every device drops the voided rows at its next sync, so all of
them, and the cloud, converge. Other reviews are retried, left unapplied, or voided on every
device.

### Quantities to the devices: stock rows

The ledger contract tracks where an item is, not how many. The cloud publishes its counts as
rows the status algorithm does not read, so single-location status is unchanged:

| Column | Value |
|---|---|
| `event_type` | `command` (skipped by the status algorithm here and in the Python reference) |
| `command_context` | `stock` |
| `value` | the item's ledger id |
| `notes` | `on_hand=LOC-A1:3\|LOC-B2:1; total=4; unit=pcs` — every shelf with a non-zero balance |
| `user`, `datetime_utc` | `cloud-app`; the latest stock change it reflects, never earlier than the item's previous stock row |

Each row states the whole balance, never a change, so the latest one is the balance and a missed
or repeated row cannot drift a count. A trigger on `stock_levels` owes one per changed item,
whatever wrote it (an event, an import, a direct edit); ten moves in one request owe one row; an
unchanged balance publishes nothing. The trigger updates a pending row instead of skipping it, so
a change made while a delivery is publishing that row waits for it and is owed again, never lost.
Devices believe stock rows from the cloud device only (its id comes with the location catalog);
one from any other device is ignored, so no phone can pin a balance. `ledger/core/stock.ts` reads them; the phone and desktop
show "3 × LOC-F1" beside the status, and "not counted" for an item with no stock row. No contract
column changed; `stock` is a new `command_context` value, flagged for Dr. Jones.

### Re-sync check and whereabouts

`GET /api/v1/ledger/cloud/resync-check` (admin; the Ledger page; `scripts/ledger_backfill.py
resync`) compares every real cloud item, as the publisher would describe it now (description,
category, GTIN, serial, EPC, retired, balance per shelf), with what a device that pulled the
whole relay derives (latest item row; latest stock row, voided rows excluded), and lists every
difference. `GET /api/v1/ledger/whereabouts?item_ids=…` gives the cloud's Inventory and item
pages each item's latest ledger whereabouts claim (any device, the cloud included, voided rows
excluded), its ledger balance, and whether a conflict is open. It is the newest claim, not the
full status blend each device derives; the pages say "In the ledger".

Coverage of the cloud's write paths (each tested in `tests/test_ledger_ingest.py`): stock in,
stock out, transfer, adjustment, cycle count and import (event + stock rows); a direct
`stock_levels` edit (stock row); item create, rename, recategorise, deactivate, delete (item
rows); barcode add/remove (revise); category rename (revise of each item in it).

## The other direction, read-only views

- `GET /api/v1/ledger/activity` — rows from phones and laptops (not the cloud's own), newest
  first, each matched to a cloud item by ledger id or barcode (any GTIN length). With `item_id`,
  that item's rows and its latest whereabouts scan.
- Cloud app: **Ledger** page (activity, and for admins two-way sync, the review list, the re-sync
  check; shelf mapping) and an **In the offline ledger** card on each item.

## Production rollout

### Migration 017 and the backfill (done 2026-12-06)

1. **Before merging:** the lab rules on which cloud shelves (A1…G3) are printed ledger places, or
   decides they stay `LOC-<code>`. Rulings can be entered after deploy but before step 4.
2. **Merge.** Cloud Run runs `alembic upgrade head` (017 is additive: two tables, triggers). From
   then on cloud writes are enqueued; nothing is published.
3. **Check** as an admin: `GET /api/v1/ledger/cloud/status` → `registered: false`, `pending` = the
   writes since deploy. Enter shelf rulings on the **Ledger** page if any.
4. **Backfill, once, by a cloud-app admin** (a user with the admin role), either
   `POST /api/v1/ledger/cloud/backfill` with an admin's token, or from a shell with the production
   settings: `cd backend && PYTHONPATH=. python scripts/ledger_backfill.py backfill` (prints
   counts only). Expected on today's data: 18 items, 26 events, 15 opening balances, 59 rows,
   `failed: 0`.
5. **Verify:** `scripts/ledger_backfill.py status` → `pending: 0`, `stuck: 0`; run the backfill a
   second time → everything 0; on a phone, open `/ledger/`, tap **Load the lab's inventory from
   the cloud**, sign in: 18 items, 17 on a shelf.
6. **Roll back:** the relay never deletes rows, so "unpublish" is not an operation. To stop
   publishing, set `LEDGER_PUBLISH_ON_PULL=false` and revoke the cloud device
   (`DELETE /api/v1/ledger/devices/<INV-…>` as an admin): delivery then stops at the next request
   and phones keep the rows they hold. To remove the code, revert the merge; `alembic downgrade
   016_barcode_qr_image` drops the outbox, the location map and the triggers and leaves
   `ledger_rows` as it is. A wrong published row is corrected with a ledger correction row, never
   by editing the relay.

### Migration 018: two-way sync

1. **Merge in a quiet window** (no scanning session under way). `alembic upgrade head` runs 018
   with `lock_timeout = 5s` and `statement_timeout = 60s`: if a long request holds a table, the
   deploy fails and rolls back instead of queueing every request behind it, and is simply retried.
   The only `ACCESS EXCLUSIVE` step, the nullable `items.ledger_origin` column (a catalog change, no
   rewrite), runs last. 018: three new tables, one nullable column, one new
   trigger and new trigger bodies, five indexes; no existing row changes. Ingest stays **off**
   (`LEDGER_INGEST_ENABLED` unset means `false`). From then on every stock change owes a stock row.
2. **Publish the balances**, once: run the backfill again (same command as above). Expected on
   today's data: `enqueued_stock: 18`, `published: 18` (one stock row per real item), everything
   else 0. Phones show "N × shelf" after their next sync.
3. **Re-sync check:** `scripts/ledger_backfill.py resync` or the Ledger page → `in_sync: true`,
   0 differences across 18 items.
4. **Dry run:** switch it to **Dry run** in the top bar (or `scripts/ledger_backfill.py dry-run`).
   Each phone sync now records what it *would* change; read it under "Last dry run" on the Ledger
   page and resolve anything held before going further.
5. **Enable:** switch to **On** (it asks first). From the next phone or desktop sync, scans move
   cloud stock; anything the cloud cannot decide waits under **Needs review**. Scans already in
   the relay are not applied unless "Also apply the N scans recorded before now" is ticked.
6. **Roll back:**
   - *Stop applying, keep everything:* switch to **Off**, or set `LEDGER_INGEST_ENABLED=force-off`
     on the Cloud Run service (it overrides the switch). Events already applied stay; each is
     an ordinary inventory event with `source='ledger'` and the device's `event_id`, so they can be
     listed (`SELECT … FROM inventory_events WHERE source LIKE 'ledger%'`) and corrected as any
     event is, with a void row from a device or an adjustment in the cloud.
   - *Remove the code:* revert the merge, then `alembic downgrade 017_ledger_outbox`. It refuses
     while a resolution's void row is still unpublished (deliver it first). It restores
     017's trigger functions, drops the stock trigger, the three tables, the column and the
     indexes, and deletes unpublished outbox debts of the new kinds. Published stock rows stay in
     the relay (it never deletes) and are ignored by a device without `core/stock.ts`.

## Rehearsal on production's data (2026-12-06)

Restored `prod-public-premerge20-20261206T024227Z.dump` into a throwaway local PostgreSQL 17,
`alembic upgrade head` (through the retired-revision bridge), backfill twice, then replayed the
relay rows through `ledger/core` as a fresh phone would and compared with `stock_levels`:

| | |
|---|---|
| items / real items | 90 / 18 |
| events / real-item events | 135 / 26 |
| rows published, first run | 59 (18 item, 26 event, 15 opening balance), 0 failed |
| second run | 0 enqueued, 0 published, relay checksum unchanged |
| sandbox rows in the relay | 0 |
| identifiers | 18 serials, 0 GTINs, 0 EPCs; 5 second labels unrepresented; 0 cloud EPCs withheld |
| derived status vs stock | 17 on a shelf that holds the item's stock (7 of them on one of several shelves), 1 with no stock and no claim; 0 disagreements; 0 conflicts |

Two-way sync, on `prod-public-premerge24-20261206T115117Z.dump` (same procedure, PostgreSQL 17,
`016_barcode_qr_image` → `017` → `018`):

| | |
|---|---|
| backfill, first run | 77 rows: 18 item, 26 event, 15 opening balance, 18 stock; 0 failed |
| backfill, second run | 0 enqueued except 18 stock debts, all found unchanged; 0 published |
| re-sync check | 18 real items, 18 ledger items, **0 differences**, 0 pending, 0 stuck |
| ingest dry run, real device rows | 0 (the copy's relay holds no device rows yet) |
| ingest dry run, 6 synthetic rows from a rehearsal device naming real items | 1 would apply, 4 held (2 ambiguous shelf, 1 unknown item, 1 unknown location), 1 skipped (seen); afterwards 0 reviews, 0 records, 0 events: the dry run left nothing |

Every new query path uses an index on that copy (`EXPLAIN`, sequential scans disabled):
`pk_ledger_rows` (work waiting), `ix_item_barcodes_value_upper` and `uq_items_ledger_item_id`
(finding an item), `ix_ledger_rows_value_upper` and `ix_ledger_rows_corrections` (whereabouts),
`ix_ledger_ingest_item_time` and `ix_ledger_outbox_source` (the ambiguity window),
`ix_ledger_ingest_target` (corrections that arrived first), `ix_stock_levels_item_location`.

The databases were dropped afterwards; only counts were kept.

## Follow-ups

- **Relabel.** Every real item's only label is a 22-hex `E280…` value with placeholder-looking
  digit runs: not a GTIN and not a valid EPC. They work as serials, but the lab should relabel.
- **Fix the cloud SGTIN-96 encoder** (partition 5 is a 24-bit prefix / 20-bit item reference),
  with test vectors shared with `ledger/core/epc.ts`; then stop withholding its EPCs.
- **Shelf rulings** (`ledger_location_map`) need a decision from the lab; until then every
  printed-label scan (`LOC-BACK-A1`…) is held as an unknown location.
- **Second labels.** 5 real items carry a second label the item master has no column for; the
  ledger cannot find an item by it. Needs a contract addition (Dr. Jones).
- **`stock` command rows** are a new `command_context` value (no column changed); Dr. Jones to
  confirm, and the Python reference to read them if the desktop baseline should show counts.
- An item spread over several shelves still shows one place (the latest placement); quantities
  per shelf now sit beside it.
- **No CHECK (quantity >= 0) on `stock_levels`.** The ingester never takes stock below zero (it
  locks the rows and holds what it cannot carry out), and the copy of production holds no negative
  balance, but the cloud app deliberately lets a manager stock out past zero
  (`override_negative`); a constraint would turn that feature into an error. A decision for the lab.
