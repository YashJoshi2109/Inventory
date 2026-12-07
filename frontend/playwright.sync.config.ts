import { defineConfig, devices } from "@playwright/test";

/**
 * The two-way sync switch and the Ledger page's review tools, against the
 * production build served by `vite preview`. The API is mocked per test (a
 * signed-in admin, manager or viewer, and the /ledger endpoints), so nothing
 * here reaches a backend; the backend half is covered by the backend tests
 * and ledger/e2e-pwa/twoway.spec.ts.
 *
 *   npm run build && npm run test:e2e:sync
 */
const PORT = Number(process.env.SYNC_E2E_PORT ?? 4181);

export default defineConfig({
  testDir: "./e2e/sync",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: [["list"]],
  timeout: 60_000,
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    trace: "retain-on-failure",
    serviceWorkers: "block",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: `npx vite preview --host 127.0.0.1 --port ${PORT} --strictPort`,
    url: `http://127.0.0.1:${PORT}/download`,
    reuseExistingServer: !process.env.CI,
    timeout: 60_000,
  },
});
