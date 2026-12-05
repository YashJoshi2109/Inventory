/**
 * The admin PIN (manual section 4): its stored format, its comparison, and its
 * attempt limit. Pure: the key derivation is passed in, so the same rules run
 * on WebCrypto in the browser, on node:crypto in an Electron main process, and
 * -- in host.py -- on hashlib, which writes the identical format.
 *
 * Stored in config.ini as `admin_pin_sha256` (the key name is the baseline's
 * and is kept so an existing config.ini keeps working):
 *
 *     pbkdf2_sha256$<iterations>$<salt hex>$<hash hex>     current
 *     <64 hex>                                            legacy unsalted sha256
 *
 * A six-digit PIN has 10^6 values, so a bare sha256 is reversed by a lookup
 * table in about a second by anyone who can read config.ini. Salted PBKDF2
 * makes each install its own search and each guess cost a fraction of a
 * second. It cannot make a six-digit PIN strong against someone holding the
 * file -- the manual says the PIN guards against accidents, not that -- but it
 * stops the stored value from being the PIN in disguise. The attempt limit is
 * what stops online guessing through the program itself.
 */

export const PIN_HASH_SCHEME = "pbkdf2_sha256";
/** OWASP 2023 figure for PBKDF2-HMAC-SHA256; the same as the reference. */
export const PIN_HASH_ITERATIONS = 600_000;
/** Wrong PINs allowed in a row before each further attempt has to wait. */
export const PIN_FREE_FAILS = 5;
/** The wait after the last wrong PIN once the free attempts are spent. */
export const PIN_LOCK_SECONDS = 30;

/** PBKDF2-HMAC-SHA256 of `pin` -> 32 bytes. Supplied by the caller. */
export type Pbkdf2Sha256 = (pin: string, salt: Uint8Array, iterations: number) => Promise<Uint8Array>;
/** SHA-256 of UTF-8 `text` -> 32 bytes. Only needed for legacy hashes. */
export type Sha256 = (text: string) => Promise<Uint8Array>;

export type ParsedPinHash =
  | { scheme: "pbkdf2_sha256"; iterations: number; salt: Uint8Array; hashHex: string }
  | { scheme: "legacy-sha256"; hashHex: string };

export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function fromHex(hex: string): Uint8Array | null {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return out;
}

/** Parse a stored PIN hash, or null for anything unrecognised (which matches nothing). */
export function parsePinHash(stored: string): ParsedPinHash | null {
  const s = (stored ?? "").trim();
  if (/^[0-9a-fA-F]{64}$/.test(s)) return { scheme: "legacy-sha256", hashHex: s.toLowerCase() };
  const parts = s.split("$");
  if (parts.length !== 4 || parts[0] !== PIN_HASH_SCHEME) return null;
  if (!/^\d+$/.test(parts[1])) return null;
  const iterations = Number(parts[1]);
  const salt = fromHex(parts[2]);
  if (iterations < 1 || !salt || !/^[0-9a-f]{64}$/.test(parts[3])) return null;
  return { scheme: "pbkdf2_sha256", iterations, salt, hashHex: parts[3] };
}

export function formatPinHash(iterations: number, salt: Uint8Array, derived: Uint8Array): string {
  return `${PIN_HASH_SCHEME}$${iterations}$${toHex(salt)}$${toHex(derived)}`;
}

/**
 * Compare two equal-length hex digests without an early exit, so the time
 * taken says nothing about how many leading characters matched.
 */
export function constantTimeEqual(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

export async function hashPin(
  pin: string, salt: Uint8Array, pbkdf2: Pbkdf2Sha256, iterations = PIN_HASH_ITERATIONS,
): Promise<string> {
  return formatPinHash(iterations, salt, await pbkdf2(pin, salt, iterations));
}

/** Check a PIN against either stored format. An empty or unrecognised hash matches nothing. */
export async function verifyPinHash(
  pin: string, stored: string, kdf: { pbkdf2: Pbkdf2Sha256; sha256: Sha256 },
): Promise<boolean> {
  const parsed = parsePinHash(stored);
  if (!parsed || !pin) return false;
  if (parsed.scheme === "legacy-sha256") {
    return constantTimeEqual(toHex(await kdf.sha256(pin)), parsed.hashHex);
  }
  const derived = toHex(await kdf.pbkdf2(pin, parsed.salt, parsed.iterations));
  return constantTimeEqual(derived, parsed.hashHex);
}

/**
 * Attempt limiting. After PIN_FREE_FAILS wrong PINs in a row, each further
 * attempt waits PIN_LOCK_SECONDS after the last wrong one; a correct PIN resets
 * the count. Same rule as the reference station.
 */
export interface PinAttempts {
  fails: number;
  lastFailMs: number;
}

export const NO_PIN_ATTEMPTS: PinAttempts = { fails: 0, lastFailMs: 0 };

/** Milliseconds until the next attempt is accepted; 0 when not locked. */
export function pinLockedForMs(state: PinAttempts, nowMs: number): number {
  if (state.fails < PIN_FREE_FAILS) return 0;
  return Math.max(0, state.lastFailMs + PIN_LOCK_SECONDS * 1000 - nowMs);
}

export function recordPinAttempt(state: PinAttempts, ok: boolean, nowMs: number): PinAttempts {
  return ok ? { fails: 0, lastFailMs: 0 } : { fails: state.fails + 1, lastFailMs: nowMs };
}
