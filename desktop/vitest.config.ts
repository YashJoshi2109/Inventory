import { defineConfig } from "vitest/config";

/** Unit tests for the main process's wiring (src/__tests__). The Electron e2e suite is Playwright's. */
export default defineConfig({
  test: {
    environment: "node",
    include: ["src/__tests__/**/*.test.ts"],
  },
});
