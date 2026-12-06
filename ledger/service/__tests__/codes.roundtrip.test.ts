/**
 * Every label we print, read back the way a scanner reads it.
 *
 * Draw the symbol (core/code128.ts, core/qr.ts) onto a pixel raster, decode
 * it with ZXing -- the decoder the phone build already ships for its camera
 * -- and hand the decoded text to LedgerService.classify, the scanner's own
 * path. A label passes only if it comes back as the thing it was printed for:
 * the same shelf, the same command, the same item.
 *
 * Linear symbols are decoded with ZXing's normal row scan. QR symbols are
 * decoded with its detector at label scale and, for a wide fuzz set, in pure
 * mode, which reads every module and so checks the encoding itself.
 */
import { describe, it, expect } from "vitest";
import {
  BinaryBitmap, Code128Reader, DecodeHintType, HybridBinarizer, QRCodeReader, RGBLuminanceSource,
} from "@zxing/library";
import { LedgerService } from "../ledgerService.ts";
import { MemoryLedgerStore } from "../../store/memory.ts";
import { DEFAULT_CONFIG } from "../types.ts";
import type { Code128Symbol } from "../../core/code128.ts";
import { encodeQr, type QrSymbol } from "../../core/qr.ts";
import {
  COMMAND_SHEET, commandLabel, itemLabel, locationLabel, type LabelItem,
} from "../../core/codes.ts";
import { LAB_LOCATIONS } from "../../core/locations.ts";
import { explainScan } from "../scanGuide.ts";

const SEAR_GTIN = "00242041150010";
const SGTIN = "301417153530004000000001";
const TAG_SERIAL = "E280111222233344440001";

function service() {
  const store = new MemoryLedgerStore({ deviceId: "INV01", now: () => "2026-12-05T09:00:00Z" });
  const s = new LedgerService({ store, config: DEFAULT_CONFIG, now: () => Date.UTC(2026, 11, 5, 9) });
  s.setUser("yash");
  return { s, store };
}

function decodeLinear(sym: Code128Symbol, gs1Hint = false): string {
  const scale = 3, quiet = 10, height = 40;
  const bars: boolean[] = [];
  sym.widths.forEach((w, i) => { for (let k = 0; k < w; k++) bars.push(i % 2 === 0); });
  const width = (bars.length + quiet * 2) * scale;
  const px = new Uint8ClampedArray(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const m = Math.floor(x / scale) - quiet;
      px[y * width + x] = m >= 0 && m < bars.length && bars[m] ? 0 : 255;
    }
  }
  const hints = new Map<DecodeHintType, unknown>(gs1Hint ? [[DecodeHintType.ASSUME_GS1, true]] : []);
  return new Code128Reader().decode(
    new BinaryBitmap(new HybridBinarizer(new RGBLuminanceSource(px, width, height))), hints as never,
  ).getText();
}

function decodeQr(sym: QrSymbol, pure: boolean, scale = 4): string {
  const quiet = 4;
  const n = (sym.size + quiet * 2) * scale;
  const px = new Uint8ClampedArray(n * n);
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const mx = Math.floor(x / scale) - quiet, my = Math.floor(y / scale) - quiet;
      px[y * n + x] = mx >= 0 && my >= 0 && mx < sym.size && my < sym.size && sym.modules[my][mx] ? 0 : 255;
    }
  }
  const hints = new Map<DecodeHintType, unknown>(pure ? [[DecodeHintType.PURE_BARCODE, true]] : []);
  return new QRCodeReader().decode(
    new BinaryBitmap(new HybridBinarizer(new RGBLuminanceSource(px, n, n))), hints as never,
  ).getText();
}

describe("shelf and place labels: render, decode, classify", () => {
  const { s } = service();
  it.each(Object.entries(LAB_LOCATIONS))("%s", (code, name) => {
    const face = locationLabel(code, name);
    for (const text of [decodeLinear(face.linear!.symbol), decodeQr(face.qr!.symbol, false)]) {
      expect(text).toBe(code);
      expect(s.classify(text)).toEqual({ kind: "location", value: code });
    }
  });
});

describe("command sheet: render, decode, classify", () => {
  const { s } = service();
  it.each(COMMAND_SHEET.map((c) => c.code))("%s", (code) => {
    const face = commandLabel(code);
    for (const text of [decodeLinear(face.linear!.symbol), decodeQr(face.qr!.symbol, false)]) {
      expect(text).toBe(code);
      expect(s.classify(text)).toMatchObject({ kind: "command", value: code });
    }
  });
});

