import { test, expect } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DESKTOP, launch, login, registerItem, removeRoot, tab, wedgeScan } from "./fixtures.ts";

/**
 * Evidence, not a gate: screenshots of the desktop windows in light and dark,
 * written to the repository's .playwright-mcp/ folder (ignored by git).
 * Run with `npm run screenshots`.
 */
const OUT = process.env.SCREENSHOT_DIR ?? join(DESKTOP, "..", ".playwright-mcp");

for (const theme of ["light", "dark"] as const) {
  test(`desktop windows, ${theme}`, async () => {
    mkdirSync(OUT, { recursive: true });
    const a = await launch({ colorScheme: theme });
    const { page, app } = a;
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1280, 820));
    await page.evaluate((t) => localStorage.setItem("ledger-theme", t), theme);
    await page.reload();
    // Let the page's entry transitions settle before each shot.
    const shot = async (name: string) => {
      await page.waitForTimeout(600);
      await page.screenshot({ path: join(OUT, `desktop-${name}-${theme}.png`) });
    };

    await expect(page.getByLabel("your name")).toBeFocused();
    await shot("1-name-gate");
    await login(page, "yash");
    await registerItem(page, "NMC 21700 Cell", "00614141123452");
    await tab(page, "scan");
    await wedgeScan(page, "LOC-BACK-A1");
    await wedgeScan(page, "00614141123452");
    await expect(page.locator("[data-scan-result]")).toContainText("NMC 21700 Cell");
    await shot("2-scan");
    await tab(page, "status");
    await expect(page.locator("tbody tr").first()).toBeVisible();
    await shot("3-status");
    await tab(page, "sync");
    await expect(page.getByRole("button", { name: "Choose folder…" })).toBeVisible();
    await shot("4-sync");

    const opened = app.waitForEvent("window");
    await app.evaluate(({ Menu }) => {
      const file = Menu.getApplicationMenu()!.items.find((i) => i.label === "File")!;
      file.submenu!.items.find((i) => i.label === "Set Admin PIN…")!.click();
    });
    const dlg = await opened;
    await dlg.emulateMedia({ colorScheme: theme });
    await expect(dlg.getByRole("button", { name: "Save PIN" })).toBeVisible();
    await dlg.screenshot({ path: join(OUT, `desktop-5-pin-dialog-${theme}.png`) });

    await a.close();
    removeRoot(a.root);
  });
}
