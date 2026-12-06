/**
 * What goes on a printed label, and what a scanned value is.
 *
 * Two jobs that must agree with each other and with the scanner parsing in
 * gs1.ts, epc.ts and locations.ts: a label this file designs has to come back
 * as the same thing when it is scanned. core/__tests__/codes.roundtrip.test.ts
 * draws every kind of label, decodes it with ZXing and classifies the result.
 *
 * Label formats, and why:
 *
 *   place / shelf   Code 128 of the code (LOC-BACK-A1), as the reference
 *                   station prints it (catalog/make_place_labels.py), plus a
 *                   QR code of the same text for phone cameras.
 *   command         Code 128 and QR of CMD-..., as the reference station's
 *                   command sheet (catalog/make_command_sheet.py).
 *   item, GTIN      Code 128 set C of the GTIN-14 -- byte for byte the cloud
 *                   app's label (backend barcode_service) -- and a QR of the
 *                   GS1 Digital Link https://rfid.uta.edu/01/<gtin>/21/<serial>,
 *                   the cloud app's QR. Both apps resolve both. GS1-128
 *                   ((01) then (21)) is offered for GS1 scanners.
 *   item, no GTIN   Code 128 and QR of the serial (T-0042, SEAR001, a tag
 *                   serial such as E280...) or, failing that, the EPC.
 *
 * Pure: no clock, no I/O, no dependency (core/__tests__/purity.test.ts).
 */
import { encodeCode128, encodeGs1128, isCode128Encodable, type Code128Symbol } from "./code128.ts";
import { encodeQr, qrFits, type QrSymbol } from "./qr.ts";
import { normalizeGtin, parseGs1 } from "./gs1.ts";
import { decodeEpc, looksLikeEpc } from "./epc.ts";
import { COMMAND_CODES, COMMAND_IDLE_SECONDS, canonicalLocationCode, type CommandVerb } from "./locations.ts";

/** The resolver domain the cloud app prints in its item QR codes. Text on a label; never requested. */
export const DIGITAL_LINK_BASE = "https://rfid.uta.edu";

// -- commands -------------------------------------------------------------------

export interface CommandSheetEntry {
  code: string;
  verb: CommandVerb;
  /** A short name for the action. */
  title: string;
  /** What the person holding the sheet is told, from the reference station's commands.py. */
  meaning: string;
  /** The order of scans, as the station runs it. */
  sequence: string[];
}

/**
 * The command sheet: exactly the codes locations.ts COMMAND_CODES defines, in
 * the sheet's order. Meanings follow the reference station's commands.py,
 * except where this program does something narrower, which is said.
 */
export const COMMAND_SHEET: readonly CommandSheetEntry[] = Object.freeze([
  {
    code: "CMD-CHECKOUT", verb: "checkout", title: "Check out",
    meaning: "The next items you scan are checked out to you, until CMD-DONE "
      + `or ${COMMAND_IDLE_SECONDS / 60} idle minutes.`,
    sequence: ["CMD-CHECKOUT", "item", "item", "CMD-DONE"],
  },
  {
    code: "CMD-RETURN", verb: "return", title: "Return",
    meaning: "The next items you scan are returned, until CMD-DONE "
      + `or ${COMMAND_IDLE_SECONDS / 60} idle minutes. Scan a shelf after to put them away.`,
    sequence: ["CMD-RETURN", "item", "item", "CMD-DONE"],
  },
  {
    code: "CMD-CYCLE-COUNT", verb: "cycle-count", title: "Count a place",
    meaning: "Scan the place's label first, then this, then everything you find there. "
      + "CMD-DONE ends the count.",
    sequence: ["shelf", "CMD-CYCLE-COUNT", "item", "item", "CMD-DONE"],
  },
  {
    code: "CMD-DONE", verb: "done", title: "Done",
    meaning: "Ends check-out, return or a count, and clears an armed shelf.",
    sequence: ["CMD-DONE"],
  },
]);

/** Every code the sheet prints is one the core acts on, and the reverse. */
export function commandSheetIsComplete(): boolean {
  const printed = COMMAND_SHEET.map((c) => c.code).sort();
  const known = Object.keys(COMMAND_CODES).sort();
  return printed.length === known.length && printed.every((c, i) => c === known[i]
    && COMMAND_CODES[c] === COMMAND_SHEET.find((e) => e.code === c)!.verb);
}

// -- legacy shelf labels ------------------------------------------------------------

