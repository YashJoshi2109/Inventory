/**
 * Admin sessions in the main process (review finding 11): an unlocked page
 * acts with a token the main process issued, never with a claim of its own.
 */
import { describe, expect, it } from "vitest";
import { AdminSessions } from "../adminSession.ts";
import { ADMIN_SESSION_MS, type PinVerdict } from "../../../ledger/service/pin.ts";

const PIN = "2468";
const verifier = { verify: async (p: string): Promise<PinVerdict> => (p === PIN ? { ok: true } : { ok: false, reason: "wrong", message: "bad admin PIN" }) };

describe("AdminSessions", () => {
  it("opens only with the right PIN, then accepts its token until the session idles out", async () => {
    const clock = { ms: 0 };
    const s = new AdminSessions(verifier, () => clock.ms);
    await expect(s.open("0000")).rejects.toThrow(/bad admin PIN/);
    const token = await s.open(PIN);
    expect(token).toMatch(/^adm_[0-9a-f]{64}$/);
    await expect(s.check(token)).resolves.toBeUndefined();
    clock.ms += ADMIN_SESSION_MS - 1;                 // use extends it: idle, not elapsed
    await expect(s.check(token)).resolves.toBeUndefined();
    clock.ms += ADMIN_SESSION_MS + 1;
    await expect(s.check(token)).rejects.toThrow(/session has ended/);
  });

  it("refuses a made-up token, and a PIN still works on its own", async () => {
    const s = new AdminSessions(verifier, () => 0);
    await s.open(PIN);
    await expect(s.check("adm_" + "0".repeat(64))).rejects.toThrow(/session has ended/);
    await expect(s.check("")).rejects.toThrow();
    await expect(s.check(PIN)).resolves.toBeUndefined();
  });

  it("close ends the session at once", async () => {
    const s = new AdminSessions(verifier, () => 0);
    const token = await s.open(PIN);
    s.close();
    await expect(s.check(token)).rejects.toThrow(/session has ended/);
  });
});
