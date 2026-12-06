// Bundles the main process and the two preload scripts with esbuild, and copies
// in the built ledger UI (ledger/dist) and the PIN window's static files.
//
//   build/main.cjs          main process, ledger/core and ledger/node bundled in
//   build/preload.cjs       the ledger window's preload (sandboxed: electron only)
//   build/pinPreload.cjs    the Set Admin PIN window's preload
//   build/renderer/         ledger/dist, unchanged: the same bundle host.py serves
//   build/static/           pin.html, pin.js, pin.css
//
// The UI is not rebuilt here. Run `npm run build` in ledger/ first (CI does);
// a missing bundle is an error, not a silent empty window.
import { build } from "esbuild";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(dirname(fileURLToPath(import.meta.url)));
const out = join(here, "build");
const ledgerDist = join(here, "..", "ledger", "dist");

if (!existsSync(join(ledgerDist, "index.html"))) {
  console.error(`missing ${ledgerDist}/index.html: run "npm ci && npm run build" in ledger/ first`);
  process.exit(1);
}

// A bundle built before the desktop transport existed would boot in its
// browser-only fallback and never touch the CSV files. Refuse it.
if (!readFileSync(join(ledgerDist, "assets", "app.js"), "utf8").includes("ledgerDesktop")) {
  console.error(`${ledgerDist} predates the desktop transport (bridge/desktop.ts): rebuild ledger/`);
  process.exit(1);
}

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const common = {
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  external: ["electron"],
  sourcemap: false,
  legalComments: "none",
  logLevel: "warning",
};

// The update checker's defaults (src/updates.ts), from the build's environment.
// The release workflow sets both; a local build leaves the update address
// empty, and Help > Check for Updates then says none is configured.
const mainDefine = {
  __LEDGER_UPDATES_URL__: JSON.stringify(process.env.LEDGER_UPDATES_URL ?? ""),
  __LEDGER_DOWNLOAD_PAGE_URL__: JSON.stringify(process.env.LEDGER_DOWNLOAD_PAGE_URL ?? ""),
};

await build({ ...common, define: mainDefine, entryPoints: [join(here, "src", "main.ts")], outfile: join(out, "main.cjs") });
await build({ ...common, entryPoints: [join(here, "src", "preload.ts")], outfile: join(out, "preload.cjs") });
await build({ ...common, entryPoints: [join(here, "src", "pinPreload.ts")], outfile: join(out, "pinPreload.cjs") });

cpSync(ledgerDist, join(out, "renderer"), { recursive: true });
cpSync(join(here, "static"), join(out, "static"), { recursive: true });
console.log(`built ${out}`);
