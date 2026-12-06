/**
 * Code 128 symbol encoder (ISO/IEC 15417), including GS1-128.
 *
 * Pure and dependency-free so the offline bundle draws its own barcodes: no
 * CDN, no canvas, no font. The output is a run of bar and space widths in
 * modules, which the UI turns into an SVG and a printer turns into ink.
 *
 * What is encoded, and why it is these forms:
 *   - place and shelf codes (LOC-...) and command codes (CMD-...) as plain
 *     Code 128, the symbology the reference station prints on its shelf
 *     labels and command sheet (catalog/make_place_labels.py,
 *     make_command_sheet.py), so a label from either program scans in both;
 *   - a GTIN-14 as plain Code 128 set C, byte for byte what the cloud app's
 *     label service prints (backend barcode_service.render_barcode_png);
 *   - GS1-128 (FNC1 first, then AI 01 and optionally AI 21) for scanners and
 *     systems that read GS1 element strings. core/gs1.ts parses all three.
 */

/**
 * Bar/space widths of the 107 symbol values, in modules: bar, space, bar,
 * space, bar, space (the stop pattern has a seventh element). Every value
 * spans 11 modules; the stop spans 13.
 */
const PATTERNS = [
  "212222", "222122", "222221", "121223", "121322", "131222", "122213", "122312", "132212", "221213",
  "221312", "231212", "112232", "122132", "122231", "113222", "123122", "123221", "223211", "221132",
  "221231", "213212", "223112", "312131", "311222", "321122", "321221", "312212", "322112", "322211",
  "212123", "212321", "232121", "111323", "131123", "131321", "112313", "132113", "132311", "211313",
  "231113", "231311", "112133", "112331", "132131", "113123", "113321", "133121", "313121", "211331",
  "231131", "213113", "213311", "213131", "311123", "311321", "331121", "312113", "312311", "332111",
  "314111", "221411", "431111", "111224", "111422", "121124", "121421", "141122", "141221", "112214",
  "112412", "122114", "122411", "142112", "142211", "241211", "221114", "413111", "241112", "134111",
  "111242", "121142", "121241", "114212", "124112", "124211", "411212", "421112", "421211", "212141",
  "214121", "412121", "111143", "111341", "131141", "114113", "114311", "411113", "411311", "113141",
  "114131", "311141", "411131", "211412", "211214", "211232", "2331112",
] as const;

const START_B = 104;
const START_C = 105;
const CODE_B = 100;   // switch to set B (from set C)
const CODE_C = 99;    // switch to set C (from set B)
const FNC1 = 102;
const STOP = 106;

/** Exposed for the encoder's own tests: each pattern must span 11 modules (stop: 13). */
export const CODE128_PATTERNS: readonly string[] = PATTERNS;

export interface Code128Symbol {
  /** The text a scanner returns (FNC1 in first position is not part of it). */
  text: string;
  /** True for GS1-128: FNC1 follows the start character. */
  gs1: boolean;
  /** Symbol values from start character to check character, stop excluded. */
  values: number[];
  /** Alternating bar/space widths in modules, starting with a bar, stop included. */
  widths: number[];
  /** Total width in modules, quiet zones excluded. */
  modules: number;
}

/** Characters Code 128 set B can carry: printable ASCII. */
export function isCode128Encodable(text: string): boolean {
  return text.length > 0 && /^[\x20-\x7e]+$/.test(text);
}

function digitRun(text: string, from: number): number {
  let n = 0;
  while (from + n < text.length && text.charCodeAt(from + n) >= 48 && text.charCodeAt(from + n) <= 57) n++;
  return n;
}

/**
 * Symbol values for `text`, set B for anything that is not a long digit run,
 * set C for digit runs of four or more (an even count of them, so a pair is
 * never split). This is the common, near-minimal greedy plan.
 */
function plan(text: string, gs1: boolean): number[] {
  const leading = digitRun(text, 0);
  let set: "B" | "C" = leading >= 4 || (leading === text.length && leading % 2 === 0 && leading >= 2) ? "C" : "B";
  const values: number[] = [set === "C" ? START_C : START_B];
  if (gs1) values.push(FNC1);
  let i = 0;
  while (i < text.length) {
    const run = digitRun(text, i);
    if (set === "C") {
      if (run >= 2) {
        values.push(Number(text.slice(i, i + 2)));
        i += 2;
        continue;
      }
      values.push(CODE_B);
      set = "B";
      continue;
    }
    // Set B. Switch to C for a run worth it: four or more digits to the end,
    // or six or more in the middle. An odd run sends one digit in B first.
    const worth = run >= 6 || (run >= 4 && i + run === text.length);
    if (worth && run % 2 === 0) {
      values.push(CODE_C);
      set = "C";
      continue;
    }
    values.push(text.charCodeAt(i) - 32);
    i += 1;
  }
  let sum = values[0];
  for (let k = 1; k < values.length; k++) sum += values[k] * k;
  values.push(sum % 103);
  return values;
}

function build(text: string, gs1: boolean): Code128Symbol {
  if (!isCode128Encodable(text)) {
    throw new Error(`Code 128 carries printable ASCII only; cannot encode ${JSON.stringify(text)}`);
  }
  const values = plan(text, gs1);
  const widths: number[] = [];
  for (const v of [...values, STOP]) for (const ch of PATTERNS[v]) widths.push(Number(ch));
  return { text, gs1, values, widths, modules: widths.reduce((a, b) => a + b, 0) };
}

/** Plain Code 128 of `text` (sets B and C). */
export function encodeCode128(text: string): Code128Symbol {
  return build(text, false);
}

/**
 * GS1-128 of a GTIN-14 and, optionally, a serial (AI 21). The serial is the
 * last field, so it needs no FNC1 separator after it (GS1 General
 * Specifications 5.4.7.5). The `text` is the element string a scanner
 * returns without the symbology identifier: "01<gtin14>[21<serial>]".
 */
export function encodeGs1128(gtin14: string, serial = ""): Code128Symbol {
  if (!/^\d{14}$/.test(gtin14)) throw new Error(`GS1-128 needs a GTIN-14, got ${JSON.stringify(gtin14)}`);
  if (serial && !/^[!-~]{1,20}$/.test(serial)) {
    throw new Error(`AI 21 serial must be 1-20 printable characters, got ${JSON.stringify(serial)}`);
  }
  return build(`01${gtin14}${serial ? `21${serial}` : ""}`, true);
}

/**
 * SVG path data for the bars, one module = one user unit, bars `height` tall.
 * Spaces are left empty, so the caller draws the quiet zone and the paper.
 */
export function code128Path(symbol: Code128Symbol, height: number, x0 = 0): string {
  let x = x0;
  const parts: string[] = [];
  symbol.widths.forEach((w, i) => {
    if (i % 2 === 0) parts.push(`M${x} 0h${w}v${height}h-${w}z`);
    x += w;
  });
  return parts.join("");
}

/** The quiet zone each side, in modules (ISO/IEC 15417: at least 10). */
export const CODE128_QUIET_MODULES = 10;
