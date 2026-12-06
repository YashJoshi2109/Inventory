import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

/**
 * The admin's two-way sync switch (top bar on a desktop, More sheet on a
 * phone) and the Ledger page's review tools, with the API mocked.
 */
type Role = "admin" | "manager" | "viewer";
type Mode = "off" | "dry_run" | "on";

const SHOTS = process.env.SCREENSHOT_DIR
  ?? resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", ".screenshots");
mkdirSync(SHOTS, { recursive: true });

const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };

function user(role: Role) {
  return {
    id: 7, email: `${role}@example.edu`, username: `lab-${role}`, full_name: `Lab ${role}`, is_active: true,
    is_superuser: false, email_verified: true, avatar_url: null, last_login_at: null,
    created_at: "2026-01-01T00:00:00Z", roles: [{ id: 1, name: role, description: null }],
  };
}

function report(over: Record<string, unknown> = {}) {
  return {
    dry_run: true, started_at: "2026-12-06T11:58:00Z", finished_at: "2026-12-06T11:58:01Z", rows_seen: 6, rows_total: 6,
    applied: 3, noop: 1, held: 1, skipped: 1, reversed: 0, voided: 0, waiting: 0, items_created: 1,
    items_revised: 0, reviews_opened: 1, retried: 0, cursor: 42, errors: [],
    changes: ["INV0A1B2C3D4E-000004: TRANSFER 1 x PR-ZEBRA170-001 LOC-D2 -> LOC-A1",
              "INV0A1B2C3D4E-I-000001: new item ITM-0001 (Thermal camera) from INV0A1B2C3D4E"],
    ...over,
  };
}

interface Mock { mode: Mode; puts: Mode[]; histories: boolean[]; ingestCalls: number; resolves: string[]; voids: number }

async function setup(page: Page, context: BrowserContext, role: Role, theme: "light" | "dark" = "light"): Promise<Mock> {
  const mock: Mock = { mode: "off", puts: [], histories: [], ingestCalls: 0, resolves: [], voids: 0 };
  await context.addInitScript(([t, u]) => {
    localStorage.setItem("sierlab-theme", JSON.stringify({ state: { theme: t }, version: 0 }));
    localStorage.setItem("sierlab-auth", JSON.stringify({
      state: { user: u, accessToken: "e2e", refreshToken: "e2e", isAuthenticated: true }, version: 0,
    }));
  }, [theme, user(role)] as const);
  const state = () => ({
    enabled: mock.mode === "on", mode: mock.mode, forced_off: false, env_default: "false",
    changed_by: mock.puts.length ? "lab-admin" : null,
    changed_at: mock.puts.length ? new Date().toISOString() : null,
    last_ingest_at: "2026-12-06T11:50:00Z", last_run: report({ dry_run: false, changes: [] }),
    last_dry_run: report(), open_reviews: 1, held_rows: 1, started: mock.puts.includes("on"), history_rows: 4,
  });
  await page.route("**/api/v1/**", async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname.replace(/^\/api\/v1/, "");
    const method = route.request().method();
    const json = (body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (path === "/auth/me") return json(user(role));
    if (path === "/transactions/alerts" || path === "/auth/role-requests") return json([]);
    if (path === "/ledger/cloud/ingest") {
      mock.ingestCalls += 1;
      if (role !== "admin") return json({ detail: "an admin's sign-in is required" }, 403);
      if (method === "PUT") {
        const body = route.request().postDataJSON() as { mode: Mode; include_history?: boolean };
        mock.mode = body.mode;
        mock.puts.push(mock.mode);
        mock.histories.push(Boolean(body.include_history));
      }
      return json(state());
    }
    if (path === "/ledger/activity") return json({ cloud_device_id: "INV-372879", rows: [], next_before: null });
    if (path === "/ledger/cloud/locations") return json({ locations: [], unmapped: 0 });
    if (path === "/ledger/cloud/review") {
      return json({ reviews: [{
        id: 3, kind: "conflict", status: "open", created_at: "2026-12-06T11:58:00Z", resolved_at: null, resolution: null,
        detail: "place LOC-C1 by ali on INV7F00AA11BB against place LOC-B1 on INV0A1B2C3D4E within 10 s",
        item: { id: 12, sku: "PR-ZEBRA170-001", name: "Zebra label printer" },
        events: [
          { event_id: "INV0A1B2C3D4E-000006", device_id: "INV0A1B2C3D4E", user: "maria", datetime_utc: "2026-12-06T11:57:58Z",
            event_type: "gtin", value: "E280111222233344440030", location_context: "LOC-B1", command_context: "place" },
          { event_id: "INV7F00AA11BB-000002", device_id: "INV7F00AA11BB", user: "ali", datetime_utc: "2026-12-06T11:58:01Z",
            event_type: "gtin", value: "E280111222233344440030", location_context: "LOC-C1", command_context: "place" },
        ],
      }] });
    }
    if (path === "/ledger/cloud/review/3/resolve") {
      mock.resolves.push((route.request().postDataJSON() as { keep_event_id: string }).keep_event_id);
      return json({ review_id: 3, voids: ["INV-372879-000099"] });
    }
    if (path === "/ledger/cloud/review/3/dismiss") {
      mock.voids += 1;
      return json({ review_id: 3, voids: ["INV-372879-000099", "INV-372879-000100"] });
    }
    if (path === "/ledger/cloud/resync-check") {
      return json({ cloud_device_id: "INV-372879", checked_at: "2026-12-06T12:00:00Z", real_items: 18, ledger_items: 18,
                    differences_total: 0, differences: [], ledger_only_items: [], outbox_pending: 0, outbox_stuck: 0,
                    in_sync: true });
    }
    if (path.startsWith("/ledger/whereabouts")) return json({ items: {} });
    if (path.startsWith("/items")) return json({ items: [], total: 0, page: 1, page_size: 20, total_pages: 0 });
    return json({});
  });
  return mock;
}

