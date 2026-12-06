import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

/** Unit tests (src/**\/__tests__). Kept apart from vite.config.ts so the PWA plugin stays out of them. */
export default defineConfig({
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  test: {
    environment: "node",
    include: ["src/**/__tests__/**/*.test.ts"],
  },
});
