import { defineConfig } from "@playwright/test";
import { E2E_PASSWORD, E2E_USER } from "./e2e-pwa/helpers.ts";

/**
 * The phone build (dist-pwa) end to end: a real FastAPI backend on a real
 * PostgreSQL, the built app served the way Vercel serves it (/ledger/ plus an
 * /api/v1 rewrite, scripts/serve-pwa.mjs), and phone-sized browser contexts.
 *
 * Kept apart from playwright.config.ts on purpose: that suite proves the
 * host's bundle never reaches the network, and this one needs a network.
 *
 * Needs, in the environment: POSTGRES_HOST, POSTGRES_PORT, POSTGRES_DB (its
 * name must contain "e2e" or "test" -- the relay tables are emptied),
 * POSTGRES_USER, POSTGRES_PASSWORD; BACKEND_PYTHON (default python3) with
 * backend/requirements.txt installed; and `npm run build:pwa` done first.
 */
const API_PORT = Number(process.env.E2E_API_PORT ?? 8765);
const WEB_PORT = Number(process.env.E2E_WEB_PORT ?? 4173);
const python = process.env.BACKEND_PYTHON ?? "python3";

export default defineConfig({
  testDir: "./e2e-pwa",
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  timeout: 90_000,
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
      url: `http://127.0.0.1:${WEB_PORT}/ledger/`,
      reuseExistingServer: false,
      timeout: 30_000,
    },
  ],
});
