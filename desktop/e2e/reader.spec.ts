import { test, expect } from "@playwright/test";
import { createServer } from "node:net";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DESKTOP, launch, login, removeRoot, tab, type Instance } from "./fixtures.ts";

/**
 * Live RFID input on the desktop: a handheld bridge posts reads to the local
 * push endpoint, the main process windows them, and the page writes the
 * observation rows to this device's log; the raw reads land in
 * data/raw_rfid/. With no input the Movement view says READER OFFLINE, and it
 * says so again once the input stops.
 */

const KEY = "e2e-key-".padEnd(48, "0");
const EPC = "E28011700000020F1AD9C0A1";
/** The hub's liveness window (desktop/src/reader/hub.ts READER_LIVE_SECONDS) plus a margin. */
const IDLE_MS = 12_000;
/** How often the simulated bridge posts. */
const STREAM_INTERVAL_MS = 400;

let inst: Instance;
let port = 0;

/** A port nothing is listening on, so two runs never collide. */
async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => resolve(p));
    });
  });
}

const post = (path: string, body: unknown) => fetch(`http://127.0.0.1:${port}${path}`, {
  method: "POST", headers: { "Content-Type": "application/json", "X-Scanner-Key": KEY }, body: JSON.stringify(body),
});

function logRows(): string[][] {
  const file = readdirSync(inst.dataDir).find((f) => /^log_.*\.csv$/.test(f));
  if (!file) return [];
  return readFileSync(join(inst.dataDir, file), "utf8").trim().split(/\r?\n/).slice(1).map((l) => l.split(","));
}

test.beforeAll(async () => {
  port = await freePort();
  inst = await launch({ reader: { push_enabled: "true", push_port: String(port), push_key: KEY } });
  await login(inst.page, "maria");
});
test.afterAll(async () => { await inst.close(); removeRoot(inst.root); });

test("READER OFFLINE with nothing arriving; pushed reads become observation rows and a raw archive", async () => {
  const { page } = inst;
  await tab(page, "status");
  await page.getByRole("button", { name: "Movement", exact: true }).click();
  const banner = page.getByTestId("reader-banner");
  await expect(banner).toHaveAttribute("data-live", "false");
  await expect(banner).toContainText("READER OFFLINE");
  await expect(banner).toContainText("no read or heartbeat");

  // A wrong key is refused and changes nothing.
  const refused = await fetch(`http://127.0.0.1:${port}/api/read`, {
    method: "POST", headers: { "Content-Type": "application/json", "X-Scanner-Key": "wrong" },
    body: JSON.stringify({ epc: EPC, antenna: 1, rssi: -50 }),
  });
  expect(refused.status).toBe(401);

  // A bridge streaming: antenna 1 for a few windows, then antenna 3 for more
  // than N windows. The main process's window timer runs on its own clock, so
  // the reads are steady rather than one per window.
  let posted = 0;
  for (const [antenna, ms] of [[1, 7_000], [3, 14_000]] as const) {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      const res = await post("/api/read", { reads: [{ epc: EPC, antenna, rssi: -45, count: 8, reader_id: "unitech-rp902-01" }] });
      expect(res.status).toBe(200);
      posted++;
      await page.waitForTimeout(STREAM_INTERVAL_MS);
    }
    await expect(banner).toHaveAttribute("data-live", "true");
  }
  await expect.poll(() => logRows().filter((r) => r[5] === "observation").map((r) => [r[16], r[7]]), { timeout: 15_000 })
    .toEqual([["appeared", "LOC-ZONE-A"], ["moved", "LOC-ZONE-C"]]);
  const obs = logRows().filter((r) => r[5] === "observation");
  for (const r of obs) {
    expect(r[3], "an automated observation has a blank user").toBe("");
    expect(r[9]).toBe("unitech-rp902-01");
  }
  await expect(page.getByTestId("recent-moves")).toContainText("moved to");
  await page.screenshot({ path: join(DESKTOP, "..", ".screenshots", "desktop-movement-live.png") });

  const raw = readdirSync(join(inst.dataDir, "raw_rfid"));
  expect(raw).toHaveLength(1);
  const rawRows = readFileSync(join(inst.dataDir, "raw_rfid", raw[0]), "utf8").trim().split(/\r?\n/);
  expect(rawRows.length - 1, "every pushed read is archived").toBe(posted);

  // A handheld trigger pull goes through the scan grammar and keeps its fields.
  expect((await post("/api/scan", { epc: EPC, reader_id: "unitech-rp902-01", read_count: 3, avg_rssi_dbm: -51.5 })).status).toBe(200);
  await expect.poll(() => logRows().filter((r) => r[5] === "epc").map((r) => [r[9], r[11], r[12]]), { timeout: 10_000 })
    .toEqual([["unitech-rp902-01", "-51.5", "3"]]);

  // And when the bridge goes quiet, the page says so.
  await page.waitForTimeout(IDLE_MS);
  await expect(banner).toHaveAttribute("data-live", "false");
  await expect(banner).toContainText("READER OFFLINE");
  expect(inst.external).toEqual([]);
});