async function axe(page: Page, label: string) {
  const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  expect(r.violations.map((v) => `${label}: ${v.id} ${v.nodes[0]?.target.join(" ")}`)).toEqual([]);
}

async function targets44(page: Page, scope: string) {
  const small = await page.locator(`${scope} [role="radio"]`).evaluateAll((els) => els
    .map((e) => e.getBoundingClientRect()).filter((r) => r.width < 44 || r.height < 44).length);
  expect(small, `${scope}: radios under 44 px`).toBe(0);
}

test.describe("the top-bar switch", () => {
  test.use({ viewport: DESKTOP });

  test("an admin turns two-way sync on after confirming, and the change is saved", async ({ page, context }) => {
    const mock = await setup(page, context, "admin");
    await page.goto("/ledger-activity");
    const control = page.locator("[data-testid='two-way-sync'][data-variant='bar']");
    const group = control.getByRole("radiogroup", { name: "Two-way sync" });
    await expect(group.getByRole("radio", { name: "Off" })).toHaveAttribute("aria-checked", "true");
    await expect(control.getByTestId("two-way-dot")).toHaveAttribute("data-mode", "off");
    await targets44(page, "[data-variant='bar']");

    await group.getByRole("radio", { name: "On" }).click();
    const dialog = page.getByText("Phone and desktop scans will change cloud stock.");
    await expect(dialog).toBeVisible();
    expect(mock.puts).toEqual([]);                         // nothing changes before the answer
    // The first switch-on says how many earlier scans there are, and leaves them out unless asked.
    const history = page.getByRole("checkbox", { name: /Also apply the 4 scan/ });
    await expect(history).not.toBeChecked();
    await history.check();
    await page.screenshot({ path: join(SHOTS, "twoway-confirm-on-light.png") });
    await page.getByRole("button", { name: "Turn on" }).click();
    await expect(group.getByRole("radio", { name: "On" })).toHaveAttribute("aria-checked", "true");
    await expect(page.getByText(/Two-way sync is on/)).toBeVisible();
    expect(mock.puts).toEqual(["on"]);
    expect(mock.histories).toEqual([true]);
    await expect(control.getByTestId("two-way-dot")).toHaveAttribute("data-mode", "on");
  });

  test("cancelling the confirmation changes nothing", async ({ page, context }) => {
    const mock = await setup(page, context, "admin");
    await page.goto("/ledger-activity");
    const group = page.locator("[data-variant='bar']").getByRole("radiogroup");
    await group.getByRole("radio", { name: "On" }).click();
    await page.getByRole("button", { name: "Keep it off" }).click();
    await expect(group.getByRole("radio", { name: "Off" })).toHaveAttribute("aria-checked", "true");
    expect(mock.puts).toEqual([]);
  });

  test("works from the keyboard: arrows move and choose, as in a native radio group", async ({ page, context }) => {
    const mock = await setup(page, context, "admin");
    await page.goto("/ledger-activity");
    const group = page.locator("[data-variant='bar']").getByRole("radiogroup");
    await group.getByRole("radio", { name: "Off" }).focus();
    await page.keyboard.press("ArrowRight");
    await expect(group.getByRole("radio", { name: "Dry run" })).toBeFocused();
    await expect(group.getByRole("radio", { name: "Dry run" })).toHaveAttribute("aria-checked", "true");
    expect(mock.puts).toEqual(["dry_run"]);
    await page.keyboard.press("ArrowRight");               // On asks first, from the keyboard too
    await expect(page.getByText("Phone and desktop scans will change cloud stock.")).toBeVisible();
    await page.keyboard.press("Escape");
    expect(mock.puts).toEqual(["dry_run"]);
  });

  for (const theme of ["light", "dark"] as const) {
    test(`axe finds nothing on the Ledger page with the switch and review list, ${theme}`, async ({ page, context }) => {
      await setup(page, context, "admin", theme);
      await page.goto("/ledger-activity");
      await expect(page.getByTestId("review")).toBeVisible();
      await page.getByRole("button", { name: "Run the re-sync check" }).click();
      await expect(page.getByTestId("resync-result")).toContainText("In step: 18 items");
      await axe(page, `ledger page ${theme}`);
      await page.screenshot({ path: join(SHOTS, `twoway-ledger-page-${theme}.png`), fullPage: true });
      await page.locator("header").screenshot({ path: join(SHOTS, `twoway-topbar-${theme}.png`) });
    });
  }

  for (const role of ["manager", "viewer"] as const) {
    test(`a ${role} sees no switch, asks for nothing, and the bar does not shift`, async ({ page, context }) => {
      const mock = await setup(page, context, role);
      await page.goto("/ledger-activity");
      const theme = page.locator("header").getByRole("button", { name: /theme|light|dark/i }).first();
      await expect(theme).toBeVisible();
      const before = await theme.boundingBox();
      await page.waitForTimeout(500);
      expect(await theme.boundingBox()).toEqual(before);
      await expect(page.getByTestId("two-way-sync")).toHaveCount(0);
      await expect(page.getByRole("radiogroup", { name: "Two-way sync" })).toHaveCount(0);
      expect(mock.ingestCalls).toBe(0);
    });
  }
});

