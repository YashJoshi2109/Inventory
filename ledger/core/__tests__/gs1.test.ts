import { describe, it, expect } from "vitest";
import { gtinCheckDigit, isValidGtin, normalizeGtin, parseGs1 } from "../gs1.ts";

describe("GTIN", () => {
  it("computes the mod-10 check digit", () => {
    expect(gtinCheckDigit("0001234567890")).toBe(5);
    expect(gtinCheckDigit("0061414112345")).toBe(2);
  });

  it("zero-pads GTIN-8, 12 and 13 to GTIN-14", () => {
    expect(normalizeGtin("00012345678905")).toBe("00012345678905");
    expect(normalizeGtin("012345678905")).toBe("00012345678905");
    expect(normalizeGtin("614141123452")).toBe("00614141123452");
  });

  it("rejects a bad check digit rather than accepting it", () => {
    expect(normalizeGtin("00012345678904")).toBeNull();
    expect(isValidGtin("00012345678904")).toBe(false);
  });

  it("rejects non-numeric and wrong-length input", () => {
    expect(normalizeGtin("ABC123")).toBeNull();
    expect(normalizeGtin("123")).toBeNull();
    expect(normalizeGtin("")).toBeNull();
  });
});

describe("GS1 Application Identifiers", () => {
  it("parses the parenthesised element string form", () => {
    expect(parseGs1("(01)00614141123452(21)SN-998877")).toEqual({
      gtin: "00614141123452", serial: "SN-998877",
    });
  });

  it("parses GTIN, batch and expiry together", () => {
    expect(parseGs1("(01)00614141123452(10)BATCH-A45(17)261231")).toEqual({
      gtin: "00614141123452", batch: "BATCH-A45", expiry: "261231",
    });
  });

  it("parses the bare concatenated form a wedge scanner emits", () => {
    expect(parseGs1("0100614141123452" + "21" + "SN001")).toEqual({
      gtin: "00614141123452", serial: "SN001",
    });
  });

  it("does not mistake characters inside a serial for the next AI", () => {
    // "SN001" ends in "01", which naive lookahead would read as AI 01.
    expect(parseGs1("0100614141123452" + "21" + "SN001")?.serial).toBe("SN001");
    expect(parseGs1("0100614141123452" + "21" + "1001")?.serial).toBe("1001");
  });

  it("honours the FNC1 separator between variable-length fields", () => {
    const GS = "\x1d";
    expect(parseGs1(`0100614141123452` + `10BATCH-A45${GS}` + `21SN001`)).toEqual({
      gtin: "00614141123452", batch: "BATCH-A45", serial: "SN001",
    });
  });

  it("parses a GS1 Digital Link URL", () => {
    expect(parseGs1("https://rfid.uta.edu/01/00614141123452/21/SN-0001")).toEqual({
      gtin: "00614141123452", serial: "SN-0001",
    });
  });

  it("returns null for unstructured text, never a guess", () => {
    expect(parseGs1("Nissan Battery SN001")).toBeNull();
    expect(parseGs1("LOC-BACK-D4")).toBeNull();
  });

  it("returns null when the embedded GTIN fails its check digit", () => {
    expect(parseGs1("(01)00614141123451")).toBeNull();
  });
});

describe("GS1 inputs the reference station accepts (test_scan_inputs.py)", () => {
  const GS = "\x1d";
  const A = "00012345678905";

  it("reads batch and serial from a GS-separated element string", () => {
    expect(parseGs1("01" + A + "10LOT7" + GS + "21SN9")).toEqual({ gtin: A, batch: "LOT7", serial: "SN9" });
  });

  it("ignores a leading FNC1 and an AIM symbology prefix", () => {
    expect(parseGs1("]C1" + GS + "01" + A + "17261231" + "10AB" + GS + "21X"))
      .toEqual({ gtin: A, expiry: "261231", batch: "AB", serial: "X" });
  });

  it("measures fixed-length AIs it does not keep", () => {
    expect(parseGs1("01" + A + "11260101" + "21SN")).toEqual({ gtin: A, serial: "SN" });
  });

  it("reads a Digital Link on the default resolver, with an escaped serial and a query AI", () => {
    expect(parseGs1("https://id.gs1.org/01/" + A + "/21/SN%2F1?17=261231"))
      .toEqual({ gtin: A, serial: "SN/1", expiry: "261231" });
  });

  it("reads a Digital Link on a brand domain with a path prefix and a short GTIN", () => {
    expect(parseGs1("https://brand.example.com/products/01/012345678905/10/L1"))
      .toEqual({ gtin: A, batch: "L1" });
  });

  it("accepts Digital Link convenience names", () => {
    expect(parseGs1("https://example.com/gtin/" + A + "/ser/S1")).toEqual({ gtin: A, serial: "S1" });
  });

  it("a URL without 01 is not GS1", () => {
    expect(parseGs1("https://example.com/about")).toBeNull();
  });
});
