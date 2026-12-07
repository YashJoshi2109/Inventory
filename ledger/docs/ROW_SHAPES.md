# Rows this program writes

Every change is an appended row in one of the two canonical ledgers
(`LAB_SELF_HOSTING_MANUAL.md` section 2). No column is added and no event type
is invented: anything the contract has no column for travels in `notes` as
`key=value` pairs separated by `; `. This is the list a reader of the ledgers,
such as the cloud ingester, needs: one entry per row shape, with the columns
that carry meaning. Blank columns are omitted below.

`event_id`, `device_id`, `seq` and `datetime_utc` are filled by the store on
every event row (`event_id = device_id-seq`, seq zero-padded to six), and
`event_id` and `datetime_utc` on every item row (`event_id = <device>-I-seq`).
One exception: an `observation` row's `datetime_utc` is its `window_end_utc`,
when it happened, not when it was written, so an imported file or a reader
outbox drained after a restart never outranks a newer scan in the
deterministic order. A row that pairs with another (an item row and its
`retire`/`restore`/`relabel` command) is written in the same transaction.
`avg_rssi_dbm` (one place) and `confidence` (two) are rounded as the
reference's f-strings round: on the exact value, ties to even.

## Item master (`items_<device>.csv`)

| Flow | `action` | Columns | Gate |
|---|---|---|---|
| Register | `add` | `item_id = ITM-<install>-<n>` (see below), `description`, `category`, `gtin` (GTIN-14, check digit verified), `serial_number`, `epc` (24, 32 or 64 hex), `user` | none |
| Edit | `revise` | every field, the changed ones new | admin PIN |
| Relabel | `revise` | every field, plus the new `epc` or `gtin`; the old serial (the `T-` label) is kept, so it still resolves | admin PIN |
| Retire | `retire` | every field carried over from the current row | admin PIN |
| Restore | `revise` | every field carried over; the latest row wins, so the item is active again | admin PIN |

`item_id` is `ITM-<install>-<n>`: the install is the device id without an
`INV-` prefix, `n` is one past the highest this install has minted, padded to
four. It is the shape `backend/migrations/versions/014_item_ledger_id.py` and
the baseline's `format_item_id` mint, so two laptops working offline never
mint the same id. Rows written before this change keep their `ITM-NNNN` ids.

### Identifiers are reserved for the life of the ledger

A serial or EPC names one item for good. Every scan ever made under it
resolves to that item, including after a relabel moves the item to a new code
and after the item is retired, so the code is never given to another item: a
new item, an edit or a relabel that would take it is refused with the holder's
name. Restoring a retired item is refused while another live item carries one
of its codes. Legacy rows, or two laptops registering one tag offline, can
still leave a code on two live items; such a code resolves to neither and is
listed under Health as an `identifier-clash` until one item is relabelled. A
revision checks only the identifiers it changes. GTINs are product codes, not
unit codes, and are shared freely.

## Event log (`log_<device>.csv`)

| Flow | `event_type` | `value` | `location_context` | `command_context` | Other columns |
|---|---|---|---|---|---|
| Retire reason | `command` | item_id | | `retire` | `user`; `notes = item_id=<id>; <reason>` |
| Restore reason | `command` | item_id | | `restore` | `user`; `notes = item_id=<id>; <reason>` |
| Relabel link | `command` | the new EPC or GTIN | | `relabel` | `user`; `notes = item_id=<id>; from=<old code>; epc=<new>` (or `gtin=`) |
| Cycle count start | `command` | `CMD-CYCLE-COUNT` | the counted place | `cycle-count` | `user` (unchanged) |
| Cycle count scan | `gtin` / `epc` | the scanned code | the counted place | `count` | `user` (unchanged) |
| Missing verdict | `command` | item_id | the counted place | `missing` | `user`; `notes = not scanned in the cycle count started <utc>` |
| Cycle count end | `command` | `CMD-DONE` | the counted place | `done` | `user`; `notes = <n> counted; <m> missing`. At the keyboard it is written when the person accepts the summary; from a handheld its CMD-DONE writes it straight away, with the missing rows, in one transaction. A count with no scan for 30 minutes ends with neither. |
| Handheld scan (bridge `/api/scan`) | `epc` / `gtin` | the code | from the place armed on that handheld (each reader id is its own station, apart from the keyboard's) | `place`, `checkout`, ... as any scan | `user`, `reader_id`, `antenna_id`, `avg_rssi_dbm` (1 dp), `read_count`, `window_start_utc`, `window_end_utc`; `notes = tid=<TID>` when given |
| RFID appeared / moved / lost (live reader) | `observation` | EPC | zone code (`LOC-...`); `antenna-<n>` for an unmapped antenna; blank when lost | | `user` blank, `reader_id`, `antenna_id`, `avg_rssi_dbm` (blank when lost), `read_count`, `window_start_utc`, `window_end_utc`, `confidence` (0..1, 2 dp), `notes = appeared` / `moved` / `lost` |
| RFID import, ItemTest | `observation` | EPC | zone from the antenna map, or the zone the operator chose | | as above, `user` = the operator, `reader_id` = the handheld (default `impinj-itemtest`), window stamps from the file |
| RFID import, Zebra summary | `observation` | EPC | the zone the operator chose | | `user` = operator, `reader_id` default `zebra-mc3300r`, `read_count` = the file's COUNT, `antenna_id` blank, `notes = batch:zebra` |
| RFID settings change | `command` | `1=LOC-ZONE-A; 2=...` (the antenna map, sorted) | | `antenna_map` | `user`; `notes = tuning: w1=0.1; w2=1.5; ...` |

Status reads the `missing` command row as the reference reads its own count
verdict (the item becomes `unknown`, labelled "missing from <place> (cycle
count)"). The reference itself writes that verdict with `event_type=count`,
which is outside the contract enum; `fixtures/golden/cycle-count-missing`
records the difference. The other command rows are audit only and move
nothing.

## Not in the ledger

- Raw RFID reads: `data/raw_rfid/<device>_<YYYYMMDD>.csv` on the desktop
  (columns `datetime_utc, epc, antenna, rssi_dbm, reader_id, source, tid,
  count`), an IndexedDB database in a browser. Never synced, never merged
  (manual section 2.4).
- Item photos taken on a phone: that phone's IndexedDB only.
- The live reader's window state, and the desktop's outbox
  (`data/rfid_outbox.jsonl`) of rows the page has not yet written. The file
  starts with a random outbox id; the page records, per outbox id, the last
  entry it wrote, in the same IndexedDB transaction as the rows, so a
  redelivered entry is skipped rather than written twice, and a lost outbox
  file starts a new record instead of colliding with the old one. A read or
  scan refused for what it is (a bad field) is dropped; a store failure leaves
  it in the outbox to be written on the next attempt.
- Rows dated more than five minutes after the present: an import leaves such
  reads out by line, and status sets such rows aside (Health lists them), so
  a device with a fast clock cannot pin an item until that date.