/**
 * The cloud app printed its shelf labels as `LOC:A1` (a colon) before the
 * ledger's grammar settled on `LOC-A1`. Returns the ledger form for a legacy
 * label, or null when `raw` is not one. The reading itself is
 * core/locations.ts canonicalLocationCode, so the scanner and "Test a scan"
 * read the old labels the same way.
 */
export function legacyLocationAlias(raw: string): string | null {
  const v = (raw ?? "").trim().toUpperCase();
  const code = canonicalLocationCode(v);
  return code !== v ? code : null;
}

// -- item identifier shapes -----------------------------------------------------------

export type IdentifierShape =
  | "gtin"            // a bare GTIN-8/12/13/14 with a valid check digit
  | "gs1"             // a GS1 element string or Digital Link carrying a GTIN
  | "sgtin96"         // 24 hex, header 0x30
  | "giai96"          // 24 hex, header 0x34
  | "tag-epc"         // 24 hex that is neither scheme: a chip's factory EPC (E28...)
  | "tag-serial"      // 16-32 hex that is not 24 long: a tag serial printed as a barcode
  | "temp-label"      // the lab's temporary item label, T-0042 (catalog/layout.py)
  | "lab-label"       // another lab-printed label: SEAR001, SN-0001, ITM-0001
  | "unknown";

export interface ShapeReading {
  shape: IdentifierShape;
  /** Plain words for the shape, for a person. */
  label: string;
  gtin?: string;
  serial?: string;
}

const LAB_LABEL = /^(SEAR-?\d{1,6}|SN-\d{1,8}|ITM-\d{1,6})$/i;
const TEMP_LABEL = /^T-\d{4,6}$/i;

/** The temporary label for number n, as the reference prints it: T-0042. */
export function temporaryLabel(n: number): string {
  return `T-${String(Math.max(0, Math.floor(n))).padStart(4, "0")}`;
}

/** True for a temporary item label, T-0001 and on. */
export function isTemporaryLabel(value: string): boolean {
  return TEMP_LABEL.test((value ?? "").trim());
}

/** The first temporary label number after every one already in use. */
export function nextTemporaryNumber(values: readonly string[]): number {
  let max = 0;
  for (const v of values) {
    if (isTemporaryLabel(v)) max = Math.max(max, Number(v.trim().slice(2)));
  }
  return max + 1;
}

/** What an item identifier looks like, without consulting the item master. */
export function identifierShape(raw: string): ShapeReading {
  const v = (raw ?? "").trim();
  const upper = v.toUpperCase();
  const gs1 = parseGs1(v);
  if (gs1?.gtin) {
    return { shape: "gs1", label: gs1.serial ? "GS1 code with GTIN and serial" : "GS1 code with GTIN", gtin: gs1.gtin, serial: gs1.serial };
  }
  const gtin = normalizeGtin(v);
  if (gtin) return { shape: "gtin", label: `GTIN-${v.length} product barcode`, gtin };
  if (looksLikeEpc(upper)) {
    const epc = decodeEpc(upper);
    if (epc?.scheme === "sgtin96") return { shape: "sgtin96", label: "RFID tag (SGTIN-96)", gtin: epc.gtin, serial: epc.serial };
    if (epc?.scheme === "giai96") return { shape: "giai96", label: "RFID tag (GIAI-96 asset)" };
    return { shape: "tag-epc", label: "RFID chip number" };
  }
  if (/^[0-9A-F]{16,32}$/.test(upper) && /[A-F]/.test(upper)) {
    return { shape: "tag-serial", label: "tag serial", serial: upper };
  }
  if (TEMP_LABEL.test(v)) return { shape: "temp-label", label: "temporary item label (T-####)", serial: upper };
  if (LAB_LABEL.test(v)) return { shape: "lab-label", label: "lab item label", serial: upper };
  return { shape: "unknown", label: "unrecognised code" };
}

/** True when the shape is one an item carries. */
export function isItemShape(shape: IdentifierShape): boolean {
  return shape !== "unknown";
}

// -- labels ---------------------------------------------------------------------

export type Symbology = "code128" | "gs1-128" | "qr";

export interface LinearCode {
  symbology: "code128" | "gs1-128";
  /** What a scanner returns: for GS1-128 the element string without ]C1. */
  payload: string;
  /** Printed under the bars. GS1-128 shows its AIs in brackets. */
  human: string;
  symbol: Code128Symbol;
}

export interface MatrixCode {
  symbology: "qr";
  payload: string;
  symbol: QrSymbol;
}

