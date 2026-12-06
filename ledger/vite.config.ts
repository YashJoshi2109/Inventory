import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "tailwindcss";
import autoprefixer from "autoprefixer";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

/**
 * Two builds from one app.
 *
 * `npm run build` -- the offline bundle the host embeds and serves from
 * localhost. Everything is bundled and emitted relative: the page has to load
 * from a file inside a PyInstaller bundle on a machine that has never had
 * internet. No CDN links, no external fonts, no absolute asset paths, no
 * service worker. app/__tests__/bundle.test.ts audits it.
 *
 * `npm run build:pwa` -- the same app as an installable phone app, in
 * dist-pwa/ (or LEDGER_PWA_OUT_DIR): a web manifest and icons, a service
 * worker that precaches the shell, the install prompt, camera scanning, and
 * the cloud relay at __LEDGER_CLOUD_API__ (default "/api/v1", same origin).
 * It is hosted at /ledger/ on the cloud app's Vercel project; see
 * docs/MOBILE_PWA.md.
 *
 * The look comes from the lab's shared design system, packages/ui, which is
 * linked in as @sear/ui and compiled from source here -- including its vendored
 * fonts, which land beside app.js -- so the bundle stays self-contained.
 */
const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig(({ mode }) => {
  const pwa = mode === "pwa";
  const outDir = pwa
    ? resolve(here("."), process.env.LEDGER_PWA_OUT_DIR || "dist-pwa")
    : "../dist";
  return {
    root: "app",
    base: "./",
    publicDir: pwa ? here("./pwa/public") : false,
    define: {
      __LEDGER_PWA__: JSON.stringify(pwa),
      __LEDGER_CLOUD_API__: JSON.stringify(process.env.LEDGER_CLOUD_API || "/api/v1"),
    },
    plugins: [react(), ...(pwa ? [phoneApp()] : [])],
    css: {
      postcss: {
        plugins: [
          tailwindcss({ config: here("./tailwind.config.js") }),
          autoprefixer(),
        ],
      },
    },
    // `npm run dev`-style serving reads the shared package's fonts from outside root.
    server: {
      fs: {
        allow: [here("."), here("../packages/ui")],
      },
    },
    resolve: {
      // @sear/ui's source lives outside this folder; its bare imports must
      // resolve to this app's single copy of each library.
      dedupe: ["react", "react-dom", "lucide-react"],
    },
    build: {
      outDir,
      emptyOutDir: true,
      target: "es2020",
      rollupOptions: {
        output: pwa
          ? {
              // The camera decoder (ZXing) is a separate chunk, loaded on first
              // use; the service worker precaches it with everything else.
              entryFileNames: "assets/app.js",
              chunkFileNames: "assets/[name]-[hash].js",
              assetFileNames: "assets/[name][extname]",
            }
          : {
              // One JS file and one CSS file keeps the bundle trivially
              // inspectable and avoids any chance of a lazy chunk failing to
              // resolve offline.
              inlineDynamicImports: true,
              entryFileNames: "assets/app.js",
              assetFileNames: "assets/[name][extname]",
            },
      },
    },
  };
});

/**
 * The phone build's extras: install metadata in index.html, and sw.js written
 * after the bundle with the exact file list and a hash of their bytes, so a
 * new build is a new service worker and an unchanged one is not.
 */
/**
 * Start the service worker's registration while index.html is still being
 * parsed, before the 400 KB app bundle has downloaded and run. The sooner the
 * worker installs and claims the page, the shorter the window after a first
 * visit in which the phone cannot yet open the app offline. app/pwa.ts
 * registers again (the same registration comes back) and watches for updates.
 * The same guards as there: web origins only, never inside the desktop program.
 */
const EARLY_SW_REGISTER = [
  "if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol) && !window.ledgerDesktop)",
  " navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(function () {});",
].join("");

function phoneApp(): Plugin {
  let outDir = "";
  return {
    name: "ledger-phone-app",
    apply: "build",
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    transformIndexHtml(html) {
      return html
        .replace(
          '<meta name="viewport" content="width=device-width, initial-scale=1" />',
          '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />',
        )
        .replace(
          "</title>",
          `</title>
    <meta name="description" content="SEAR Lab inventory ledger: records scans offline, syncs through the cloud when online." />
    <meta name="theme-color" content="#0b1530" />
    <meta name="mobile-web-app-capable" content="yes" />
    <meta name="apple-mobile-web-app-capable" content="yes" />
    <meta name="apple-mobile-web-app-title" content="Ledger" />
    <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
    <link rel="manifest" href="./manifest.webmanifest" />
    <link rel="icon" type="image/png" sizes="32x32" href="./icons/favicon-32.png" />
    <link rel="apple-touch-icon" href="./icons/apple-touch-icon.png" />
    <script>${EARLY_SW_REGISTER}</script>`,
        );
    },
    closeBundle() {
      const files: string[] = [];
      const walk = (dir: string) => {
        for (const name of readdirSync(dir)) {
          const full = join(dir, name);
          if (statSync(full).isDirectory()) walk(full);
          else files.push(relative(outDir, full).split(sep).join("/"));
        }
      };
      walk(outDir);
      const shell = files.filter((f) => f !== "sw.js").sort();
      const hash = createHash("sha256");
      for (const f of shell) hash.update(f).update(readFileSync(join(outDir, f)));
      const version = hash.digest("hex").slice(0, 16);
      const precache = ["./", ...shell.map((f) => `./${f}`)];
      const sw = readFileSync(here("./pwa/sw.js"), "utf8")
        .replace('"__VERSION__"', JSON.stringify(version))
        .replace("= __PRECACHE__;", `= ${JSON.stringify(precache, null, 2)};`);
      if (sw.includes("__VERSION__") || sw.includes("__PRECACHE__")) {
        throw new Error("pwa/sw.js: a placeholder was not filled in");
      }
      writeFileSync(join(outDir, "sw.js"), sw);
    },
  };
}
