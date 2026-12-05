import { fileURLToPath } from "node:url";
import uiPreset from "../packages/ui/tailwind-preset.js";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));

/**
 * The lab's tokens come from the shared preset, so this program and the cloud
 * app draw with one palette. Paths are absolute because Vite runs with
 * `root: "app"` while npm scripts run from this folder.
 */
/** @type {import('tailwindcss').Config} */
export default {
  presets: [uiPreset],
  content: [
    here("./app/index.html"),
    here("./app/**/*.{ts,tsx}"),
    here("../packages/ui/src/**/*.{ts,tsx}"),
  ],
  plugins: [],
};
