/**
 * Admin PIN verification for the service layer.
 *
 * Two verifiers behind one interface:
 *   - HostPinVerifier (bridge/client.ts): the local host checks the PIN with
 *     hashlib against config.ini and keeps the attempt count. The hash never
 *     leaves the machine's config file, and a page reload does not reset the
 *     limit. This is what the shipped program uses.
 *   - LocalPinVerifier (here): WebCrypto PBKDF2 against a hash the caller
 *     holds, with the same attempt limit in memory. For a desktop shell that
 *     reads config.ini itself, and for tests.
 *
 * The rules -- stored format, constant-time compare, attempt limit -- are
 * core/pin.ts in both cases.
 */
import {
  NO_PIN_ATTEMPTS, pinLockedForMs, recordPinAttempt, verifyPinHash,
  type Pbkdf2Sha256, type PinAttempts, type Sha256,
} from "../core/pin.ts";

export type PinVerdict =
  | { ok: true }
  | { ok: false; reason: "wrong" | "locked" | "unset" | "unavailable"; retryAfterS?: number; message: string };

export interface PinVerifier {
  verify(pin: string): Promise<PinVerdict>;
}

/** PBKDF2-HMAC-SHA256 and SHA-256 on Web Crypto (browser, Node 20+, Electron). */
export const webCryptoKdf: { pbkdf2: Pbkdf2Sha256; sha256: Sha256 } = {
  async pbkdf2(pin, salt, iterations) {
    const key = await crypto.subtle.importKey(
      "raw", new TextEncoder().encode(pin), "PBKDF2", false, ["deriveBits"]);
    const bits = await crypto.subtle.deriveBits(
      { name: "PBKDF2", hash: "SHA-256", salt: salt as BufferSource, iterations }, key, 256);
    return new Uint8Array(bits);
  },
  async sha256(text) {
    return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  },
};

/** How long an unlocked admin session lasts without use. */
export const ADMIN_SESSION_MS = 5 * 60 * 1000;

export const UNSET_MESSAGE =
  "no admin PIN is set in config.ini; admin actions are blocked until one is (run the program with --set-admin-pin)";

/**
 * The phone build: there is no config.ini, and the admin PIN never leaves a
 * laptop's (docs/MOBILE_PWA.md). Admin actions are refused with the reason,
 * so the person knows to make them at the station rather than retry a PIN.
 */
export const PHONE_UNSET_MESSAGE =
  "admin changes (revise, retire, relabel, RFID settings) are made on a lab laptop: the admin PIN is never kept on a phone";

export class NoAdminOnThisDevice implements PinVerifier {
  async verify(): Promise<PinVerdict> {
    return { ok: false, reason: "unset", message: PHONE_UNSET_MESSAGE };
  }
}

export class LocalPinVerifier implements PinVerifier {
  private attempts: PinAttempts = NO_PIN_ATTEMPTS;

  constructor(
    private readonly storedHash: () => string,
    private readonly nowMs: () => number = () => Date.now(),
  ) {}

  async verify(pin: string): Promise<PinVerdict> {
    const stored = (this.storedHash() ?? "").trim();
    if (!stored) return { ok: false, reason: "unset", message: UNSET_MESSAGE };
    if (!pin) return { ok: false, reason: "wrong", message: "admin PIN required" };
    const wait = pinLockedForMs(this.attempts, this.nowMs());
    if (wait > 0) {
      const s = Math.ceil(wait / 1000);
      return { ok: false, reason: "locked", retryAfterS: s, message: `too many wrong admin PINs - try again in ${s} s` };
    }
    const ok = await verifyPinHash(pin, stored, webCryptoKdf);
    this.attempts = recordPinAttempt(this.attempts, ok, this.nowMs());
    return ok ? { ok: true } : { ok: false, reason: "wrong", message: "bad admin PIN" };
  }
}
