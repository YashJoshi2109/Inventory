/**
 * The item registry: latest row per item_id wins, plus an identifier index
 * that resolves any scanned value back to its item.
 *
 * The index is what makes the twin work: a barcode scan carrying a GTIN and an
 * RFID observation carrying an SGTIN-96 or GIAI-96 EPC all land on the same
 * item_id.
 */
import type { ItemRow } from "./schema.ts";
import { normalizeItemRow, parseEventId } from "./normalize.ts";
import { normalizeGtin } from "./gs1.ts";
import { decodeEpc, decodeSgtin96, looksLikeEpc } from "./epc.ts";

/** One item_id minted independently on more than one device. */
export interface ItemIdCollision {
  item_id: string;
  /** Every device that wrote an `add` row for it, sorted. */
  devices: string[];
}

export interface Registry {
  byItemId: Map<string, ItemRow>;
  /**
   * item_ids that two or more devices created independently. Latest-row-wins
   * still picks one master row so status can be displayed, but the item is a
   * conflict until an admin says which record is real (Gate 4). Without this,
   * merging two laptops' item masters would let one item silently supersede
   * another and attach its history to the wrong record.
   */
  collisions: ItemIdCollision[];
  /** Resolve a scanned value to an item, or null. Never guesses. */
  resolve(value: string): ItemRow | null;
  /**
   * Every item that has ever recorded this exact identifier (item id, serial,
   * EPC or GTIN) on any of its rows, retired items included, sorted.
   */
  holders(value: string): string[];
  /**
   * Serials and EPCs that two or more live items carry at once (legacy data,
   * or two laptops registering the same tag offline). A scan of one names no
   * item rather than whichever was registered first; the clash is listed for
   * an admin like an id collision.
   */
  clashes: IdentifierClash[];
}

/** One serial or EPC that several live items carry. */
export interface IdentifierClash {
  identifier: string;
  field: "serial_number" | "epc";
  /** The items carrying it, sorted. */
  itemIds: string[];
}

/**
 * SGTIN-96 serials are integers; item masters carry human labels (SN-6789).
 * Compare on the digits, without leading zeros, so both spellings meet.
 */
function serialDigits(serial: string): string {
  return (serial ?? "").replace(/\D/g, "").replace(/^0+(?=\d)/, "");
}

/** Item rows are written under `<device>-I`; the device is what precedes it. */
function itemDevice(eventId: string): string {
  const parsed = parseEventId(eventId);
  return parsed ? parsed.deviceId.replace(/-I$/, "") : "";
}