export interface LabelFace {
  /** Large type: the shelf (A-1), the place name, the command, or the item. */
  title: string;
  /** Smaller line under it. */
  subtitle: string;
  /** The code in text, as a person would type it. */
  code: string;
  linear: LinearCode | null;
  qr: MatrixCode | null;
}

function code128(payload: string): LinearCode | null {
  if (!isCode128Encodable(payload)) return null;
  return { symbology: "code128", payload, human: payload, symbol: encodeCode128(payload) };
}

function qr(payload: string): MatrixCode | null {
  if (!payload || !qrFits(payload)) return null;
  return { symbology: "qr", payload, symbol: encodeQr(payload) };
}

/** A shelf's label: "A-1" large with its place under it, as the reference prints. */
export function locationLabel(code: string, name: string): LabelFace {
  const c = (code ?? "").trim().toUpperCase();
  const shelf = /^(.*\S)\s+([A-Z]-\d+)$/.exec(name ?? "");
  return {
    title: shelf ? shelf[2] : name || c,
    subtitle: shelf ? shelf[1] : "",
    code: c,
    linear: code128(c),
    qr: qr(c),
  };
}

export function commandLabel(code: string): LabelFace {
  const entry = COMMAND_SHEET.find((e) => e.code === code);
  return {
    title: entry?.title ?? code,
    subtitle: entry?.meaning ?? "",
    code,
    linear: code128(code),
    qr: qr(code),
  };
}

export interface LabelItem {
  item_id: string;
  description: string;
  gtin: string;
  serial_number: string;
  epc: string;
}

/** How an item's linear barcode is written when it has a GTIN. */
export type GtinStyle = "code128" | "gs1-128";

/** The GS1 Digital Link the cloud app prints for an item: /01/<gtin14>[/21/<serial>]. */
export function digitalLink(gtin14: string, serial = ""): string {
  const s = serial && /^[!-~]{1,20}$/.test(serial) ? `/21/${encodeURIComponent(serial)}` : "";
  return `${DIGITAL_LINK_BASE}/01/${gtin14}${s}`;
}

/**
 * The code a scan of this item would use, best first: its GTIN, its serial,
 * its EPC. Null when the item carries nothing scannable, which is true of an
 * item added with a description only.
 */
export function itemLabel(item: LabelItem, style: GtinStyle = "code128"): LabelFace | null {
  const gtin = normalizeGtin(item.gtin);
  const serial = (item.serial_number ?? "").trim();
  const epc = (item.epc ?? "").trim().toUpperCase();
  const title = item.description || item.item_id;
  if (gtin) {
    let linear: LinearCode | null;
    if (style === "gs1-128") {
      const s = /^[!-~]{1,20}$/.test(serial) ? serial : "";
      linear = {
        symbology: "gs1-128",
        payload: `01${gtin}${s ? `21${s}` : ""}`,
        human: `(01)${gtin}${s ? `(21)${s}` : ""}`,
        symbol: encodeGs1128(gtin, s),
      };
    } else {
      linear = code128(gtin);
    }
    return { title, subtitle: item.item_id, code: gtin, linear, qr: qr(digitalLink(gtin, serial)) };
  }
  const value = serial || epc;
  if (!value) return null;
  return { title, subtitle: item.item_id, code: value, linear: code128(value), qr: qr(value) };
}

/**
 * Every scannable identifier an item carries, for the item list: GTIN,
 * serial, EPC, each with its own symbol. Values that are not printable ASCII
 * are listed with no symbol rather than dropped.
 */
export function itemIdentifiers(item: LabelItem): { field: "GTIN" | "Serial" | "EPC"; value: string; face: LabelFace }[] {
  const out: { field: "GTIN" | "Serial" | "EPC"; value: string; face: LabelFace }[] = [];
  const gtin = normalizeGtin(item.gtin);
  if (gtin) out.push({ field: "GTIN", value: gtin, face: itemLabel({ ...item, epc: "" })! });
  const serial = (item.serial_number ?? "").trim();
  if (serial) {
    out.push({ field: "Serial", value: serial, face: {
      title: item.description, subtitle: item.item_id, code: serial, linear: code128(serial), qr: qr(serial),
    } });
  }
  const epc = (item.epc ?? "").trim().toUpperCase();
  if (epc) {
    out.push({ field: "EPC", value: epc, face: {
      title: item.description, subtitle: item.item_id, code: epc, linear: code128(epc), qr: qr(epc),
    } });
  }
  return out;
}

