// Assembles the Windows deliverable (manual section 6): one folder holding the
// portable exe, an empty data/ for the ledgers, and README.txt, zipped.
//
//   release/InventoryLedger/
//     InventoryLedger.exe    portable: no installer, no admin rights
//     README.txt
//     data/                  the ledgers land here, beside the exe
//   release/InventoryLedger-win-x64.zip
//
// config.ini is not shipped: the program writes it on first run with a fresh
// device id, so two copies of one zip never share an id.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(dirname(fileURLToPath(import.meta.url)));
const release = join(here, "release");
const exe = join(release, "InventoryLedger.exe");
if (!existsSync(exe)) {
  console.error(`missing ${exe}: run "npm run dist:win" first`);
  process.exit(1);
}

const stage = join(release, "InventoryLedger");
rmSync(stage, { recursive: true, force: true });
mkdirSync(join(stage, "data"), { recursive: true });
copyFileSync(exe, join(stage, "InventoryLedger.exe"));
copyFileSync(join(here, "dist-assets", "README.txt"), join(stage, "README.txt"));
// A zip drops an empty folder on some unzip tools; one line keeps data/ in it.
writeFileSync(join(stage, "data", "WHAT_IS_THIS.txt"),
  "Your ledgers are written here: items_<device>.csv and log_<device>.csv.\r\n"
  + "Copy this folder to back them up. Never edit a ledger by hand.\r\n");

const zip = join(release, "InventoryLedger-win-x64.zip");
rmSync(zip, { force: true });
const r = process.platform === "win32"
  ? spawnSync("powershell", ["-NoProfile", "-Command",
    `Compress-Archive -Path '${stage}' -DestinationPath '${zip}' -CompressionLevel Optimal`], { stdio: "inherit" })
  : spawnSync("zip", ["-qr", zip, "InventoryLedger"], { cwd: release, stdio: "inherit" });
if (r.status !== 0) process.exit(r.status ?? 1);
console.log(`${zip} (${(statSync(zip).size / 1e6).toFixed(1)} MB)`);
