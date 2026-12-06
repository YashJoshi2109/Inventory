// Writes latest.json and SHA256SUMS.txt for one release, from the packaged files.
//
//   node --experimental-strip-types scripts/release-manifest.ts \
//     --dir <folder holding the four release files> \
//     --version 1.2.0 \
//     --base-url https://storage.googleapis.com/<bucket>/desktop/1.2.0 \
//     --out <folder to write latest.json and SHA256SUMS.txt into>
//
// The release workflow runs it after both platforms are built and tested. It
// refuses a missing or unexpected file (src/releaseManifest.ts RELEASE_FILES),
// so a published manifest always lists exactly what was uploaded.
import { createHash } from "node:crypto";
import { createReadStream, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { buildManifest, RELEASE_FILES } from "../src/releaseManifest.ts";

function sha256(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash("sha256");
    createReadStream(path).on("data", (c) => h.update(c)).on("error", reject).on("end", () => resolve(h.digest("hex")));
  });
}

const { values } = parseArgs({
  options: {
    dir: { type: "string" },
    version: { type: "string" },
    "base-url": { type: "string" },
    out: { type: "string" },
    "released-at": { type: "string" },
  },
});
for (const k of ["dir", "version", "base-url", "out"] as const) {
  if (!values[k]) {
    console.error(`missing --${k}`);
    process.exit(2);
  }
}

const dir = values.dir!;
// Strict: everything in the folder is uploaded, so everything must be a release file.
const names = readdirSync(dir).filter((n) => statSync(join(dir, n)).isFile());
const stray = names.filter((n) => !(n in RELEASE_FILES));
if (stray.length) {
  console.error(`release-manifest: unexpected files in ${dir}: ${stray.join(", ")}`);
  process.exit(1);
}
const files = [];
for (const name of names) {
  const path = join(dir, name);
  files.push({ name, size: statSync(path).size, sha256: await sha256(path) });
}

let manifest;
try {
  manifest = buildManifest({
    version: values.version!,
    releasedAt: values["released-at"] ?? new Date().toISOString(),
    baseUrl: values["base-url"]!,
    files,
  });
} catch (e) {
  console.error(`release-manifest: ${(e as Error).message}`);
  process.exit(1);
}

mkdirSync(values.out!, { recursive: true });
writeFileSync(join(values.out!, "latest.json"), JSON.stringify(manifest, null, 2) + "\n");
// The format sha256sum -c reads: "<hash>  <name>".
writeFileSync(
  join(values.out!, "SHA256SUMS.txt"),
  manifest.files.map((f) => `${f.sha256}  ${f.name}`).join("\n") + "\n",
);
for (const f of manifest.files) console.log(`${f.sha256}  ${String(f.size).padStart(11)}  ${f.name}`);
console.log(`wrote ${join(values.out!, "latest.json")} for ${manifest.version}`);