// -- label stock ------------------------------------------------------------------

export type PaperSize = "letter" | "a4" | "zebra-4x2";

export interface LabelStock {
  id: string;
  name: string;
  paper: PaperSize;
  columns: number;
  rows: number;
  /** All lengths in millimetres. */
  labelWidth: number;
  labelHeight: number;
  marginTop: number;
  marginLeft: number;
  /** Centre-to-centre distances. */
  pitchX: number;
  pitchY: number;
}

const IN = 25.4;

/**
 * Label stock. Avery 5160 and the Zebra 4 x 2 in roll are the two layouts
 * the lab's labels were printed on (reference catalog/make_place_labels.py,
 * make_labels.py), so a reprint on either comes out as the label already on
 * the shelf. L7160 is the A4 counterpart of 5160 (3 x 7); 5163 is 4 x 2 in
 * on a Letter sheet, for a printer without the Zebra.
 */
export const LABEL_STOCKS: readonly LabelStock[] = Object.freeze([
  {
    id: "avery-5160", name: "Avery 5160 / 8160 (30 per Letter sheet)", paper: "letter",
    columns: 3, rows: 10, labelWidth: 2.625 * IN, labelHeight: 1 * IN,
    marginTop: 0.5 * IN, marginLeft: 0.1875 * IN, pitchX: 2.75 * IN, pitchY: 1 * IN,
  },
  {
    id: "zebra-4x2", name: "Zebra 4 x 2 in roll (one label per page)", paper: "zebra-4x2",
    columns: 1, rows: 1, labelWidth: 4 * IN, labelHeight: 2 * IN,
    marginTop: 0, marginLeft: 0, pitchX: 4 * IN, pitchY: 2 * IN,
  },
  {
    id: "avery-l7160", name: "Avery L7160 (21 per A4 sheet)", paper: "a4",
    columns: 3, rows: 7, labelWidth: 63.5, labelHeight: 38.1,
    marginTop: 15.15, marginLeft: 7.21, pitchX: 66.04, pitchY: 38.1,
  },
  {
    id: "avery-5163", name: "Avery 5163 / 8163 (10 per Letter sheet, 4 x 2 in)", paper: "letter",
    columns: 2, rows: 5, labelWidth: 4 * IN, labelHeight: 2 * IN,
    marginTop: 0.5 * IN, marginLeft: 0.15625 * IN, pitchX: 4.1875 * IN, pitchY: 2 * IN,
  },
]);

export const PAPER_MM: Readonly<Record<PaperSize, { width: number; height: number }>> = Object.freeze({
  letter: { width: 8.5 * IN, height: 11 * IN },
  a4: { width: 210, height: 297 },
  "zebra-4x2": { width: 4 * IN, height: 2 * IN },
});

/** The two stocks whose layout is the reference station's, drawn to match it exactly. */
export function isReferenceStock(stock: LabelStock): boolean {
  return stock.id === "avery-5160" || stock.id === "zebra-4x2";
}

/** Labels per sheet. */
export function perSheet(stock: LabelStock): number {
  return stock.columns * stock.rows;
}

/**
 * Lay `count` labels onto sheets, starting at slot `skip` of the first sheet
 * (0-based) so a part-used sheet is not wasted. Returns, per sheet, the slot
 * index for each label, or null for a slot left blank.
 */
export function paginate<T>(labels: readonly T[], stock: LabelStock, skip = 0): (T | null)[][] {
  const n = perSheet(stock);
  const start = Math.max(0, Math.min(n - 1, Math.floor(skip)));
  const slots: (T | null)[] = [...new Array<null>(start).fill(null), ...labels];
  const pages: (T | null)[][] = [];
  for (let i = 0; i < slots.length; i += n) {
    const page = slots.slice(i, i + n);
    while (page.length < n) page.push(null);
    pages.push(page);
  }
  return pages.length ? pages : [new Array<null>(n).fill(null)];
}

/** Every stock's grid fits on its paper, with the margins it states. */
export function stockFits(stock: LabelStock): boolean {
  const p = PAPER_MM[stock.paper];
  const right = stock.marginLeft + (stock.columns - 1) * stock.pitchX + stock.labelWidth;
  const bottom = stock.marginTop + (stock.rows - 1) * stock.pitchY + stock.labelHeight;
  return right <= p.width + 0.01 && bottom <= p.height + 0.01
    && stock.pitchX >= stock.labelWidth && stock.pitchY >= stock.labelHeight;
}
