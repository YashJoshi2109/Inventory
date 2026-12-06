import { test, expect } from "@playwright/test";
import { openApp, phoneContext, scan, shot, signIn, tab } from "./helpers.ts";

/**
 * The phone build with the network cut after the app is installed: register
 * an item, count a shelf, import a handheld export, and see the honest answer
 * for the admin-only changes (they are made on a laptop, where the PIN is).
 * Nothing here may need the network.
 */

function itemTest(): string {
  const lines = ["// Impinj ItemTest export", "Timestamp,EPC,TID,Antenna,RSSI,Phase"];
  const start = Date.UTC(2026, 11, 5, 10, 0, 0);
  for (let s = 0; s < 30; s++) {
    for (let k = 0; k < 4; k++) {
      lines.push(`${new Date(start + s * 1000 + k * 200).toISOString()},E28011700000020F1AD9C0B2,,${s < 12 ? 1 : 3},-48,0`);
    }
  }
  return lines.join("\n");
}

test("offline on a phone: create, count, import a handheld file; admin changes point to the laptop", async ({ browser }) => {
  const context = await phoneContext(browser);
  const page = await openApp(context);
  await signIn(page, "maria");
  await context.setOffline(true);

  for (const [description, serial] of [["Bench power supply", "T-0500"], ["Soldering station", "T-0501"]]) {
    await tab(page, "items");
    await page.getByLabel("description").fill(description);
    await page.getByLabel("Serial number").fill(serial);
    await page.getByRole("button", { name: "Register item", exact: true }).click();
    await expect(page.getByText("Item registered.").last()).toBeVisible();
  }
  await expect(page.getByLabel("Photo (optional)")).toBeVisible();
  const first = page.getByRole("button", { name: /^ITM-.+-0001$/ });
  await expect(first).toBeVisible();

  await first.click();
  await expect(page.getByTestId("admin-elsewhere")).toContainText("on a lab laptop");
  await expect(page.getByRole("button", { name: "Edit item", exact: true })).toHaveCount(0);
  await shot(page, "pwa-item-detail-offline");
  await page.getByRole("button", { name: "Back to items", exact: true }).click();
  await page.getByRole("button", { name: "Relabel", exact: true }).click();
  await expect(page.getByTestId("admin-elsewhere")).toContainText("Relabelling");

  for (const code of ["LOC-BACK-A1", "T-0500", "LOC-BACK-A1", "T-0501", "LOC-BACK-A1", "CMD-CYCLE-COUNT", "T-0500", "CMD-DONE"]) {
    await scan(page, code);
  }
  const summary = page.getByTestId("count-summary");
  await expect(summary).toContainText("1 of 2 expected found");
  await summary.getByRole("button", { name: "Mark 1 missing and finish" }).click();
  await tab(page, "status");
  await expect(page.getByText("missing from Back shelves A-1 (cycle count)").first()).toBeVisible();

  await page.getByRole("button", { name: "Movement", exact: true }).click();
  await expect(page.getByTestId("reader-banner")).toContainText("READER OFFLINE");
  await page.getByLabel("handheld export file").setInputFiles({ name: "itemtest.csv", mimeType: "text/csv", buffer: Buffer.from(itemTest()) });
  await expect(page.getByTestId("rfid-import-preview")).toContainText("including 1 move");
  await page.getByRole("button", { name: "Import 2 observations", exact: true }).click();
  await expect(page.getByTestId("recent-moves")).toContainText("moved to");
  await expect(page.getByTestId("rfid-settings")).toHaveCount(0);
  await shot(page, "pwa-movement-offline");
  await context.close();
});
