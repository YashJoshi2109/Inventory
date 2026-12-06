import { defineConfig } from "@playwright/test";

/** `npm run screenshots`: the light and dark evidence shots only. */
export default defineConfig({
  testDir: "./e2e",
  testMatch: /screenshots\.spec\.ts/,
  workers: 1,
  reporter: [["list"]],
  timeout: 120_000,
  // CI runs this right after the e2e suite, even when it failed. Playwright
  // empties its output folder at the start of a run, so sharing the default
  // test-results/ deleted the failed run's traces before they were uploaded.
  outputDir: "test-results-screenshots",
});
