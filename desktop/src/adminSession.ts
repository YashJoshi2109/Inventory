/**
 * Admin sessions checked in the main process.
 *
 * The page can unlock admin once and then act without retyping the PIN
 * (ledger/service ADMIN_SESSION_MS). Calls that change config.ini are checked
 * here again, where the PIN hash lives, so the page cannot simply claim it is
 * unlocked: a correct PIN opens a session and returns a random token, and the
 * page passes that token instead of the PIN. A token lasts as long as the
 * page's own session (idle time, not elapsed), and dies with the process.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { ADMIN_SESSION_MS, type PinVerdict } from "../../ledger/service/pin.ts";

/** Bytes of randomness in a session token. */
const TOKEN_BYTES = 32;
/** Tokens are prefixed so they can never be mistaken for a PIN someone typed. */
const TOKEN_PREFIX = "adm_";

export interface PinCheck {
  verify(pin: string): Promise<PinVerdict>;
}

export class AdminSessions {
  private token: Buffer | null = null;
  private untilMs = 0;

  constructor(private readonly pin: PinCheck, private readonly now: () => number = () => Date.now()) {}

  /** A correct PIN opens the session (replacing any earlier one) and returns its token. */
  async open(pin: string): Promise<string> {
    const verdict = await this.pin.verify(pin);
    if (!verdict.ok) throw new Error(verdict.message);
    const raw = randomBytes(TOKEN_BYTES).toString("hex");
    this.token = Buffer.from(TOKEN_PREFIX + raw, "utf8");
    this.untilMs = this.now() + ADMIN_SESSION_MS;
    return TOKEN_PREFIX + raw;
  }

  close(): void { this.token = null; this.untilMs = 0; }

  /** Extend a live session; false (and nothing extended) when the token is not the live one. */
  touch(credential: string): boolean {
    const given = Buffer.from(credential, "utf8");
    const live = this.token !== null && this.untilMs > this.now()
      && given.length === this.token.length && timingSafeEqual(given, this.token);
    if (live) this.untilMs = this.now() + ADMIN_SESSION_MS;
    return live;
  }

  /** Accept a live session token (and extend it) or a correct PIN; throw with the reason otherwise. */
  async check(credential: string): Promise<void> {
    if (credential.startsWith(TOKEN_PREFIX)) {
      const given = Buffer.from(credential, "utf8");
      const live = this.token !== null && this.untilMs > this.now();
      if (live && this.token && given.length === this.token.length && timingSafeEqual(given, this.token)) {
        this.untilMs = this.now() + ADMIN_SESSION_MS;
        return;
      }
      throw new Error("the admin session has ended; enter the PIN again");
    }
    const verdict = await this.pin.verify(credential);
    if (!verdict.ok) throw new Error(verdict.message);
  }
}
