/**
 * The lab's physical vocabulary: the places and shelves that have barcodes on
 * them, and the four commands on the station sheet.
 *
 * These codes are not ours to choose. They are printed on labels stuck to the
 * shelves in Woolf Hall 411 and laminated on the station command sheet
 * (5S Lab Inventory, 2026-10-13). Code that disagrees with a printed label is
 * wrong, so this file is the one place the vocabulary lives and
 * core/__tests__/locations.test.ts holds it to the labels.
 */

/** The 15 place labels, code -> the name printed beside it. */
export const LAB_PLACES: Readonly<Record<string, string>> = Object.freeze({
  "LOC-ZONE-A": "Door",
  "LOC-ZONE-B": "Conveyor",
  "LOC-ZONE-C": "Front North",
  "LOC-ZONE-D": "Back South / Storage",
  "LOC-BACK-SHELVES": "Back shelves",
  "LOC-BACK-BOOKCASE": "Back bookcase",
  "LOC-FRONT-RACKS": "Front racks",
  "LOC-WINDOW-BENCH": "Window bench",
  "LOC-HVAC-BENCH": "HVAC bench",
  "LOC-BREAKER-TABLE": "Computer table by the breaker",
  "LOC-COMPUTER-DESKS": "Computer desks",
  "LOC-GREEN-SCREEN": "Green screen table",
  "LOC-RFID-DESK": "RFID desk",
  "LOC-CONVEYOR-INSIDE": "Inside the conveyor",
  "LOC-UNDER-BEDS": "Under the hospital beds",
});

/** The back shelf grid: rows A-G, six levels each. "Shelves that don't exist just leave a spare label." */
export const BACK_SHELF_ROWS = ["A", "B", "C", "D", "E", "F", "G"] as const;
export const BACK_SHELF_LEVELS = [1, 2, 3, 4, 5, 6] as const;

/** LOC-BACK-A1 .. LOC-BACK-G6, labelled as the Zebra stock prints them. */
export function backShelfLocations(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const row of BACK_SHELF_ROWS) {
    for (const level of BACK_SHELF_LEVELS) {
      out[`LOC-BACK-${row}${level}`] = `Back shelves ${row}-${level}`;
    }
  }
  return out;
}

/** Every scannable location: the places, then the back shelves. */
export const LAB_LOCATIONS: Readonly<Record<string, string>> =
  Object.freeze({ ...LAB_PLACES, ...backShelfLocations() });

/**
 * The station command sheet. A command lasts until CMD-DONE; check-out and
 * return also end after five idle minutes.
 */
export const COMMAND_CODES: Readonly<Record<string, CommandVerb>> = Object.freeze({
  "CMD-CHECKOUT": "checkout",
  "CMD-RETURN": "return",
  "CMD-CYCLE-COUNT": "cycle-count",
  "CMD-DONE": "done",
});

export type CommandVerb = "checkout" | "return" | "cycle-count" | "done";

/** "check-out and return also end after 5 idle minutes" — the sheet, verbatim. */
export const COMMAND_IDLE_SECONDS = 300;

/**
 * A cycle count with no scan for this long ends unwritten: the reference's
 * COUNT_IDLE_SECONDS (inventory_ledger/app.py), half an hour.
 */
export const COUNT_IDLE_SECONDS = 1800;

/**
 * A scanned value as a location code. The cloud app prints its shelf labels
 * as `LOC:A1` (a colon); the ledger's grammar, and every printed lab label, is
 * `LOC-A1` (manual section 2.2). Both mean the same code, so the colon form is
 * read as the hyphen form here, in one place: the scanner, the catalog merge
 * and "Test a scan" (core/codes.ts legacyLocationAlias) all call this.
 * `LOC:LOC-BACK-A1` is `LOC-BACK-A1`, not `LOC-LOC-BACK-A1`. Anything else is
 * returned upper-cased and otherwise unchanged.
 */
export function canonicalLocationCode(raw: string): string {
  const v = (raw ?? "").trim().toUpperCase();
  const m = /^LOC:\s*([A-Z0-9][A-Z0-9:-]*)$/.exec(v);
  if (!m) return v;
  const rest = m[1].replace(/:/g, "-");
  return rest.startsWith("LOC-") ? rest : `LOC-${rest}`;
}

/**
 * The cloud app's places, as GET /api/v1/ledger/locations serves them:
 * code -> label, and each printed value (upper-cased) -> the code it means.
 */
export interface LocationCatalog {
  locations: Record<string, string>;
  aliases: Record<string, string>;
  /** The cloud app's own device id: the one device whose stock rows count (core/stock.ts). */
  cloud_device_id?: string;
}

/**
 * Places this device knows, plus the cloud's. A code already configured keeps
 * its own label: the printed name on a lab label outranks the cloud's name for
 * it. Aliases are kept only when they point at a code in the result.
 */
export function mergeLocationCatalog(
  base: Readonly<Record<string, string>>, catalog: LocationCatalog | null | undefined,
): { locations: Record<string, string>; aliases: Record<string, string> } {
  const locations: Record<string, string> = { ...base };
  const known = new Set(Object.keys(base).map((c) => c.trim().toUpperCase()));
  for (const [code, label] of Object.entries(catalog?.locations ?? {})) {
    const key = canonicalLocationCode(code);
    if (!/^LOC-[A-Z0-9-]+$/.test(key) || known.has(key)) continue;
    locations[key] = String(label);
    known.add(key);
  }
  const aliases: Record<string, string> = {};
  for (const [value, code] of Object.entries(catalog?.aliases ?? {})) {
    const target = canonicalLocationCode(code);
    if (known.has(target)) aliases[(value ?? "").trim().toUpperCase()] = target;
  }
  return { locations, aliases };
}

/** The verb a scanned code commands, or null when it is not a command. */
export function commandFor(code: string): CommandVerb | null {
  return COMMAND_CODES[(code ?? "").trim().toUpperCase()] ?? null;
}
