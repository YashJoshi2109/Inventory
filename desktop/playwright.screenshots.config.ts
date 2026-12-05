import { defineConfig } from "@playwright/test";

/** `npm run screenshots`: the light and dark evidence shots only. */
export default defineConfig({
  testDir: "./e2e",
  testMatch: /screenshots\.spec\.ts/,
  workers: 1,
  reporter: [["list"]],
  timeout: 120_000,
});
