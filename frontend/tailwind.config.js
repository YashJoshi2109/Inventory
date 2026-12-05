import uiPreset from "../packages/ui/tailwind-preset.js";

/**
 * The tokens live in the shared design system (packages/ui), so the offline
 * ledger renders with exactly the same palette. Only this app's own content
 * globs are set here; the shared components' sources must be scanned too.
 */
/** @type {import('tailwindcss').Config} */
export default {
  presets: [uiPreset],
  content: [
    "./index.html",
    "./src/**/*.{js,ts,jsx,tsx}",
    "../packages/ui/src/**/*.{ts,tsx}",
  ],
  plugins: [],
};