export function buildRegistry(items: readonly ItemRow[]): Registry {
  // Latest row per item_id wins, ordered by datetime then event_id for stability.
  const ordered = [...items]
    .map(normalizeItemRow)
    .sort((a, b) =>
      a.datetime_utc !== b.datetime_utc
        ? (a.datetime_utc < b.datetime_utc ? -1 : 1)
        : (a.event_id < b.event_id ? -1 : a.event_id > b.event_id ? 1 : 0));

  const byItemId = new Map<string, ItemRow>();
  for (const row of ordered) {
    if (row.item_id) byItemId.set(row.item_id, row);
  }

  // Independent creation: more than one device wrote `add` for the same id.
  // A revise or retire from another device is a legitimate edit, not a clash.
  const addDevices = new Map<string, Set<string>>();
  for (const row of ordered) {
    if (row.action !== "add" || !row.item_id) continue;
    const device = itemDevice(row.event_id);
    if (!device) continue;
    const set = addDevices.get(row.item_id) ?? new Set<string>();
    set.add(device);
    addDevices.set(row.item_id, set);
  }
  const collisions: ItemIdCollision[] = [];
  for (const [item_id, devices] of addDevices) {
    if (devices.size > 1) collisions.push({ item_id, devices: [...devices].sort() });
  }
  collisions.sort((a, b) => (a.item_id < b.item_id ? -1 : a.item_id > b.item_id ? 1 : 0));

  const index = new Map<string, ItemRow>();
  const put = (key: string, item: ItemRow) => {
    const k = (key ?? "").trim().toUpperCase();
    if (k && !index.has(k)) index.set(k, item);
  };
  /** GTIN-14 -> every item carrying it, so an EPC can be told apart by serial. */
  const gtinOwners = new Map<string, ItemRow[]>();
  /** "GTIN-14|serial digits" -> item, or null when two items claim the same pair. */
  const bySerial = new Map<string, ItemRow | null>();

  for (const item of byItemId.values()) {
    put(item.item_id, item);
    put(item.serial_number, item);
    put(item.epc, item);
    if (item.gtin) {
      put(item.gtin, item);
      const g = normalizeGtin(item.gtin);
      if (g) {
        put(g, item);
        gtinOwners.set(g, [...(gtinOwners.get(g) ?? []), item]);
        const digits = serialDigits(item.serial_number);
        if (digits) {
          const key = `${g}|${digits}`;
          bySerial.set(key, bySerial.has(key) ? null : item);
        }
      }
    }
  }

  // A serial or EPC that two live items carry is ambiguous: it resolves to
  // neither, and is reported, rather than quietly naming the older item.
  const live = new Map<string, { field: IdentifierClash["field"]; ids: Set<string> }>();
  for (const item of byItemId.values()) {
    if (item.action === "retire") continue;
    for (const field of ["serial_number", "epc"] as const) {
      const k = (item[field] ?? "").trim().toUpperCase();
      if (!k) continue;
      const entry = live.get(k) ?? { field, ids: new Set<string>() };
      entry.ids.add(item.item_id);
      live.set(k, entry);
    }
  }
  const clashes: IdentifierClash[] = [...live]
    .filter(([, e]) => e.ids.size > 1)
    .map(([identifier, e]) => ({ identifier, field: e.field, itemIds: [...e.ids].sort() }))
    .sort((a, b) => (a.identifier < b.identifier ? -1 : a.identifier > b.identifier ? 1 : 0));
  const ambiguous = new Set(clashes.map((c) => c.identifier));

  // Identifiers an item carried on an earlier row (a relabelled EPC, a
  // replaced GTIN) still name it: scans made under the old code stay in its
  // history. Current identifiers were indexed first, so they win any overlap.
  // The reference folds identifiers from every row of an item the same way.
  const owners = new Map<string, Set<string>>();
  for (const row of ordered) {
    const latest = byItemId.get(row.item_id);
    if (!latest) continue;
    const g = row.gtin ? normalizeGtin(row.gtin) : null;
    for (const value of [row.item_id, row.serial_number, row.epc, row.gtin, g ?? ""]) {
      const k = (value ?? "").trim().toUpperCase();
      if (!k) continue;
      put(k, latest);
      const set = owners.get(k) ?? new Set<string>();
      set.add(row.item_id);
      owners.set(k, set);
    }
  }

  function resolve(value: string): ItemRow | null {
    const v = (value ?? "").trim().toUpperCase();
    if (!v) return null;

    if (ambiguous.has(v)) return null;
    const direct = index.get(v);
    if (direct) return direct;

    // A short GTIN normalizes up to GTIN-14.
    const g = normalizeGtin(v);
    if (g) {
      const byGtin = index.get(g);
      if (byGtin) return byGtin;
    }

    // An SGTIN-96 EPC carries a GTIN and a serial inside it. The serial is
    // what tells two units of the same product apart, so it is consulted
    // first; several items sharing a GTIN are never collapsed onto whichever
    // claimed it first.
    if (looksLikeEpc(v)) {
      // GIAI-96: the asset itself. The GIAI is one value, so either the item
      // master records it -- as the EPC, the serial or the item id -- or we do
      // not know this asset. Falling back to the company prefix would attach a
      // reader's history to whatever else the lab bought on that prefix.
      const epc = decodeEpc(v);
      if (epc?.scheme === "giai96") return ambiguous.has(epc.giai) ? null : index.get(epc.giai) ?? null;

      const decoded = decodeSgtin96(v);
      if (decoded) {
        const exact = bySerial.get(`${decoded.gtin}|${serialDigits(decoded.serial)}`);
        if (exact) return exact;
        if (exact === null) return null;          // two items claim this GTIN+serial
        // No serial match. The GTIN alone is an answer only when it names one
        // item; between several units of the same product we do not guess.
        const owners = gtinOwners.get(decoded.gtin) ?? [];
        if (owners.length === 1) return owners[0];
      }
    }

    return null;
  }

  return {
    byItemId, collisions, resolve, clashes,
    holders: (value) => [...(owners.get((value ?? "").trim().toUpperCase()) ?? [])].sort(),
  };
}
