/**
 * GS1 identifier handling (Companion Book sections 3.2 and 3.2.2).
 *
 * Everything here is strict: a code that does not parse returns null rather
 * than a best guess. Guessing an identifier corrupts the ledger silently, and
 * the ledger is append-only, so a guess is permanent.
 *
 * The accepted input forms follow the Python reference station
 * (raid-ledger-baseline ledger.parse_gs1 and tests/test_scan_inputs.py).
 */

/** Mod-10 check digit over the first 13 digits of a GTIN-14. */
export function gtinCheckDigit(first13: string): number {
  let sum = 0;
  for (let i = 0; i < 13; i++) {
    sum += Number(first13[i]) * (i % 2 === 0 ? 3 : 1);
  }
  return (10 - (sum % 10)) % 10;
}

export function isValidGtin(g14: string): boolean {
  if (!/^\d{14}$/.test(g14)) return false;
  return gtinCheckDigit(g14.slice(0, 13)) === Number(g14[13]);
}

/** Accept GTIN-8/12/13/14, return zero-padded GTIN-14, or null. */
export function normalizeGtin(code: string): string | null {
  const c = (code ?? "").trim();
  if (!/^\d+$/.test(c)) return null;
  if (![8, 12, 13, 14].includes(c.length)) return null;
  const g14 = c.padStart(14, "0");
  return isValidGtin(g14) ? g14 : null;
}

export interface Gs1Fields {
  gtin?: string;
  batch?: string;
  serial?: string;
  expiry?: string;
}

/**
 * Fixed-length element strings (GS1 General Specifications 3.2). Every other
 * AI is variable-length and ends at GS or at the end of the scan. Only the
 * fixed ones matter for splitting: an unbracketed string can only be cut where
 * the length is known or a GS says so.
 */
const FIXED_LENGTH_AI: Record<string, number> = {
  "00": 18, "01": 14, "02": 14, "11": 6, "12": 6, "13": 6,
  "15": 6, "16": 6, "17": 6, "20": 2,
};
/** Variable-length AIs the station reads: batch/lot and serial. */
const VARIABLE_AI = new Set(["10", "21"]);
const AI_KEY: Record<string, keyof Gs1Fields> = {
  "01": "gtin", "10": "batch", "21": "serial", "17": "expiry",
};
/**
 * AIM symbology identifiers a scanner may be set to prefix: ]C1 GS1-128,
 * ]e0 GS1 DataBar, ]d2 GS1 DataMatrix, ]Q3 GS1 QR.
 */
const AIM_PREFIXES = ["]C1", "]e0", "]d2", "]Q3"];
/** Digital Link 1.0 convenience names for the path keys. */
const DL_ALIASES: Record<string, string> = { gtin: "01", lot: "10", ser: "21" };

/** FNC1 / GS group separator. Real wedge scanners emit this between variable-length AIs. */
const GS = "\u001d";
const LEADING_GS = /^\u001d+/;

function assign(out: Gs1Fields, ai: string, raw: string): boolean {
  const key = AI_KEY[ai];
  if (!key) return true;                    // unknown AI: ignore, do not fail
  if (key === "gtin") {
    const g = normalizeGtin(raw);
    if (!g) return false;                   // a bad GTIN invalidates the scan
    out.gtin = g;
  } else {
    out[key] = raw;
  }
  return true;
}

/**
 * GS1 Digital Link URI: http(s)://<any domain>/.../01/<gtin>[/10/<lot>][/21/<serial>]
 * [?<ai>=<value>...]. The domain is the brand's choice (id.gs1.org is only the
 * default resolver), so it is not checked: the /01/ path segment is the key.
 */
function parseDigitalLink(code: string): Gs1Fields | null {
  let url: URL;
  try {
    url = new URL(code);
  } catch {
    return null;
  }
  if (!/^https?:$/i.test(url.protocol) || !url.host) return null;
  let segs: string[];
  try {
    segs = url.pathname.split("/").filter(Boolean).map((s) => decodeURIComponent(s));
  } catch {
    return null;
  }
  segs = segs.map((s) => DL_ALIASES[s.toLowerCase()] ?? s);
  const start = segs.indexOf("01");
  if (start === -1) return null;
  const pairs: [string, string][] = [];
  const seen = new Set<string>();
  for (let i = start; i + 1 < segs.length; i += 2) {
    if (!/^\d{2,4}$/.test(segs[i])) break;
    pairs.push([segs[i], segs[i + 1]]);
    seen.add(segs[i]);
  }
  for (const [k, v] of url.searchParams) {
    if (/^\d+$/.test(k) && !seen.has(k)) { pairs.push([k, v]); seen.add(k); }
  }
  const out: Gs1Fields = {};
  for (const [ai, v] of pairs) if (!assign(out, ai, v)) return null;
  return out.gtin ? out : null;
}

function parseParenthesised(code: string): Gs1Fields | null {
  const out: Gs1Fields = {};
  let rest = code;
  while (rest.startsWith("(")) {
    const close = rest.indexOf(")");
    if (close === -1) return null;
    const ai = rest.slice(1, close);
    rest = rest.slice(close + 1);
    const next = rest.indexOf("(");
    const value = next === -1 ? rest : rest.slice(0, next);
    rest = next === -1 ? "" : rest.slice(next);
    if (!assign(out, ai, value.split(GS).join(""))) return null;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * The unbracketed element string a wedge scanner types. A fixed AI consumes
 * exactly its width; a variable AI runs to the next GS or the end -- never up
 * to "the next thing that looks like an AI". A serial such as "SN001" ends in
 * "01", which is indistinguishable from AI 01 without a separator; GS1 requires
 * FNC1 after a variable field unless it is last, and that is what we honour.
 * Parsing stops at an AI it cannot measure.
 */
function parseConcatenated(code: string): Gs1Fields | null {
  const out: Gs1Fields = {};
  let rest = code.replace(LEADING_GS, "");
  while (rest) {
    const ai = rest.slice(0, 2);
    let value: string;
    const fixed = FIXED_LENGTH_AI[ai];
    if (fixed !== undefined) {
      value = rest.slice(2, 2 + fixed);
      if (value.length !== fixed) break;
      rest = rest.slice(2 + fixed);
    } else if (VARIABLE_AI.has(ai)) {
      const end = rest.indexOf(GS, 2);
      value = end === -1 ? rest.slice(2) : rest.slice(2, end);
      rest = end === -1 ? "" : rest.slice(end);
    } else {
      break;
    }
    if (!assign(out, ai, value)) return null;
    rest = rest.replace(LEADING_GS, "");
  }
  return out.gtin ? out : null;
}

/**
 * Parse a scanned code into GS1 fields. Handles the parenthesised element
 * string, the bare element string a wedge scanner emits (with or without an
 * AIM symbology prefix and a leading FNC1), and GS1 Digital Link URIs on any
 * domain. Returns null for unstructured text, and for any form whose GTIN
 * fails its check digit.
 */
export function parseGs1(code: string): Gs1Fields | null {
  let c = (code ?? "").trim();
  if (!c) return null;
  for (const p of AIM_PREFIXES) {
    if (c.startsWith(p)) { c = c.slice(p.length); break; }
  }
  if (c.startsWith("(") && c.includes(")")) return parseParenthesised(c);
  if (c.includes("://")) return parseDigitalLink(c);
  const bare = c.replace(LEADING_GS, "");
  if (bare.startsWith("01") && /^\d{14}$/.test(bare.slice(2, 16))) return parseConcatenated(c);
  return null;
}
