/**
 * "Test a scan": say what a code would do, without doing it.
 *
 * Built only on LedgerService's public, read-only surface (classify, labelFor,
 * getItems, config) so it cannot append a row: there is no write call in
 * reach. The answer follows the scanner's own classification, so when the
 * scan path learns a new form, this explanation learns it too.
 */
import type { LedgerService } from "./ledgerService.ts";
import { buildRegistry } from "../core/registry.ts";
import { COMMAND_SHEET, identifierShape, legacyLocationAlias } from "../core/codes.ts";

export type ExplainedKind = "location" | "command" | "item" | "unknown";

export interface ScanExplanation {
  raw: string;
  kind: ExplainedKind;
  /** The canonical value the scan would record. */
  value: string;
  /** One line: what this code is. */
  title: string;
  /** What scanning it would do at this station, now. */
  effect: string;
  /** Plain words for the code's form: "GTIN-14 product barcode", "older label format". */
  form: string;
  /** False when the station would record the scan but act on nothing. */
  recognised: boolean;
  /** The item it would resolve to, when it is an item code. */
  item: { item_id: string; description: string } | null;
}

/** The subset of LedgerService this needs. Read-only by construction. */
export type ScanGuideSource = Pick<LedgerService, "classify" | "labelFor" | "getItems" | "config">;

export async function explainScan(service: ScanGuideSource, raw: string): Promise<ScanExplanation | null> {
  const code = (raw ?? "").trim();
  if (!code) return null;
  const c = service.classify(code);
  const armSeconds = service.config.armSeconds;
  const legacy = legacyLocationAlias(code);

  if (c.kind === "command") {
    const entry = COMMAND_SHEET.find((e) => e.code === c.value);
    return {
      raw: code, kind: "command", value: c.value, recognised: true, item: null,
      title: `Command: ${entry?.title ?? c.value}`,
      form: "station command code",
      effect: entry?.meaning ?? "",
    };
  }

  if (c.kind === "location") {
    return {
      raw: code, kind: "location", value: c.value, recognised: true, item: null,
      title: `Shelf or place: ${service.labelFor(c.value)}`,
      form: legacy ? "older label format" : "place label",
      effect: `Arms ${c.value} for ${armSeconds} seconds. Every item you scan in that time is put there.`,
    };
  }

  if (legacy) {
    const shelf = legacy.replace(/^LOC-/, "");
    const known = Object.keys(service.config.locations).some((k) => k.toUpperCase() === legacy);
    return {
      raw: code, kind: "location", value: legacy, recognised: false, item: null,
      title: `Shelf ${shelf} (older label format)`,
      form: "older label format",
      effect: known
        ? `This station knows ${legacy} but does not read the older ${code} label yet, so a scan would be kept as an unrecognised code. Print a new ${legacy} label from Places.`
        : `This station has no place ${legacy}, so a scan would be kept as an unrecognised code. Add ${legacy} to the station's places, then print its new label.`,
    };
  }

  const registry = buildRegistry(await service.getItems());
  const item = registry.resolve(c.value) ?? (c.value !== code.toUpperCase() ? registry.resolve(code) : null);
  const shape = identifierShape(code);
  if (item) {
    return {
      raw: code, kind: "item", value: c.value, recognised: true,
      item: { item_id: item.item_id, description: item.description },
      title: `Item: ${item.description || item.item_id} (${item.item_id})`,
      form: shape.label,
      effect: `With a shelf armed, it is put on that shelf. After CMD-CHECKOUT or CMD-RETURN, it is checked out or returned. On its own, it is recorded as seen and you are asked where it is.`,
    };
  }
  if (shape.shape !== "unknown" || c.kind === "gtin" || c.kind === "epc") {
    return {
      raw: code, kind: "item", value: c.value, recognised: false, item: null,
      title: `Item code, not registered yet`,
      form: shape.label,
      effect: "Scanning it would be recorded and listed under Health as an unknown item. Register it on Items to track it.",
    };
  }
  return {
    raw: code, kind: "unknown", value: c.value, recognised: false, item: null,
    title: "Not a code this station knows",
    form: "unrecognised code",
    effect: "A scan would still be recorded, so nothing is lost, and listed under Health. Shelf labels start with LOC-, commands with CMD-.",
  };
}
