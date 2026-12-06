import { defineConfig } from "@playwright/test";

/**
 * Electron end-to-end tests: the real main process, the real bundle, real
 * files on disk. Serial, because several tests run two instances against one
 * shared folder.
 */
export default defineConfig({
  testDir: "./e2e",
  // cloud.spec.ts needs a backend and PostgreSQL: playwright.cloud.config.ts.
  testIgnore: /(screenshots|cloud)\.spec\.ts/,
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  timeout: 120_000,
  use: { trace: "retain-on-failure" },
});
