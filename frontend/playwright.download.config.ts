import { defineConfig, devices } from "@playwright/test";

/**
 * End-to-end tests for the public /download page, against the production
 * build served locally by `vite preview`. latest.json is mocked per test, so
 * nothing here reaches the downloads bucket or the backend.
 *
 *   npm run build && npm run test:e2e:download
 */
const PORT = Number(process.env.DOWNLOAD_E2E_PORT ?? 4180);

export default defineConfig({
  testDir: "./e2e/download",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: [["list"]],
  timeout: 60_000,
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    trace: "retain-on-failure",
    // The app's service worker would answer requests before page.route sees them.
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
