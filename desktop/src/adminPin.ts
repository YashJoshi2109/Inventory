/**
 * The admin PIN, checked in the main process (manual section 4).
 *
 * The stored hash lives in config.ini and is read here only; the renderer is
 * told whether a PIN is set and whether a PIN it typed was right, never the
 * hash. The attempt count lives in this process, so reloading the window
 * cannot reset it. Format and rules are ledger/core/pin.ts, the same ones
 * host.py follows.
 */
import { pbkdf2, randomBytes } from "node:crypto";
import { promisify } from "node:util";
import {
  hashPin, parsePinHash, type Pbkdf2Sha256,
} from "../../ledger/core/pin.ts";
import { LocalPinVerifier, type PinVerdict, type PinVerifier } from "../../ledger/service/pin.ts";
import type { ConfigFile } from "./config.ts";

const pbkdf2Async = promisify(pbkdf2);

/** node:crypto PBKDF2: off the main thread, so a 600 000-round check does not freeze the window. */
export const nodePbkdf2: Pbkdf2Sha256 = async (pin, salt, iterations) =>
  new Uint8Array(await pbkdf2Async(pin, salt, iterations, 32, "sha256"));

export const UNSET_MESSAGE_DESKTOP =
  "no admin PIN is set in config.ini; admin actions are blocked until one is (File > Set Admin PIN…)";

export const MIN_PIN_LENGTH = 4;

export class AdminPin implements PinVerifier {
  private readonly gate: LocalPinVerifier;

  constructor(private readonly config: ConfigFile, nowMs: () => number = () => Date.now()) {
    this.gate = new LocalPinVerifier(() => config.get("admin_pin_sha256"), nowMs);
  }

  isSet(): boolean { return this.config.get("admin_pin_sha256") !== ""; }

  async verify(pin: string): Promise<PinVerdict> {
    const verdict = await this.gate.verify(typeof pin === "string" ? pin : "");
    if (!verdict.ok && verdict.reason === "unset") return { ...verdict, message: UNSET_MESSAGE_DESKTOP };
    if (verdict.ok && parsePinHash(this.config.get("admin_pin_sha256"))?.scheme === "legacy-sha256") {
      // Migrate on read, as host.py does: the unsalted hash an older install
      // wrote is replaced the first time the right PIN is typed.
      try { this.config.set("admin_pin_sha256", await hashPin(pin, randomBytes(16), nodePbkdf2)); } catch { /* keep the old one */ }
    }
    return verdict;
  }

  /**
   * Set or change the PIN. Changing one needs the current PIN, through the same
   * attempt limit as every other admin action.
   */
  async change(current: string, next: string): Promise<{ ok: true } | { ok: false; message: string }> {
    if (typeof next !== "string" || next.trim().length < MIN_PIN_LENGTH) {
      return { ok: false, message: `an admin PIN needs at least ${MIN_PIN_LENGTH} characters` };
    }
    if (this.isSet()) {
      const verdict = await this.verify(typeof current === "string" ? current : "");
      if (!verdict.ok) return { ok: false, message: verdict.message };
    }
    this.config.set("admin_pin_sha256", await hashPin(next.trim(), randomBytes(16), nodePbkdf2));
    return { ok: true };
  }
}

