import { test, expect } from "@playwright/test";
import {
  connectCloud, openApp, phoneContext, scan, shot, signIn, statusRows, syncCloud, tab,
} from "./helpers.ts";

/**
 * Acceptance tests 4 and 11's first half on phones, through the cloud relay:
 * two phones (separate browser contexts, phone viewport, touch), the phone
 * build served as in production, a real backend on PostgreSQL.
 *
 *   both register with the cloud; A registers an item and both sync it in;
 *   both go offline (airplane mode) and keep scanning -- A places, B checks
 *   out, seconds apart; both come back online and sync; statuses converge
 *   and the place/take is in the conflict queue on both.
 */
const GTIN = "00614141123452";

test("two phones scan offline, reconnect, converge, and queue the conflict on both", async ({ browser }) => {
  test.setTimeout(150_000);
  const ctxA = await phoneContext(browser);
  const ctxB = await phoneContext(browser);
  const a = await openApp(ctxA);
  const b = await openApp(ctxB);
  await signIn(a, "alice");
  await signIn(b, "bob");

  await connectCloud(a, "Alice's phone");
  await connectCloud(b, "Bob's phone");

  // A registers the item and pushes it; B pulls it.
  await tab(a, "items");
  await a.getByLabel("description").fill("NMC 21700 Cell");
  await a.getByLabel("gtin").fill(GTIN);
  await a.getByRole("button", { name: "Register item", exact: true }).click();
  await expect(a.getByRole("button", { name: /^ITM-.+-0001$/ })).toBeVisible();
  await syncCloud(a);
  await syncCloud(b);
  await tab(b, "items");
  // The item list, not the folded ledger table below it, which names it too.
  await expect(b.getByRole("button", { name: /^ITM-.+-0001$/ })).toBeVisible();
  await expect(b.getByText("NMC 21700 Cell").first()).toBeVisible();

  // Airplane mode on both. Scanning carries on from IndexedDB.
  await ctxA.setOffline(true);
  await ctxB.setOffline(true);
  await scan(a, "LOC-BACK-A1");
  await scan(a, GTIN);
  await scan(b, "CMD-CHECKOUT");
  await scan(b, GTIN);
  await tab(a, "sync");
  const cardA = a.getByTestId("cloud-sync");
  await expect(cardA.getByText("Offline", { exact: true })).toBeVisible();
  await expect(cardA.getByRole("button", { name: "Sync with cloud" })).toBeDisabled();
  await shot(a, "pwa-sync-offline-phone-a");

  // Each phone sees only its own story while offline.
  expect((await statusRows(a))[0]).toContain("on-shelf-LOC-BACK-A1");
  expect((await statusRows(b))[0]).toContain("checked-out-by-bob");

  // A reload in airplane mode still opens the app from the service worker.
  await b.reload();
  await signIn(b, "bob");
  expect((await statusRows(b))[0]).toContain("checked-out-by-bob");

  // Back online: both sync (A twice, so it also has B's rows).
  await ctxA.setOffline(false);
  await ctxB.setOffline(false);
  await syncCloud(a);
  await syncCloud(b);
  await syncCloud(a);

  const sa = await statusRows(a);
  const sb = await statusRows(b);
  expect(sa).toEqual(sb);
  expect(sa[0]).toContain("conflict");
  await shot(a, "pwa-status-converged-phone-a");
  await shot(b, "pwa-status-converged-phone-b");

  for (const [p, name] of [[a, "a"], [b, "b"]] as const) {
    await tab(p, "sync");
    const queue = p.getByTestId("conflict-queue");
    await expect(queue).toContainText(/ITM-.+-0001/);
    // Both events, one from each phone, are named in the entry.
    const ids = ((await queue.textContent()) ?? "").match(/INV[0-9A-F]{10}-\d{6}/g) ?? [];
    expect(new Set(ids.map((id) => id.slice(0, 13))).size).toBe(2);       // one from each phone
    await queue.scrollIntoViewIfNeeded();
    await shot(p, `pwa-conflict-queue-phone-${name}`);
  }
  await expect(a.getByTestId("cloud-last-synced")).toContainText("Last synced to cloud");

  await ctxA.close();
  await ctxB.close();
});

test("a phone that reconnects syncs by itself, without a tap", async ({ browser }) => {
  const ctxA = await phoneContext(browser);
  const ctxB = await phoneContext(browser);
  const a = await openApp(ctxA);
  const b = await openApp(ctxB);
  await signIn(a, "carol");
  await signIn(b, "dan");
  await connectCloud(a, "C");
  await connectCloud(b, "D");

  await ctxA.setOffline(true);
  await scan(a, "LOC-RFID-DESK");
  await ctxA.setOffline(false);                 // the 'online' event starts a sync
  await expect.poll(async () => {
    await syncCloud(b);
    await tab(b, "Event log");
    return b.getByText("LOC-RFID-DESK").count();
  }, { timeout: 20_000 }).toBeGreaterThan(0);

  await ctxA.close();
  await ctxB.close();
});

test("Disconnect revokes the phone's token in the cloud, and the old token is refused", async ({ browser }) => {
  const ctx = await phoneContext(browser);
  const p = await openApp(ctx);
  await signIn(p, "erin");
  await connectCloud(p, "Erin's phone");

  // The device token, as this phone keeps it (localStorage, raid_ledger_cloud:<device id>).
  const { deviceId, token } = await p.evaluate(() => {
    const key = Object.keys(localStorage).find((k) => k.startsWith("raid_ledger_cloud:"))!;
    return { deviceId: key.slice("raid_ledger_cloud:".length), token: JSON.parse(localStorage.getItem(key)!).token as string };
  });
  expect(token).toBeTruthy();
  const auth = { Authorization: `Bearer ${token}` };
  expect((await p.request.get("/api/v1/ledger/rows?since=0", { headers: auth })).status()).toBe(200);

  const card = p.getByTestId("cloud-sync");
  const revoke = p.waitForResponse((r) =>
    r.request().method() === "DELETE" && r.url().endsWith(`/api/v1/ledger/devices/${deviceId}`));
  await card.getByRole("button", { name: "Disconnect" }).click();
  expect((await revoke).status()).toBe(204);

  await expect(card.getByText("Not connected", { exact: true })).toBeVisible();
  await expect(card.getByTestId("cloud-notice")).toHaveText(
    "Cloud sync is off. The cloud revoked this phone's token; the rows it already sent stay there.");
  expect(await p.evaluate((id) => JSON.parse(localStorage.getItem(`raid_ledger_cloud:${id}`)!).token, deviceId)).toBe("");

  // The relay refuses the old token from now on.
  expect((await p.request.get("/api/v1/ledger/rows?since=0", { headers: auth })).status()).toBe(401);
  await shot(p, "pwa-disconnect-revoked");

  await ctx.close();
});