test.describe("the review list", () => {
  test.use({ viewport: DESKTOP });

  test("keeping one side and voiding everywhere each ask first, and cancel sends nothing", async ({ page, context }) => {
    const mock = await setup(page, context, "admin");
    await page.goto("/ledger-activity");
    const review = page.getByTestId("review");
    await review.getByRole("radio", { name: /INV7F00AA11BB/ }).check();
    await review.getByRole("button", { name: "Keep the selected one" }).click();
    await expect(page.getByText("Keep this one and void the others?")).toBeVisible();
    await page.getByRole("button", { name: "Cancel" }).click();
    expect(mock.resolves).toEqual([]);
    await review.getByRole("button", { name: "Keep the selected one" }).click();
    await page.getByRole("button", { name: "Keep it" }).click();
    await expect(page.getByText(/voided 1 on every device/)).toBeVisible();
    expect(mock.resolves).toEqual(["INV7F00AA11BB-000002"]);

    await review.getByRole("button", { name: "Void on every device" }).click();
    await expect(page.getByText("Void on every device?")).toBeVisible();
    await axe(page, "void confirmation");
    await page.getByRole("button", { name: "Void them" }).click();
    await expect.poll(() => mock.voids).toBe(1);
  });
});

test.describe("the phone's More sheet", () => {
  test.use({ viewport: PHONE, hasTouch: true, isMobile: true });

  test("an admin switches it from the More sheet, with the same confirmation", async ({ page, context }) => {
    const mock = await setup(page, context, "admin");
    await page.goto("/ledger-activity");
    await expect(page.locator("[data-variant='bar']")).toBeHidden();
    await page.getByRole("button", { name: "More" }).click();
    const sheet = page.locator("[data-testid='two-way-sync'][data-variant='sheet']");
    await expect(sheet).toBeVisible();
    await expect(sheet).toContainText("Last applied");
    await expect(sheet.getByRole("link", { name: "1 to review" })).toBeVisible();
    await targets44(page, "[data-variant='sheet']");
    await axe(page, "more sheet");
    await page.screenshot({ path: join(SHOTS, "twoway-more-sheet-light.png") });
    await sheet.getByRole("radio", { name: "On" }).click();
    await page.getByRole("button", { name: "Turn on" }).click();
    await expect(sheet.getByRole("radio", { name: "On" })).toHaveAttribute("aria-checked", "true");
    expect(mock.puts).toEqual(["on"]);
  });

  test("a viewer's More sheet has no switch", async ({ page, context }) => {
    const mock = await setup(page, context, "viewer");
    await page.goto("/ledger-activity");
    await page.getByRole("button", { name: "More" }).click();
    await expect(page.getByRole("button", { name: "Close", exact: true })).toBeVisible();
    await expect(page.getByTestId("two-way-sync")).toHaveCount(0);
    expect(mock.ingestCalls).toBe(0);
  });
});
