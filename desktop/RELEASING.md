# Releasing the desktop program

A release is one tag. `.github/workflows/release.yml` does the rest: it builds and tests
Windows and macOS with the same workflow CI uses (`desktop-build.yml`), writes
`latest.json`, uploads the files to Google Cloud Storage for the public download page
(`/download` in the cloud app), and creates a GitHub Release for the team.

## Cut a release

1. Make sure `main` is green, including the `desktop` workflow.
2. Pick the version. Semver, no leading zeros: `1.2.0`, or `1.3.0-rc.1` for a
   pre-release. A version is published once; it cannot be replaced.
3. Tag the commit on `main` and push the tag:

   ```bash
   git switch main && git pull
   git tag -a v1.2.0 -m "Inventory Ledger 1.2.0"
   git push origin v1.2.0
   ```

4. Watch **Actions > release**. About 25 minutes: two builds with the e2e suite, then the
   publish job.
5. Check the result:
   - `https://storage.googleapis.com/sierlab-inv-downloads/desktop/latest.json` names the
     new version (stable releases only; see below);
   - `/download` in the cloud app shows it, with size, date and SHA-256 for each file;
   - **Releases** on GitHub has `v1.2.0` with the same files and generated notes.

The version comes from the tag. The workflow stamps it into `desktop/package.json` for
the build only (`npm version --no-git-tag-version`); the file in git is not changed and
needs no commit. Help > About shows it, and the update check compares against it.

## What gets published

| Object (in `gs://$DOWNLOADS_BUCKET`) | Cache-Control |
|---|---|
| `desktop/<version>/InventoryLedger-win-x64.zip` (exe + `data/` + README.txt) | `public, max-age=31536000, immutable` |
| `desktop/<version>/InventoryLedger.exe` (the bare portable exe) | same |
| `desktop/<version>/InventoryLedger-mac-arm64.dmg` | same |
| `desktop/<version>/InventoryLedger-mac-arm64.zip` | same |
| `desktop/<version>/SHA256SUMS.txt`, `desktop/<version>/latest.json` | same |
| `desktop/latest.json`, written last, stable versions only | `no-cache, max-age=0` |

`latest.json`:

```json
{
  "version": "1.2.0",
  "released_at": "2026-12-05T18:00:00.000Z",
  "files": [
    { "platform": "windows", "arch": "x64", "kind": "zip",
      "name": "InventoryLedger-win-x64.zip", "size": 98765432,
      "sha256": "<64 hex>", "url": "https://storage.googleapis.com/<bucket>/desktop/1.2.0/InventoryLedger-win-x64.zip" }
  ]
}
```

`files` always lists the four files above, Windows first. The shape and its checks live in
`src/releaseManifest.ts`; `scripts/release-manifest.ts` writes it and refuses a missing or
unexpected file. The download page (`frontend/src/lib/downloads/`) and the program's
update check (`src/updates.ts`) both reject a manifest that is not exactly this shape, and
then say downloads or the check are unavailable rather than show a version.

## Pre-releases

A tag like `v1.3.0-rc.1` is published to `desktop/1.3.0-rc.1/` and as a GitHub
pre-release, but `desktop/latest.json` is left alone: the download page and stable builds
never see it. Share the folder's URLs directly with testers. A pre-release build is told
about newer versions, including later pre-releases.

## Dry run

**Actions > release > Run workflow**, with a version and **dry_run** on (the default):
both platforms are built and tested, `latest.json` and `SHA256SUMS.txt` are written and
kept as the `release-manifest` artifact, and nothing is uploaded and no GitHub Release
is created. The run summary says so. A pull request that changes the release path runs
the same dry run with version `0.0.0-dryrun.<run number>`.

If `DOWNLOADS_BUCKET` is unset, a tag push fails at the first step with
"DOWNLOADS_BUCKET is not set", before anything is built. A dry run works without it; the
URLs in its `latest.json` then point at `DOWNLOADS_BUCKET-not-set`.

## Configuration

| Where | Name | Value |
|---|---|---|
| Repository variable | `DOWNLOADS_BUCKET` | `sierlab-inv-downloads` |
| Repository secret | `GCP_SA_KEY` | the service account key the deploy workflow already uses; the account needs `roles/storage.objectAdmin` on the bucket |
| Vercel env (cloud app) | `VITE_DOWNLOADS_BASE_URL` | `https://storage.googleapis.com/sierlab-inv-downloads` (also the built-in default) |

The bucket needs public read on `desktop/` only, and a CORS rule so the download page
(another origin) can read `latest.json`:

```json
[{ "origin": ["https://inventory-brown-beta.vercel.app"], "method": ["GET", "HEAD"],
   "responseHeader": ["Content-Type"], "maxAgeSeconds": 3600 }]
```

```bash
gcloud storage buckets update gs://sierlab-inv-downloads --cors-file=cors.json
```

## Undoing a release

A published version is never overwritten (the workflow refuses, because its files are
cached for a year). To withdraw a bad stable release, publish a fixed version. If that
cannot wait, point `desktop/latest.json` back at the previous version's manifest:

```bash
gcloud storage cp gs://sierlab-inv-downloads/desktop/1.1.0/latest.json \
  gs://sierlab-inv-downloads/desktop/latest.json --cache-control="no-cache, max-age=0"
```

and mark the GitHub Release as a pre-release or delete it.

## Known limits

- Unsigned. Windows SmartScreen and macOS Gatekeeper ask once; the download page gives
  the exact steps. Signing needs a code-signing certificate and an Apple Developer ID.
- macOS builds are Apple Silicon only (the `macos-latest` runner is arm64). Intel Macs
  are not supported yet, and the download page says so.
- Updates are a notice, not an installer: the person downloads the new version and
  replaces the old program. The data folder (beside the exe, or
  `~/Library/Application Support/Inventory Ledger/`) is kept.
