import { test, expect, type APIRequestContext, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { connectCloud, openApp, phoneContext, scan, shot, signIn, statusRows, syncCloud, tab } from "./helpers.ts";

/**
 * Two-way sync, phone build against a real backend on PostgreSQL.
 *
 * The backend is seeded with backend/scripts/ledger_fixture.py and backfilled,
 * and an admin turns two-way sync on. Then:
 *
 *   1. a phone, offline, moves the Zebra printer to shelf A1 and registers a
 *      thermal camera on B1; back online it syncs, and the cloud's stock shows
 *      both, the camera as a new cloud item;
 *   2. someone stocks a walkie talkie out in the cloud; the phone's next sync
 *      shows 2 left on F1;
 *   3. two devices put the Zebra on different shelves seconds apart; the cloud
 *      applies the first and holds the second for review, both devices show
 *      the conflict; the admin keeps the second; after their next sync both
 *      devices and the cloud agree it is on C1.
 */
const BACKEND = fileURLToPath(new URL("../../backend/", import.meta.url));
const python = process.env.BACKEND_PYTHON ?? "python3";
const ADMIN = "e2e-lab-admin";
const ADMIN_PASSWORD = "e2e-admin-password-1";
const ZEBRA = "E280111222233344440030";

function backend(...args: string[]): string {
  return execFileSync(python, ["scripts/e2e_seed_inventory.py", ...args], {
    cwd: BACKEND,
    env: { ...process.env, PYTHONPATH: ".", ENVIRONMENT: "development", DATABASE_SSL: "false",
           SECRET_KEY: process.env.SECRET_KEY ?? "e2e-only-secret-key-not-for-production-use" },
    encoding: "utf8",
  });
}

class Cloud {
  private headers: Record<string, string> = {};
  constructor(private readonly api: APIRequestContext) {}

  async signIn() {
    const r = await this.api.post("/api/v1/auth/login", { data: { username: ADMIN, password: ADMIN_PASSWORD } });
    expect(r.ok()).toBe(true);
    this.headers = { Authorization: `Bearer ${(await r.json()).access_token as string}` };
  }

  async get<T>(path: string): Promise<T> {
    const r = await this.api.get(`/api/v1${path}`, { headers: this.headers });
    expect(r.ok(), `${path}: ${r.status()}`).toBe(true);
    return (await r.json()) as T;
  }

  async send<T>(method: "post" | "put", path: string, data: unknown): Promise<T> {
    const r = await this.api[method](`/api/v1${path}`, { headers: this.headers, data });
    expect(r.ok(), `${path}: ${r.status()} ${await r.text()}`).toBe(true);
    return (await r.json()) as T;
  }

  async item(q: string): Promise<{ id: number; total_quantity: number }> {
    const page = await this.get<{ items: { id: number; name: string; total_quantity: number }[] }>(
      `/items?q=${encodeURIComponent(q)}`);
    const found = page.items.find((i) => i.name === q);
    expect(found, `cloud item ${q}`).toBeTruthy();
    return found!;
  }

  async stock(q: string): Promise<Record<string, number>> {
    const { id } = await this.item(q);
    const levels = await this.get<{ location_code: string; quantity: number }[]>(`/items/${id}/stock-levels`);
    return Object.fromEntries(levels.filter((l) => Number(l.quantity) !== 0)
      .map((l) => [l.location_code, Number(l.quantity)]));
  }
}

async function audit(page: Page, label: string) {
  const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  expect(axe.violations.map((v) => `${label}: ${v.id} x${v.nodes.length} ${v.nodes[0]?.target.join(" ")}`)).toEqual([]);
}

async function statusOf(page: Page, name: string): Promise<string> {
  return (await statusRows(page)).find((r) => r.includes(name)) ?? "";
}

test.beforeAll(() => {
  backend("reset");                                      // other specs' phones must not be ingested here
  const report = JSON.parse(backend("seed").trim().split("\n").pop()!);
  expect(report.delivered.failed).toBe(0);
  backend("admin", ADMIN, ADMIN_PASSWORD);
});

test.afterAll(() => { backend("reset"); });

test("scans made offline reach cloud stock, cloud stock reaches the phone, and a conflict waits for a person",
  async ({ browser, request }) => {
    test.setTimeout(240_000);
    const cloud = new Cloud(request);
    await cloud.signIn();
    const state = await cloud.send<{ mode: string }>("put", "/ledger/cloud/ingest", { mode: "on" });
    expect(state.mode).toBe("on");

    const ctxA = await phoneContext(browser);
    const a = await openApp(ctxA);
    await a.emulateMedia({ reducedMotion: "reduce" });
    await signIn(a, "maria");
    await tab(a, "sync");
    await connectCloud(a, "Maria's phone");
    expect(await statusOf(a, "Zebra label printer")).toContain("1 × LOC-D2");

    await test.step("offline: move one item and register another; online: the cloud applies both", async () => {
      await ctxA.setOffline(true);
      await scan(a, "LOC:A1");
      await scan(a, ZEBRA);
      await tab(a, "items");
      await a.getByLabel("description").fill("Thermal camera");
      await a.getByLabel("Serial number").fill("SN-TC-0001");
      await a.getByRole("button", { name: "Register item", exact: true }).click();
      await scan(a, "LOC:B1");
      await scan(a, "SN-TC-0001");
      expect(await statusOf(a, "Zebra label printer")).toContain("on Shelf A1");
      await ctxA.setOffline(false);
      await syncCloud(a);

      expect(await cloud.stock("Zebra label printer")).toEqual({ A1: 1 });
      expect(await cloud.stock("Thermal camera")).toEqual({ B1: 1 });
      await expect(a.getByTestId("cloud-last-sent")).toContainText("rows");
      await syncCloud(a);                                  // the cloud's new balances come back
      expect(await statusOf(a, "Zebra label printer")).toContain("1 × LOC-A1");
      await tab(a, "sync");
      await expect(a.getByTestId("cloud-last-received")).toContainText("rows");
      await a.getByTestId("cloud-directions").scrollIntoViewIfNeeded();
      await shot(a, "twoway-phone-sync-directions");
      await audit(a, "sync card, light");
    });

    await test.step("a stock-out in the cloud shows on the phone", async () => {
      const walkie = await cloud.item("Walkie talkie");
      const levels = await cloud.get<{ location_id: number; location_code: string }[]>(`/items/${walkie.id}/stock-levels`);
      const f1 = levels.find((l) => l.location_code === "F1")!;
      await cloud.send("post", "/scans/stock-out", { item_id: walkie.id, location_id: f1.location_id, quantity: 1,
                                                    reason: "e2e: used in the field" });
      await syncCloud(a);
      expect(await statusOf(a, "Walkie talkie")).toContain("2 × LOC-F1");
      await tab(a, "status");
      await shot(a, "twoway-phone-status-quantities");
      await audit(a, "status with quantities, light");
      await a.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
      await shot(a, "twoway-phone-status-quantities-dark");
      await audit(a, "status with quantities, dark");
      await a.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
    });

    await test.step("two devices disagree: held for review, resolved, every device converges", async () => {
      const ctxB = await phoneContext(browser);
      const b = await openApp(ctxB);
      await signIn(b, "ali");
      await tab(b, "sync");
      await connectCloud(b, "Lab laptop (browser)");

      await scan(a, "LOC:B1");
      await scan(a, ZEBRA);
      await scan(b, "LOC:C1");
      await scan(b, ZEBRA);
      await syncCloud(a);
      await syncCloud(b);
      await syncCloud(a);
      expect(await statusOf(a, "Zebra label printer")).toContain("conflict");
      expect(await statusOf(b, "Zebra label printer")).toContain("conflict");
      expect(await cloud.stock("Zebra label printer")).toEqual({ B1: 1 });      // the first applied, the second held

      const { reviews } = await cloud.get<{ reviews: { id: number; kind: string; events: { event_id: string; location_context: string }[] }[] }>(
        "/ledger/cloud/review");
      const conflict = reviews.find((r) => r.kind === "conflict");
      expect(conflict).toBeTruthy();
      const keep = conflict!.events.find((e) => e.location_context === "LOC-C1")!;
      await cloud.send("post", `/ledger/cloud/review/${conflict!.id}/resolve`, { keep_event_id: keep.event_id });
      expect(await cloud.stock("Zebra label printer")).toEqual({ C1: 1 });

      await syncCloud(a);
      await syncCloud(b);
      for (const p of [a, b]) {
        const row = await statusOf(p, "Zebra label printer");
        expect(row).toContain("on Shelf C1");
        expect(row).not.toContain("conflict");
        expect(row).toContain("1 × LOC-C1");
      }
      const where = await cloud.get<{ items: Record<string, { whereabouts: { location: string }; conflict: boolean }> }>(
        `/ledger/whereabouts?item_ids=${(await cloud.item("Zebra label printer")).id}`);
      const w = Object.values(where.items)[0];
      expect([w.whereabouts.location, w.conflict]).toEqual(["LOC-C1", false]);
      const check = await cloud.get<{ in_sync: boolean; differences: unknown[] }>("/ledger/cloud/resync-check");
      expect(check.differences).toEqual([]);
      await shot(b, "twoway-converged-second-device");
      await ctxB.close();
    });

    await ctxA.close();
  });
