import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "tailwindcss";
import autoprefixer from "autoprefixer";
import { fileURLToPath } from "node:url";

/**
 * Builds the PWA that the host embeds and serves from localhost.
 *
 * Everything is bundled and emitted relative: the page has to load from a file
 * inside a PyInstaller bundle on a machine that has never had internet. No CDN
 * links, no external fonts, no absolute asset paths.
 *
 * The look comes from the lab's shared design system, packages/ui, which is
 * linked in as @sear/ui and compiled from source here -- including its vendored
 * fonts, which land beside app.js -- so the bundle stays self-contained.
 */
export default defineConfig({
  root: "app",
  base: "./",
  plugins: [react()],
  css: {
    postcss: {
      plugins: [
        tailwindcss({ config: fileURLToPath(new URL("./tailwind.config.js", import.meta.url)) }),
        autoprefixer(),
      ],
    },
  },
  // `npm run dev`-style serving reads the shared package's fonts from outside root.
  server: {
    fs: {
      allow: [
        fileURLToPath(new URL(".", import.meta.url)),
        fileURLToPath(new URL("../packages/ui", import.meta.url)),
      ],
    },
  },
  resolve: {
    // @sear/ui's source lives outside this folder; its bare imports must
    // resolve to this app's single copy of each library.
    dedupe: ["react", "react-dom", "lucide-react"],
  },
  build: {
    outDir: "../dist",
    emptyOutDir: true,
    target: "es2020",
    // One JS file and one CSS file keeps the bundle trivially inspectable and
    // avoids any chance of a lazy chunk failing to resolve offline.
    rollupOptions: {
      output: {
        inlineDynamicImports: true,
        entryFileNames: "assets/app.js",
        assetFileNames: "assets/[name][extname]",
      },
    },
  },
});
