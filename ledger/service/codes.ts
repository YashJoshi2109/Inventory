/**
 * The label and barcode surface the UI draws from.
 *
 * Re-exported, as service/types.ts re-exports the row types, so a component
 * has one import surface and never reaches into ledger/core
 * (app/__tests__/layering.test.ts). Everything here is pure: it designs a
 * label and turns it into SVG path data; it reads and writes nothing.
 */
export {
  COMMAND_SHEET, LABEL_STOCKS, PAPER_MM, commandLabel, digitalLink, identifierShape,
  isReferenceStock, isTemporaryLabel, itemIdentifiers, itemLabel, legacyLocationAlias, locationLabel,
  nextTemporaryNumber, paginate, perSheet, temporaryLabel,
  type CommandSheetEntry, type GtinStyle, type LabelFace, type LabelItem, type LabelStock,
  type LinearCode, type MatrixCode, type PaperSize,
} from "../core/codes.ts";
export { code128Path, encodeCode128, CODE128_QUIET_MODULES } from "../core/code128.ts";
export { qrPath, QR_QUIET_MODULES } from "../core/qr.ts";
export { BACK_SHELF_ROWS } from "../core/locations.ts";
export { explainScan, type ScanExplanation, type ExplainedKind } from "./scanGuide.ts";
