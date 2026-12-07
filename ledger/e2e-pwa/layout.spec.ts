import { test, expect, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { openApp, scan, shot, signIn, tab } from "./helpers.ts";

/**
 * Every screen of the phone build at phone and tablet sizes, portrait and
 * landscape: nothing scrolls sideways, every control in the page and the
 * bottom nav is at least 44 x 44 px (Fitts; Apple's and WCAG 2.5.5's
 * minimum), and axe finds no WCAG 2.1 AA violation.
 */
const SIZES = [
  { name: "phone-portrait", width: 390, height: 844, touch: true },
  { name: "phone-landscape", width: 844, height: 390, touch: true },
  { name: "tablet-portrait", width: 820, height: 1180, touch: true },
  { name: "tablet-landscape", width: 1180, height: 820, touch: true },
];
const TABS = ["scan", "status", "items", "Event log", "sync", "health"];

async function check(page: Page, label: string) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow, `${label}: page scrolls sideways by ${overflow}px`).toBeLessThanOrEqual(0);

  // Targets: buttons, inputs and selects in the page, the top bar and the bottom nav.
  const small = await page.evaluate(() => {
    const out: string[] = [];
    const scope = document.querySelectorAll("main button, main input, main select, header button, nav[aria-label='Main'] button");
    for (const el of Array.from(scope)) {
      const r = (el as HTMLElement).getBoundingClientRect();
      const style = getComputedStyle(el as HTMLElement);
      if (r.width === 0 || r.height === 0 || style.visibility === "hidden") continue;
      if ((el as HTMLInputElement).type === "file") continue;
      if (r.height < 44 || r.width < 44) {
        out.push(`${el.tagName.toLowerCase()} "${(el.getAttribute("aria-label") ?? el.textContent ?? "").trim().slice(0, 30)}" ${Math.round(r.width)}x${Math.round(r.height)}`);
      }
    }
    return out;
  });
  expect(small, `${label}: targets under 44 px`).toEqual([]);

  const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  expect(axe.violations.map((v) => `${label}: ${v.id} x${v.nodes.length} ${v.nodes[0]?.target.join(" ")}`)).toEqual([]);
}

for (const size of SIZES) {
  test(`every screen at ${size.width}x${size.height} (${size.name})`, async ({ browser }) => {
    test.setTimeout(120_000);
    const ctx = await browser.newContext({
      viewport: { width: size.width, height: size.height }, hasTouch: size.touch, isMobile: true,
    });
    const page = await openApp(ctx);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await shot(page, `pwa-${size.name}-name-gate`);
    await check(page, `${size.name}/name-gate`);
    await signIn(page, "ivy");

    // Something on every screen.
    await tab(page, "items");
    await page.getByLabel("description").fill("Bench supply");
    await page.getByLabel("gtin").fill("00012345678905");
    await page.getByRole("button", { name: "Register item", exact: true }).click();
    await expect(page.getByRole("button", { name: /^ITM-.+-0001$/ })).toBeVisible();
    await scan(page, "LOC-BACK-C3");
    await scan(page, "00012345678905");

    for (const t of TABS) {
      await tab(page, t);
      await page.waitForTimeout(250);
      await shot(page, `pwa-${size.name}-${t.toLowerCase().replace(" ", "-")}`);
      await check(page, `${size.name}/${t}`);
    }
    await ctx.close();
  });
}
