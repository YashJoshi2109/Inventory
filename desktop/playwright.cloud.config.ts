import { defineConfig } from "@playwright/test";

/**
 * The desktop program's cloud sync, end to end: the desktop program under
 * Playwright's Electron driver, a real FastAPI backend on a real PostgreSQL,
 * and the phone build (ledger/dist-pwa) in a phone-sized Chromium context,
 * served the way Vercel serves it. Nothing here touches the production cloud:
 * the desktop's config.ini points [cloud] base_url at the local backend.
 *
 * Kept apart from playwright.config.ts on purpose: that suite proves the
 * program makes no request at all, and this one needs a network.
 *
 * Needs, in the environment (the same as ledger/playwright.pwa.config.ts):
 * POSTGRES_HOST, POSTGRES_PORT, POSTGRES_DB (its name must contain "e2e" or
 * "test" -- the relay tables are emptied), POSTGRES_USER, POSTGRES_PASSWORD;
 * BACKEND_PYTHON (default python3) with backend/requirements.txt installed;
 * `npm run build` and `npm run build:pwa` done in ledger/ first.
 */
export const API_PORT = Number(process.env.E2E_API_PORT ?? 8766);
export const WEB_PORT = Number(process.env.E2E_WEB_PORT ?? 4174);
export const E2E_USER = "e2e-desktop";
export const E2E_PASSWORD = "e2e-password-1";
const python = process.env.BACKEND_PYTHON ?? "python3";

export default defineConfig({
  testDir: "./e2e",
  testMatch: /cloud\.spec\.ts/,
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  timeout: 180_000,
  use: {
    baseURL: `http://127.0.0.1:${WEB_PORT}`,
    trace: "retain-on-failure",
  },
  webServer: [
    {
      command: `${python} scripts/e2e_relay_db.py ${E2E_USER} ${E2E_PASSWORD} && `
        + `${python} -m uvicorn app.main:app --host 127.0.0.1 --port ${API_PORT}`,
      cwd: "../backend",
      url: `http://127.0.0.1:${API_PORT}/ping`,
      reuseExistingServer: false,
      timeout: 120_000,
      env: {
        PYTHONPATH: ".",
        ENVIRONMENT: "development",
        DATABASE_SSL: "false",
        SECRET_KEY: process.env.SECRET_KEY ?? "e2e-only-secret-key-not-for-production-use",
        MQTT_ENABLED: "false",
      },
      stdout: "ignore",
      stderr: "pipe",
    },
    {
      command: `node scripts/serve-pwa.mjs --port ${WEB_PORT} --backend http://127.0.0.1:${API_PORT}`,
      cwd: "../ledger",
      url: `http://127.0.0.1:${WEB_PORT}/ledger/`,
      reuseExistingServer: false,
      timeout: 30_000,
    },
  ],
});
