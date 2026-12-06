import { defineConfig } from "@playwright/test";
import { BUDGETS } from "./e2e/budgets.ts";

/**
 * End-to-end tests run against the real host serving the real built bundle.
 *
 * No dev server, no mocks: the point of these tests is to prove the thing we
 * actually ship works with no network, so anything stubbed here would be a
 * hole in exactly the guarantee being tested.
 */
export default defineConfig({
  testDir: "./e2e",
  fullyParallel: false,          // each spec owns a host process and a data dir
  workers: 1,
  reporter: [["list"]],
  timeout: BUDGETS.testMs,
  use: {
    trace: "retain-on-failure",
    // Bounded steps: a click, navigation or wait that stalls fails in seconds
    // with the step's name, instead of running into the test timeout. The
    // numbers, and how they scale on a slow runner, are in e2e/budgets.ts.
    actionTimeout: BUDGETS.actionMs,
    navigationTimeout: BUDGETS.navigationMs,
  },
});