describe("item labels: render, decode, classify, resolve", () => {
  const items: (LabelItem & { want: string })[] = [
    { item_id: "ITM-0001", description: "NMC 21700 Cell", gtin: SEAR_GTIN, serial_number: "SN-0001", epc: "", want: "gtin" },
    { item_id: "ITM-0002", description: "Bench supply", gtin: "00614141123452", serial_number: "", epc: "", want: "gtin" },
    { item_id: "ITM-0003", description: "RFID reader", gtin: "", serial_number: "", epc: SGTIN, want: "epc" },
    { item_id: "ITM-0004", description: "Thermal camera", gtin: "", serial_number: TAG_SERIAL, epc: "", want: "unrecognised" },
    { item_id: "ITM-0005", description: "Drill kit", gtin: "", serial_number: "SEAR001", epc: "", want: "unrecognised" },
    { item_id: "ITM-0006", description: "Shelf bin", gtin: "", serial_number: "T-0042", epc: "", want: "unrecognised" },
  ];

  async function withItems() {
    const { s } = service();
    for (const i of items) {
      await s.addItem({ description: i.description, gtin: i.gtin, serial_number: i.serial_number, epc: i.epc });
    }
    return s;
  }

  it.each(items.map((i) => [i.description, i] as const))("%s", async (_name, item) => {
    const s = await withItems();
    const added = (await s.getItems()).find((r) => r.description === item.description)!;
    const face = itemLabel(added)!;
    const reads = [decodeLinear(face.linear!.symbol), decodeQr(face.qr!.symbol, false)];
    if (item.gtin) {
      const gs1 = itemLabel(added, "gs1-128")!;
      reads.push(decodeLinear(gs1.linear!.symbol));          // a scanner with GS1 off
      reads.push(decodeLinear(gs1.linear!.symbol, true));    // and with GS1 on: ]C1...
    }
    for (const text of reads) {
      const c = s.classify(text);
      expect(c.kind, text).toBe(item.want);
      const explained = await explainScan(s, text);
      expect(explained?.kind, text).toBe("item");
      expect(explained?.item?.item_id, text).toBe(added.item_id);
    }
  });

  it("the GS1-128 label carries the serial through to the classification", () => {
    const { s } = service();
    const face = itemLabel({ item_id: "ITM-0001", description: "x", gtin: SEAR_GTIN, serial_number: "SN-0001", epc: "" }, "gs1-128")!;
    expect(s.classify(decodeLinear(face.linear!.symbol, true)))
      .toMatchObject({ kind: "gtin", value: SEAR_GTIN, serial: "SN-0001" });
  });
});

describe("QR encoding, every module checked", () => {
  // A deterministic spread of lengths and characters across versions 1-10, in
  // both modes. Pure mode reads every module, so a wrong table entry, mask or
  // codeword placement fails here.
  const texts = [
    ...Array.from({ length: 50 }, (_, i) => Array.from({ length: 1 + i * 4 },
      (_, j) => String.fromCharCode(33 + ((i * 7919 + j * 104729) % 94))).join("")),
    ...Array.from({ length: 20 }, (_, i) => "LOC-" + "ABC123 $%*+-./:".repeat(i + 1).slice(0, 4 + i * 15)),
    "x".repeat(213),
  ];
  it.each(texts.map((t) => [t.length, t] as const))("%i characters", (_n, text) => {
    expect(decodeQr(encodeQr(text), true, 2)).toBe(text);
  });
});

describe("Test a scan writes nothing", () => {
  it("explains every kind of code and leaves both ledgers as they were", async () => {
    const { s, store } = service();
    await s.addItem({ description: "Thermal camera", serial_number: TAG_SERIAL });
    const before = { items: (await store.getItems()).length, events: (await store.getEvents()).length };
    const cases: [string, string, boolean][] = [
      ["LOC-BACK-A1", "location", true],
      ["CMD-CHECKOUT", "command", true],
      [TAG_SERIAL, "item", true],
      [SEAR_GTIN, "item", false],
      [SGTIN, "item", false],
      ["SEAR001", "item", false],
      ["LOC:A1", "location", false],
      ["hello", "unknown", false],
    ];
    for (const [raw, kind, recognised] of cases) {
      const e = await explainScan(s, raw);
      expect(e, raw).toMatchObject({ kind, recognised });
    }
    expect((await explainScan(s, "LOC:A1"))!.title).toBe("Shelf A1 (older label format)");
    expect(await explainScan(s, "   ")).toBeNull();
    expect((await store.getItems()).length).toBe(before.items);
    expect((await store.getEvents()).length).toBe(before.events);
    expect(s.getArmed()).toBeNull();
    expect(s.getMode()).toBeNull();
  });
});
