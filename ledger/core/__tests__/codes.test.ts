import { describe, it, expect } from "vitest";
import {
  CODE128_PATTERNS, encodeCode128, encodeGs1128, isCode128Encodable,
} from "../code128.ts";
import { encodeQr, qrFits } from "../qr.ts";
import {
  COMMAND_SHEET, LABEL_STOCKS, commandLabel, commandSheetIsComplete, digitalLink,
  identifierShape, itemIdentifiers, itemLabel, legacyLocationAlias, locationLabel, paginate,
  isTemporaryLabel, nextTemporaryNumber, perSheet, stockFits, temporaryLabel,
} from "../codes.ts";
import { gtinCheckDigit, isValidGtin } from "../gs1.ts";
import { COMMAND_CODES, LAB_LOCATIONS } from "../locations.ts";

/** The lab's sample identifiers, in the shapes production holds. */
const SEAR_GTIN = "00242041150010";        // cloud gtin14_for_item(1): GCP 0024204115, ref 001
const SGTIN = "301417153530004000000001";  // cloud sgtin96_epc_hex(1): header 30, partition 5
const TAG_SERIAL = "E280111222233344440001"; // 22 hex, printed on real items as Code 128 and QR

describe("GS1 check digits on the labels we print", () => {
  it("the cloud app's SEAR Lab GTIN-14 carries a valid mod-10 check digit", () => {
    expect(gtinCheckDigit(SEAR_GTIN.slice(0, 13))).toBe(Number(SEAR_GTIN[13]));
    expect(isValidGtin(SEAR_GTIN)).toBe(true);
  });

  it("an item label never prints a GTIN that fails its check digit", () => {
    const bad = itemLabel({ item_id: "ITM-0001", description: "x", gtin: "00242041150011", serial_number: "", epc: "" });
    expect(bad).toBeNull();
    const good = itemLabel({ item_id: "ITM-0001", description: "x", gtin: "242041150010", serial_number: "", epc: "" })!;
    expect(good.code).toBe(SEAR_GTIN);                 // GTIN-12 printed as the GTIN-14
    expect(good.linear!.payload).toBe(SEAR_GTIN);
  });
});

describe("Code 128", () => {
  it("every symbol pattern spans 11 modules, the stop 13", () => {
    expect(CODE128_PATTERNS).toHaveLength(107);
    CODE128_PATTERNS.forEach((p, i) => {
      const sum = [...p].reduce((a, c) => a + Number(c), 0);
      expect(sum, `pattern ${i}`).toBe(i === 106 ? 13 : 11);
    });
  });

  it("encodes a digit string in set C, and computes the mod-103 check", () => {
    const s = encodeCode128(SEAR_GTIN);
    expect(s.values[0]).toBe(105);                     // start C
    expect(s.values.slice(1, 8)).toEqual([0, 24, 20, 41, 15, 0, 10]);
    const check = s.values.reduce((sum, v, i) => (i === s.values.length - 1 ? sum : sum + v * Math.max(i, 1)), 0) % 103;
    expect(s.values.at(-1)).toBe(check);
    expect(s.modules).toBe((s.values.length) * 11 + 13);
  });

  it("encodes a shelf code in set B, as the reference station's labels do", () => {
    const s = encodeCode128("LOC-BACK-A1");
    expect(s.values[0]).toBe(104);
    expect(s.modules).toBe((11 + 3) * 11 + 2);         // make_place_labels.code128_modules
  });

  it("writes GS1-128 as FNC1, AI 01, the GTIN, then AI 21 and the serial", () => {
    const s = encodeGs1128(SEAR_GTIN, "SN-0001");
    expect(s.gs1).toBe(true);
    expect(s.values.slice(0, 2)).toEqual([105, 102]);  // start C, FNC1
    expect(s.text).toBe(`01${SEAR_GTIN}21SN-0001`);
    expect(() => encodeGs1128("123", "")).toThrow();
    expect(() => encodeGs1128(SEAR_GTIN, "x".repeat(21))).toThrow();
  });

  it("refuses what it cannot carry rather than printing a wrong bar", () => {
    expect(isCode128Encodable("café")).toBe(false);
    expect(() => encodeCode128("")).toThrow();
  });
});

describe("QR", () => {
  it("picks the smallest version: a shelf code fits version 1", () => {
    expect(encodeQr("LOC-BACK-A1").version).toBe(1);
    expect(encodeQr("LOC-BACK-A1").size).toBe(21);
    expect(encodeQr(digitalLink(SEAR_GTIN, "SN-0001")).version).toBeLessThanOrEqual(4);
  });

  it("says when text will not fit a label symbol", () => {
    expect(qrFits("x".repeat(213))).toBe(true);
    expect(qrFits("x".repeat(214))).toBe(false);
    expect(() => encodeQr("x".repeat(400))).toThrow();
  });

  it("draws the three finder patterns", () => {
    const m = encodeQr("CMD-DONE").modules;
    const n = m.length;
    for (const [x, y] of [[0, 0], [n - 7, 0], [0, n - 7]]) {
      expect(m[y][x] && m[y + 6][x + 6] && !m[y + 1][x + 1] && m[y + 3][x + 3]).toBe(true);
    }
  });
});

