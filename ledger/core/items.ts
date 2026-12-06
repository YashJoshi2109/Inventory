/**
 * The item master's write side: ids, validation, and the rows a create,
 * revise, retire, restore or relabel appends.
 *
 * Every change is a new row (manual section 2.1: "One row per item event.
 * Latest row per item_id wins."). Nothing here edits or removes a row, and
 * nothing here performs I/O: the service appends what these functions build.
 *
 * Some changes need a reason or a link the item master has no column for (a
 * retire's reason, which temporary label a tag replaced). Those travel as an
 * ordinary `command` event beside the item row, so they sync and are audited
 * like every other row without changing the contract's columns.
 */
import type { ItemAction, ItemRow } from "./schema.ts";
import type { EventFields } from "./rfidImport.ts";
import type { Registry } from "./registry.ts";
import { normalizeGtin, parseGs1 } from "./gs1.ts";
import { decodeEpc } from "./epc.ts";
import { identifierShape, isTemporaryLabel } from "./codes.ts";

// -- item ids ---------------------------------------------------------------

/**
 * ITM-<install>-<n>, the format the baseline's ledger.py mints and the cloud
 * app's migration 014 stores (backend/app/core/ledger_envelope.py,
 * format_item_id). The install's name is in the id for the reason it is in an
 * event_id: a counter nobody owns gets used by everybody, and the old
 * ITM-<n> was minted as ITM-0001 on every laptop.
 */
export const ITEM_ID_PREFIX = "ITM";
/** A minimum width, not a ceiling. */
export const ITEM_ID_PAD = 4;

/** The install's part of an item_id: FA7535 for INV-FA7535; a hand-set id is used whole. */
export function itemMinter(deviceId: string): string {
  const d = (deviceId ?? "").trim().toUpperCase();
  if (!d) throw new Error("an item_id needs the install that minted it");
  return d.startsWith("INV-") && d.length > 4 ? d.slice(4) : d;
}

export function formatItemId(deviceId: string, n: number): string {
  if (!Number.isInteger(n) || n < 1) throw new Error(`item numbers start at 1, got ${n}`);
  return `${ITEM_ID_PREFIX}-${itemMinter(deviceId)}-${String(n).padStart(ITEM_ID_PAD, "0")}`;
}

/** -> minter and number; the minter is "" for a legacy ITM-0001. Null when not an item id. */
export function parseItemId(itemId: string): { minter: string; n: number } | null {
  const s = (itemId ?? "").trim().toUpperCase();
  const dash = s.lastIndexOf("-");
  if (dash < 0) return null;
  const head = s.slice(0, dash);
  const tail = s.slice(dash + 1);
  if (!/^\d+$/.test(tail)) return null;
  if (head === ITEM_ID_PREFIX) return { minter: "", n: Number(tail) };
  if (!head.startsWith(`${ITEM_ID_PREFIX}-`) || head.length === ITEM_ID_PREFIX.length + 1) return null;
  return { minter: head.slice(ITEM_ID_PREFIX.length + 1), n: Number(tail) };
}

/** The next id this install mints: one past the highest it has minted. */
export function nextItemId(items: readonly ItemRow[], deviceId: string): string {
  const mine = itemMinter(deviceId);
  let highest = 0;
  for (const row of items) {
    const p = parseItemId(row.item_id);
    if (p && p.minter === mine) highest = Math.max(highest, p.n);
  }
  return formatItemId(deviceId, highest + 1);
}

// -- categories ---------------------------------------------------------------

/**
 * The catalog sheet's Category dropdown, in its order (catalog/layout.py in
 * the baseline). Items imported from the sheet already carry these, so the
 * form offers the same words rather than a second vocabulary.
 */
export const LAB_CATEGORIES: readonly string[] = Object.freeze([
  "Computers and monitors", "Networking", "RFID and barcode", "Cameras and drones",
  "Test and measurement", "Electronic parts", "Cables and power", "Tools", "Safety gear",
  "Supplies", "Empty bins and cases", "Furniture", "Other",
]);

/** The sheet's categories, then every other one the item master already uses, sorted. */
export function knownCategories(items: readonly ItemRow[]): string[] {
  const base = new Set(LAB_CATEGORIES.map((c) => c.toLowerCase()));
  const extra = new Set<string>();
  for (const r of items) {
    const c = (r.category ?? "").trim();
    if (c && !base.has(c.toLowerCase())) extra.add(c);
  }
  return [...LAB_CATEGORIES, ...[...extra].sort((a, b) => a.localeCompare(b))];
}

// -- validation ---------------------------------------------------------------

