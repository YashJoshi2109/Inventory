# Reference status algorithm (vendored)

The Python status algorithm from `sear-labs/raid-ledger-baseline`, branch
`integration/jones-acceptance`, commit `7ace810` (331 Python tests green on
that commit). Copied verbatim:

- `ledger.py` - the shared helpers (`normalize_gtin`, `decode_sgtin96`, ...)
  the algorithm imports;
- `inventory_ledger/status_algorithm.py` - `replay`, the pure function of the
  ledgers.

**This is not our code. Do not edit it.** A bug found here is recorded, not
fixed, exactly as for `../reference-baseline/`.

## Why it is here

`reference-baseline/` is Jones's July program, which has no `amend`, no
confirmations, no conflict queue and no RFID blend. The integration branch
added all of those, and the TypeScript engine (`core/status.ts`) ports them.
`scripts/xval_golden.py` runs every scenario under `fixtures/golden/` through
this `replay`, and `npm run crossvalidate` compares the result with
`computeStatus` field by field. If the two engines ever disagree about a
golden scenario, CI fails.

## Findings recorded against this copy

- `replay` raises `KeyError: 'last'` when an item's only event is an RFID
  observation below `rfid_min_confidence`: the item's state is created before
  the threshold check skips the row, and the output loop reads `st["last"]`.
  The default threshold is 0.0, so a shipped config never reaches it. The
  TypeScript engine reports such an item as never seen.
