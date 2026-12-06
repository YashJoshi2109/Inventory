# The phone app and the cloud relay (plan Phase 4, and the relay part of Phase 5)

**Status, 2026-12-05:** built and tested in software (vitest, pytest on PostgreSQL, Playwright
on Chromium with phone and tablet viewports). Not yet tried on a physical iPhone or Android
phone, and not yet deployed: it goes live when the pull request is merged and Vercel and Cloud
Run redeploy.

The same ledger app (`ledger/app`) is built a second way, as an installable progressive web
app for iOS and Android. On a phone there is no host and no shared folder: IndexedDB (Dexie)
is the ledger, and the phone meets every other device through a relay in the cloud backend.

## What a person does

1. Open `https://<the cloud app's domain>/ledger/` on the phone, once, online.
2. Install it. Android and desktop Chrome or Edge: tap **Install** in the banner. iPhone and
   iPad: the banner says to tap **Share**, then **Add to Home Screen**.
3. Pick a name, as on a laptop. Open **Sync**, sign in once with a SEAR Lab account, and name
   the phone. The password is used for that one request and is not kept.
4. Scan. In airplane mode it carries on. When the phone is online it syncs by itself every
   30 s, at once when the network comes back, and on **Sync with cloud**.

Camera scanning: **Scan with camera** on the Scan tab, using the cloud app's ZXing path
(rear camera, 250 ms decode, one scan per label per 1.5 s, camera released when the app is
hidden). A decoded code takes the same path as a typed or wedge scan.

## Hosting: `/ledger/` on the existing Vercel project

Chosen over a subdomain because it needs no new DNS, certificate or Vercel project, and
because the phone app and the API then share one origin: `/api/v1/*` is already rewritten to
Cloud Run by `vercel.json`, so the relay needs no CORS and the phone holds no backend URL.
HTTPS (required for a service worker and for the camera) comes with the domain.

- `vercel.json`'s build runs `frontend`'s `build:with-ledger`: the cloud app's build, then
  `npm run build:pwa` in `ledger/` with `LEDGER_PWA_OUT_DIR=../frontend/dist/ledger`.