export const DESCRIPTION_MAX = 200;
export const CATEGORY_MAX = 60;
export const SERIAL_MAX = 64;
/** EPC bank lengths in hex digits: 96, 128 and 256 bits all occur in the lab. */
const EPC_HEX = /^(?:[0-9A-F]{24}|[0-9A-F]{32}|[0-9A-F]{64})$/;

export interface ItemDraft {
  description: string;
  category: string;
  gtin: string;
  serial_number: string;
  epc: string;
}

export type ItemField = keyof ItemDraft;
export interface FieldError { field: ItemField; message: string }

export type DraftCheck =
  | { ok: true; value: ItemDraft }
  | { ok: false; errors: FieldError[] };

/**
 * Check and normalize a draft. `itemId` is the item being revised, so its own
 * identifiers do not count as taken. Identifiers that already name another
 * item are refused: two items answering to one scan is a history that attaches
 * to whichever was registered first. A GTIN alone is not unique (several units
 * of one product), so only serials and EPCs are checked.
 */
export function checkItemDraft(draft: Partial<ItemDraft>, registry: Registry, itemId = "", current?: ItemRow): DraftCheck {
  const errors: FieldError[] = [];
  const description = (draft.description ?? "").trim();
  const category = (draft.category ?? "").trim();
  const rawGtin = (draft.gtin ?? "").trim();
  const serial = (draft.serial_number ?? "").trim().toUpperCase();
  const epc = (draft.epc ?? "").trim().toUpperCase();

  if (!description) errors.push({ field: "description", message: "a description is required" });
  if (description.length > DESCRIPTION_MAX) errors.push({ field: "description", message: `at most ${DESCRIPTION_MAX} characters` });
  if (category.length > CATEGORY_MAX) errors.push({ field: "category", message: `at most ${CATEGORY_MAX} characters` });

  let gtin = "";
  if (rawGtin) {
    const g = normalizeGtin(rawGtin) ?? parseGs1(rawGtin)?.gtin ?? null;
    if (!g) errors.push({ field: "gtin", message: `'${rawGtin}' fails the GTIN check digit (Companion Book 3.2)` });
    else gtin = g;
  }
  if (serial.length > SERIAL_MAX) errors.push({ field: "serial_number", message: `at most ${SERIAL_MAX} characters` });
  if (epc && !EPC_HEX.test(epc)) errors.push({ field: "epc", message: "an EPC is 24, 32 or 64 hexadecimal digits" });

  const taken = (value: string, field: ItemField) => {
    if (!value) return;
    const owner = holderOf(registry, value, itemId);
    if (owner) {
      errors.push({ field, message: takenMessage(value, owner) });
    }
  };
  // A revision checks only the identifiers it changes. One the item already
  // carries is not re-judged: legacy rows, or two laptops that registered the
  // same tag offline, can leave an identifier on two items, and that clash is
  // reported (Registry.clashes) rather than freezing both items' other fields.
  const changed = (field: "serial_number" | "epc", value: string) =>
    !current || (current[field] ?? "").trim().toUpperCase() !== value;
  if (!errors.some((e) => e.field === "serial_number") && changed("serial_number", serial)) taken(serial, "serial_number");
  if (!errors.some((e) => e.field === "epc") && changed("epc", epc)) taken(epc, "epc");

  return errors.length ? { ok: false, errors } : { ok: true, value: { description, category, gtin, serial_number: serial, epc } };
}

/**
 * Another item that has recorded this exact identifier on any of its rows,
 * now or before a relabel, retired or not; null when none has. Exact, not
 * resolve(): resolve() may answer an SGTIN by its GTIN alone, which would
 * refuse a second unit of a product as if it were a duplicate.
 *
 * Historical and retired holders count: an identifier names one item for
 * the life of the ledger, because every scan ever made under it resolves to
 * that item. Giving it to a second item would hand the second item the first
 * one's history.
 */
export function holderOf(registry: Registry, value: string, exceptItemId = ""): ItemRow | null {
  for (const id of registry.holders(value)) {
    if (id === exceptItemId) continue;
    const row = registry.byItemId.get(id);
    if (row) return row;
  }
  return null;
}

/**
 * Live items, other than this one, that now carry one of this item's serial
 * or EPC: what blocks restoring a retired item without creating a clash.
 */
export function liveHoldersOf(registry: Registry, row: ItemRow): { identifier: string; owner: ItemRow }[] {
  const out: { identifier: string; owner: ItemRow }[] = [];
  for (const value of [row.serial_number, row.epc]) {
    const v = (value ?? "").trim().toUpperCase();
    if (!v) continue;
    for (const id of registry.holders(v)) {
      const owner = registry.byItemId.get(id);
      if (!owner || id === row.item_id || owner.action === "retire") continue;
      if (owner.serial_number.toUpperCase() === v || owner.epc.toUpperCase() === v) out.push({ identifier: v, owner });
    }
  }
  return out;
}