describe("the command sheet", () => {
  it("prints exactly the commands the core understands", () => {
    expect(commandSheetIsComplete()).toBe(true);
    expect(COMMAND_SHEET.map((c) => c.code).sort()).toEqual(Object.keys(COMMAND_CODES).sort());
  });

  it("every command label carries a Code 128 and a QR of its code", () => {
    for (const c of COMMAND_SHEET) {
      const face = commandLabel(c.code);
      expect(face.linear!.payload).toBe(c.code);
      expect(face.qr!.payload).toBe(c.code);
    }
  });
});

describe("shelf labels", () => {
  it("a back shelf shows its shelf large and its place under it, as the reference does", () => {
    const f = locationLabel("LOC-BACK-A1", LAB_LOCATIONS["LOC-BACK-A1"]);
    expect(f).toMatchObject({ title: "A-1", subtitle: "Back shelves", code: "LOC-BACK-A1" });
    const p = locationLabel("loc-hvac-bench", "HVAC bench");
    expect(p).toMatchObject({ title: "HVAC bench", subtitle: "", code: "LOC-HVAC-BENCH" });
  });

  it("reads the cloud app's older LOC: labels as the LOC- code, and nothing else", () => {
    expect(legacyLocationAlias("LOC:A1")).toBe("LOC-A1");
    expect(legacyLocationAlias(" loc:a1 ")).toBe("LOC-A1");
    expect(legacyLocationAlias("LOC:LOC-BACK-A1")).toBe("LOC-BACK-A1");
    expect(legacyLocationAlias("LOC-A1")).toBeNull();
    expect(legacyLocationAlias("LOC:")).toBeNull();
    expect(legacyLocationAlias("LOC:A 1")).toBeNull();
  });
});

describe("item identifier shapes", () => {
  it.each([
    [SEAR_GTIN, "gtin"],
    ["242041150010", "gtin"],
    [`01${SEAR_GTIN}21SN-0001`, "gs1"],
    [digitalLink(SEAR_GTIN, "SN-0001"), "gs1"],
    [SGTIN, "sgtin96"],
    ["E28011700000020B5A7C1D2E", "tag-epc"],
    [TAG_SERIAL, "tag-serial"],
    ["SEAR001", "lab-label"],
    ["T-0042", "temp-label"],
    ["t-0001", "temp-label"],
    ["hello there", "unknown"],
    ["00242041150011", "unknown"],                        // bad check digit is not a GTIN
  ])("%s is %s", (value, shape) => {
    expect(identifierShape(value).shape).toBe(shape);
  });
});

describe("item labels", () => {
  const item = { item_id: "ITM-0001", description: "NMC 21700 Cell", gtin: SEAR_GTIN, serial_number: "SN-0001", epc: "" };

  it("with a GTIN: the cloud app's Code 128 GTIN-14 and its Digital Link QR", () => {
    const f = itemLabel(item)!;
    expect(f.linear).toMatchObject({ symbology: "code128", payload: SEAR_GTIN });
    expect(f.qr!.payload).toBe(`https://rfid.uta.edu/01/${SEAR_GTIN}/21/SN-0001`);
  });

  it("with a GTIN, GS1-128 on request, (01) then (21)", () => {
    const f = itemLabel(item, "gs1-128")!;
    expect(f.linear).toMatchObject({ symbology: "gs1-128", human: `(01)${SEAR_GTIN}(21)SN-0001` });
  });

  it("without a GTIN: the serial, else the EPC", () => {
    expect(itemLabel({ ...item, gtin: "" })!.code).toBe("SN-0001");
    expect(itemLabel({ ...item, gtin: "", serial_number: "", epc: TAG_SERIAL })!.code).toBe(TAG_SERIAL);
    expect(itemLabel({ ...item, gtin: "", serial_number: "", epc: "" })).toBeNull();
  });

  it("lists every identifier an item carries", () => {
    const ids = itemIdentifiers({ ...item, epc: SGTIN }).map((i) => i.field);
    expect(ids).toEqual(["GTIN", "Serial", "EPC"]);
  });
});

describe("temporary labels", () => {
  it("numbers them as the reference does, after the highest in use", () => {
    expect(temporaryLabel(42)).toBe("T-0042");
    expect(isTemporaryLabel("T-0042")).toBe(true);
    expect(isTemporaryLabel("T-42")).toBe(false);
    expect(nextTemporaryNumber(["T-0007", "SEAR001", "T-0141", ""])).toBe(142);
    expect(nextTemporaryNumber([])).toBe(1);
  });
});

describe("label stock", () => {
  it("every grid fits its paper", () => {
    for (const s of LABEL_STOCKS) expect(stockFits(s), s.id).toBe(true);
  });

  it("Avery 5160 is 30 a sheet, L7160 21", () => {
    expect(perSheet(LABEL_STOCKS.find((s) => s.id === "avery-5160")!)).toBe(30);
    expect(perSheet(LABEL_STOCKS.find((s) => s.id === "avery-l7160")!)).toBe(21);
  });

  it("fills sheets in order, skipping used slots on the first", () => {
    const stock = LABEL_STOCKS[0];
    const pages = paginate(Array.from({ length: 31 }, (_, i) => i), stock, 2);
    expect(pages).toHaveLength(2);
    expect(pages[0].slice(0, 3)).toEqual([null, null, 0]);
    expect(pages[1].filter((x) => x !== null)).toEqual([28, 29, 30]);
    expect(paginate([], stock)).toHaveLength(1);
  });
});
