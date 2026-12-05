import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  NO_PIN_ATTEMPTS, PIN_FREE_FAILS, PIN_LOCK_SECONDS, constantTimeEqual, hashPin,
  parsePinHash, pinLockedForMs, recordPinAttempt, verifyPinHash,
} from "../pin.ts";
import { webCryptoKdf } from "../../service/pin.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const VECTORS = JSON.parse(readFileSync(join(HERE, "..", "..", "fixtures", "sync", "pin_vectors.json"), "utf8"))
  .vectors as { pin: string; stored: string; ok: boolean }[];

describe("admin PIN hash", () => {
  for (const v of VECTORS) {
    it(`agrees with Python hashlib: ${v.ok ? "accepts" : "refuses"} ${v.pin} against ${v.stored.slice(0, 22) || "(empty)"}`, async () => {
      expect(await verifyPinHash(v.pin, v.stored, webCryptoKdf)).toBe(v.ok);
    });
  }

  it("writes the format Python reads, salted, and verifies it", async () => {
    const salt = new Uint8Array(16).fill(7);
    const stored = await hashPin("246810", salt, webCryptoKdf.pbkdf2, 1000);
    expect(stored).toMatch(/^pbkdf2_sha256\$1000\$(07){16}\$[0-9a-f]{64}$/);
    expect(await verifyPinHash("246810", stored, webCryptoKdf)).toBe(true);
    expect(await verifyPinHash("246811", stored, webCryptoKdf)).toBe(false);
    const other = await hashPin("246810", new Uint8Array(16).fill(8), webCryptoKdf.pbkdf2, 1000);
    expect(other).not.toBe(stored);
  });

  it("an empty PIN or an unrecognised hash matches nothing (fail closed)", async () => {
    expect(parsePinHash("")).toBeNull();
    expect(parsePinHash("pbkdf2_sha256$x$00$00")).toBeNull();
    expect(await verifyPinHash("", VECTORS[0].stored, webCryptoKdf)).toBe(false);
  });

  it("compares without depending on where the strings differ", () => {
    expect(constantTimeEqual("abcd", "abcd")).toBe(true);
    expect(constantTimeEqual("abcd", "abce")).toBe(false);
    expect(constantTimeEqual("abcd", "abc")).toBe(false);
  });
});

describe("PIN attempt limit", () => {
  it("allows the free attempts, then makes each further one wait", () => {
    let s = NO_PIN_ATTEMPTS;
    for (let i = 0; i < PIN_FREE_FAILS - 1; i++) s = recordPinAttempt(s, false, 1000);
    expect(pinLockedForMs(s, 1000)).toBe(0);
    s = recordPinAttempt(s, false, 1000);
    expect(pinLockedForMs(s, 1000)).toBe(PIN_LOCK_SECONDS * 1000);
    expect(pinLockedForMs(s, 1000 + PIN_LOCK_SECONDS * 1000)).toBe(0);
  });

  it("a correct PIN resets the count", () => {
    let s = NO_PIN_ATTEMPTS;
    for (let i = 0; i < PIN_FREE_FAILS; i++) s = recordPinAttempt(s, false, 0);
    s = recordPinAttempt(s, true, 0);
    expect(s).toEqual(NO_PIN_ATTEMPTS);
  });
});