function takenMessage(value: string, owner: ItemRow): string {
  return `${value} already identifies ${owner.item_id} (${owner.description})`
    + (owner.action === "retire" ? ", which is retired: an identifier is never reused, or that item's history would move with it" : "");
}

/** What a scanned or typed EPC is, in words, for the form's live preview. */
export function describeEpc(epc: string): string {
  const v = (epc ?? "").trim().toUpperCase();
  if (!v) return "";
  if (!EPC_HEX.test(v)) return "not an EPC: 24, 32 or 64 hexadecimal digits";
  const d = decodeEpc(v);
  if (d?.scheme === "sgtin96") return `SGTIN-96: GTIN ${d.gtin}, serial ${d.serial}`;
  if (d?.scheme === "giai96") return `GIAI-96: asset ${d.giai}`;
  return "an EPC that is neither SGTIN-96 nor GIAI-96 (a chip's own number): stored as written";
}

// -- rows -----------------------------------------------------------------------

/** An item row before the store gives it event_id and datetime_utc. */
export type ItemFields = Omit<ItemRow, "event_id" | "datetime_utc" | "action"> & { action: ItemAction };

export function itemFields(itemId: string, action: ItemAction, d: ItemDraft, user: string): ItemFields {
  return { item_id: itemId, action, description: d.description, category: d.category, gtin: d.gtin, serial_number: d.serial_number, epc: d.epc, user };
}

/** The current master row as a draft, for a revision that changes some fields. */
export function draftOf(row: ItemRow): ItemDraft {
  return { description: row.description, category: row.category, gtin: row.gtin, serial_number: row.serial_number, epc: row.epc };
}

/**
 * Item lifecycle verbs written as `command` events beside the item row:
 * retire (with its reason), restore (un-retire) and relabel (the link from a
 * temporary label to its permanent identifier). Status ignores them; they are
 * the audit trail the item master has no column for.
 */
export const ITEM_COMMANDS = ["retire", "restore", "relabel"] as const;
export type ItemCommand = (typeof ITEM_COMMANDS)[number];

export function itemCommandFields(command: ItemCommand, itemId: string, user: string, notes: string, value = itemId): EventFields {
  return { event_type: "command", value, user, command_context: command, notes: notes.trim() ? `item_id=${itemId}; ${notes.trim()}` : `item_id=${itemId}` };
}

// -- relabel ---------------------------------------------------------------------

export interface RelabelPlan {
  item: ItemRow;
  /** Which identifier the new code becomes. */
  field: "gtin" | "epc";
  value: string;
  draft: ItemDraft;
  /** The code the person scanned first, kept resolvable on the revised row. */
  from: string;
}

/**
 * Give an item its permanent identifier (requirements gap 11). The person
 * scans the code it carries now (usually a temporary T- label) and then the
 * new EPC or GTIN. The revise row keeps every existing identifier, so the old
 * label still finds the item, and adds the new one; a code that already names
 * another item is refused.
 */
export function planRelabel(registry: Registry, fromCode: string, toCode: string): RelabelPlan {
  const from = (fromCode ?? "").trim().toUpperCase();
  const to = (toCode ?? "").trim();
  const item = registry.resolve(from);
  if (!item) throw new Error(`${from || "that code"} identifies no item: scan the label the item carries now`);
  if (item.action === "retire") throw new Error(`${item.item_id} is retired: restore it before relabelling`);
  const shape = identifierShape(to);
  let field: "gtin" | "epc";
  let value: string;
  if ((shape.shape === "gtin" || shape.shape === "gs1") && shape.gtin) { field = "gtin"; value = shape.gtin; }
  else if (shape.shape === "sgtin96" || shape.shape === "giai96" || shape.shape === "tag-epc") { field = "epc"; value = to.toUpperCase(); }
  else if (isTemporaryLabel(to)) throw new Error(`${to} is another temporary label: relabel to an RFID tag or a GTIN barcode`);
  else throw new Error(`${to || "that code"} is not an EPC or a GTIN with a valid check digit`);

  const owner = field === "epc" ? holderOf(registry, value, item.item_id) : null;
  if (owner) {
    throw new Error(takenMessage(value, owner));
  }
  if (item[field] === value) throw new Error(`${item.item_id} already carries ${value}`);
  return { item, field, value, from, draft: { ...draftOf(item), [field]: value } };
}