- `/ledger` redirects to `/ledger/` (the app's assets are relative), `/ledger/<anything
  else>` is the app shell, and `/ledger/sw.js` is served `no-cache`.
- The cloud app's own service worker (Workbox, scope `/`) is told not to answer `/ledger/`
  navigations (`navigateFallbackDenylist`), or a phone that had opened the cloud app would get
  its `index.html` instead of the ledger.
- The host's offline bundle is unchanged: `npm run build` still makes one `app.js`, one CSS
  file and three fonts with no service worker, no camera decoder and no relay code
  (`app/__tests__/bundle.test.ts` checks for all three). Everything phone-only sits behind
  `__LEDGER_PWA__`, which is `false` in that build and tree-shaken out.

The phone build (`npm run build:pwa`, into `dist-pwa/`) adds: the manifest (standalone, any
orientation, `any` and `maskable` icons at 192 and 512, an Apple touch icon, a favicon, all
rendered from `pwa/icon.svg` by `scripts/make-icons.sh`), `viewport-fit=cover`, and `sw.js`.
The service worker precaches every file of the build under a version hashed from their
bytes, serves the shell cache-first, and never touches anything else -- the relay is always
the network, so "last synced" can only mean the relay answered.

### Updates and the first offline launch

The asset names are fixed (`assets/app.js`), so the cache is keyed by that version: any
changed byte in any file is a new cache, and activation deletes every older one.

- **First visit.** `index.html` starts the worker's registration before the bundle has even
  downloaded; the worker precaches, activates at once and claims the page. In the e2e run the
  page is controlled about 60 ms after the first navigation, and the offline launch that
  follows renders in well under 2 s (`install.spec.ts`). A launch the cache cannot answer
  waits at most 4 s on the network before falling back, so a dead or captive network never
  holds it.
- **A new deploy.** The new worker precaches beside the running one and then waits. The app
  checks for one at launch, when it comes back to the foreground and when the network
  returns (at most once a minute), and when one is waiting it shows **New version available**
  with a **Reload** button. Nothing reloads by itself, so a scan in progress is never cut
  off. Reload posts `SKIP_WAITING`; the page reloads once the new worker controls it
  (`update.spec.ts`: build A open, build B deployed over it, banner, Reload, build B, one
  cache left).
- **The first update after this change.** A phone still on a worker from before the banner
  existed is running pages that cannot show it, so the new worker takes over at once, as
  that generation did, rather than waiting behind them. From then on, updates wait for Reload.

## The relay (backend `/api/v1/ledger`)

The relay is a mirror of rows. It computes no status; every device computes status from rows
with `ledger/core`, the same code that runs offline.

### Schema (migration `015_ledger_relay`, additive only)

| Table | Columns | Notes |
|---|---|---|
| `ledger_devices` | `id`, `device_id` (unique), `label`, `token_hash` (unique, SHA-256), `user_id` (FK users, `SET NULL`), `created_at`, `last_seen_at`, `revoked_at` | one row per registered device |
| `ledger_rows` | `id` (bigint, the pull cursor), `event_id` (unique), `device_id` (FK), `kind` (`items` or `log`), `row_json` (the row, canonical JSON), `received_at` | insert-only |

The downgrade drops exactly these two tables. `backend/tests/test_ledger_relay.py` runs the
upgrade and downgrade on PostgreSQL and checks nothing else changed. The migration follows
`013_ledger_envelope` and `014_item_ledger_id`, so alembic has a single head, and CI replays the
whole chain from an empty database, downgrades to `012` and upgrades again on every pull request.

### Endpoints

| Method and path | Who | What |
|---|---|---|
| `POST /ledger/devices` `{device_id, label}` | a signed-in user (JWT) | binds the device id to that user and returns a device token, once. The same user again rotates the token; another user gets 409. `SBX-` ids are refused. |
| `GET /ledger/devices/me` | a device | the device the token belongs to |
| `GET /ledger/devices` | a device or a user | the manifest: every device, with rows held and highest seq per file kind |
| `DELETE /ledger/devices/{id}` | the owner or an admin | revokes the token; the rows stay |
| `POST /ledger/rows` `{items?, events?}` | a device only | appends that device's own rows |
| `GET /ledger/rows?since=&limit=` | a device or a user | rows after a cursor, oldest first, with `next_cursor` and `has_more` |

Push rules: every row must belong to the caller (an event's `device_id` and the device part of
its `event_id`, an item's `<device>-I-` prefix), or the whole push is refused with 403 and the
offending ids. Columns must be contract columns and values strings. An identical resend is
counted as a duplicate; a different payload under a known `event_id` is reported as a
collision and not stored. Nothing is ever updated or deleted (there is no route that could).

Cursor safety: inserts take a transaction-level advisory lock, so cursor ids become visible in
ascending order and a pull cannot step past a row still being committed.

Limits: 1 MiB and 2000 rows per push (413), 60 pushes and 120 reads per device per minute,
10 registrations per user per hour (429), on top of the backend's 300 requests per IP per
minute.

### Auth design

- A cloud user's JWT (the existing login) can register a device, list, pull and revoke. It
  cannot push rows.
- A device token is `ldt_` plus 256 random bits, issued only to a signed-in user for one
  device id, stored on the server as its SHA-256 only, and accepted for that device's rows
  only. Rotating or revoking it stops the old one at once.
- Nothing shared is built into the client bundle. A phone holds its own device token (in
  `localStorage`, keyed by device id) and nothing else.
- Disconnect on a phone revokes its token with the token itself
  (`DELETE /ledger/devices/{id}`), as the desktop does, then forgets it. The token is
  forgotten even when the revoke does not reach the cloud, and the Sync tab says which
  happened; when it did not, an admin can revoke the device id in the cloud.

## The client: `CloudSync`

`service/cloudSync.ts` carries out plans made by `core/cloudSync.ts`, which describes the
relay as a virtual sync folder (`items/items_<device>.csv`, `logs/log_<device>.csv`) and runs
`planSync` from `core/sync.ts` on it. So the relay gets the folder's rules from the same
function: own rows up, never a prefix match, no shrinking (a phone holding fewer of its own
rows than the relay is reported, not pushed), never pull own rows back, no sandbox rows.
Incoming rows go into the store's union by `event_id`; a different payload under a known id is
a collision, surfaced and not written. Conflicts between devices therefore land in the same
conflict queue as on a laptop, computed from the rows.

It never blocks: a scan is in IndexedDB before any sync starts, an offline phone makes no
request at all, and a failed sync is a line on the Sync tab. "Last synced to cloud" moves only
when a sync reached the relay and finished.

The admin PIN never leaves a laptop's `config.ini`, so a phone cannot resolve, void or amend.
It shows the conflict queue read-only; a laptop settles it and the correction rows arrive with
the next sync.

## The desktop program on the same relay

The desktop program also syncs to the cloud whenever it is online and cloud sync is turned
on, in addition to its CSV files and the OneDrive sync folder. Off by default. Built in
`desktop/src/cloud.ts` (details and the network policy: `desktop/README.md`, "Cloud sync"):
`CloudSync` runs in the main process with Node's `fetch` to one configured origin, the token
lives in `config.ini` `[cloud]`, pulled rows are appended to `data/synced/cloud/*.csv` by
`node/folderSync.ts` `importCloudRows`, and the page's `bridge/desktop.ts` `DesktopCloud`
only reads status and takes those rows in through `readShared`. Disconnect revokes the token
with the token itself (`DELETE /ledger/devices/{id}`; a device may revoke only its own).
Nothing in the relay or the client assumed a browser, so this was wiring, not a new protocol:

- **Registration and token.** The same `POST /ledger/devices` (a signed-in user's JWT, once)
  issues the desktop's device token. The main process holds it in its own config, through
  `CloudSync`'s `storage` option (any `getItem`/`setItem`/`removeItem` object), and never
  hands it to the renderer. The relay uses no cookies and does not rely on CORS, so an
  absolute `baseUrl` (`https://<cloud app>/api/v1`) from Node's `fetch` works as is.
- **Planning.** `core/cloudSync.ts` (`planCloudPush`, `selectCloudPull`, `batches`) is pure.
  `service/cloudSync.ts` `CloudSync` imports only `core` and service types, and takes
  `fetchImpl`, `storage`, `now` and `online` as options. In Node it falls back to an
  in-memory token store, never to a global `localStorage`. `service/__tests__/cloudSync.test.ts`
  runs it exactly as a main process would.
- **Merging.** `CloudSync.sync(local, importRows)` hands pulled rows to whatever `importRows`
  the caller passes. On the desktop that can be the CSV-backed store, so cloud rows land in
  the same files, and the same conflict queue, as the folder's.
- **Verbatim rows.** The relay stores each row as sent (canonical JSON, keys sorted, values
  untouched). `core/__tests__/cloudSync.test.ts` passes every golden ledger file through the
  relay's encoding and the pull planner and gets the same CSV bytes back. The backend test
  `test_values_come_back_byte_for_byte` does the same for unicode, newlines, quotes and
  padding.
- **Both channels at once.** `LedgerService` takes `sync` (the folder) and `cloud` (the relay)
  side by side. Both merge by `event_id`, so a row that arrives both ways is a duplicate, not
  a conflict.

## Verifying it

| Command | What it proves |
|---|---|
| `npm test` (in `ledger/`) | includes `core/__tests__/cloudSync.test.ts` (planning) and `service/__tests__/cloudSync.test.ts` (two phones through an in-memory twin of the relay: offline scans converge, the place/take is queued on both, paging, honest "last synced", a revoked token) |
| `python -m pytest tests/test_ledger_relay.py` (in `backend/`, with `LEDGER_TEST_DATABASE_URL`) | the relay on PostgreSQL: append-only, wrong device refused, dedupe and collisions, cursor paging, tokens hashed, rotated and revoked, 413 and 429, migration 015 reversible |
| `npm run build:pwa && npm run test:e2e:pwa` (in `ledger/`) | a real backend and PostgreSQL, the build served as Vercel serves it (`scripts/serve-pwa.mjs`): the manifest and icons, an airplane-mode reload, the install prompt and iOS steps, every screen at 390x844, 844x390, 820x1180 and 1180x820 (no sideways scroll, every control at least 44 px, axe WCAG 2.1 AA clean), and two phones going offline, scanning, reconnecting, converging and queuing the conflict on both |

`playwright.pwa.config.ts` lists the environment it needs (a PostgreSQL whose database name
contains `e2e` or `test`, and a Python with `backend/requirements.txt`).

## Not done yet

- No physical phone has opened it. Install, camera and storage persistence are proven in
  Chromium only; Safari on iOS is exercised by user agent, not by WebKit.
- `host.py` does not talk to the relay; the desktop program does, when cloud sync is on
  (above). In the phone build, `boot.ts` still takes the desktop branch whenever
  `window.ledgerDesktop` exists, and the service worker is never registered on a
  non-http(s) origin or under the desktop program.
- The cloud app publishes its own inventory to the relay, including each item's quantity per
  shelf as stock rows (`core/stock.ts`; Status and Items show "3 × LOC-F1"). With two-way sync
  switched on by a cloud admin it also applies this phone's scans to its stock, holding conflicts
  for review (`docs/LEDGER_CLOUD_BRIDGE.md` in the repository root). The Sync card says when rows
  were last sent to and received from the cloud.
- Restoring a phone's own rows from the relay after its IndexedDB is wiped is not built; the
  shortfall is reported instead (and `navigator.storage.persist()` is requested to make it
  unlikely).
