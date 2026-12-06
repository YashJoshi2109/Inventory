# The cloud app as a ledger device (plan Phase 5)

**Status, 2026-12-06:** built and tested (pytest on PostgreSQL, vitest, Playwright against a
local backend seeded from a fixture), rehearsed on a restored copy of production. Not deployed:
it goes live when the pull request is merged, and publishes nothing until an admin runs the
backfill.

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

## The other direction (Phase 5, read-only)

- `GET /api/v1/ledger/activity` — rows from phones and laptops (not the cloud's own), newest
  first, each matched to a cloud item by ledger id or barcode (any GTIN length). With `item_id`,
  that item's rows and its latest whereabouts scan.
- Cloud app: **Ledger** page (activity + shelf mapping) and an **In the offline ledger** card on
  each item.
- Nothing changes Postgres stock. Two-way reconciliation (a ledger scan moving cloud stock) is
  not built: the ledger tracks whereabouts, the cloud tracks quantities, and turning one into the
  other needs rules nobody has agreed. The conflict queue, which is derived on each device, still
  covers cloud + phone + desktop (a phone placement contradicting a cloud move inside the window is
  queued; `service/__tests__/cloudInventory.test.ts`).

## Production rollout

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

The database was dropped afterwards; only counts were kept.

## Follow-ups

- **Relabel.** Every real item's only label is a 22-hex `E280…` value with placeholder-looking
  digit runs: not a GTIN and not a valid EPC. They work as serials, but the lab should relabel.
- **Fix the cloud SGTIN-96 encoder** (partition 5 is a 24-bit prefix / 20-bit item reference),
  with test vectors shared with `ledger/core/epc.ts`; then stop withholding its EPCs.
- **Shelf rulings** (`ledger_location_map`) need a decision from the lab.
- An item spread over several shelves shows one (the latest placement); the ledger has no
  multi-shelf status. A question for Dr. Jones.
- Two-way reconciliation of stock from ledger scans (see above).
