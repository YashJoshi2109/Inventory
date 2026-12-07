/**
 * Application bootstrap.
 *
 * Wires the layers together once, at startup, and hands React a ready
 * LedgerService. Nothing below this file knows how the service was assembled;
 * nothing above it knows there is a store, a bridge, or a CSV file.
 *
 * Gate 3 changes only this file to offer a cloud store: the service, the UI and
 * the domain layer are untouched.
 */
import { DexieLedgerStore } from "../store/dexie.ts";
import { LedgerService } from "../service/ledgerService.ts";
import { DEFAULT_CONFIG, type LedgerConfig } from "../service/types.ts";
import {
  HostMirror, HostPinVerifier, HostSync, NullMirror, probeHost, type HostMeta,
} from "../bridge/client.ts";
import {
  DesktopAdminSessions, DesktopCloud, DesktopMirror, DesktopPinVerifier, DesktopRawArchive, DesktopReader, DesktopRfidSettings, DesktopSync,
  desktopApi,
} from "../bridge/desktop.ts";
import { DexieRawArchive, LocalRfidSettings } from "../store/rfid.ts";
import { DexiePhotoStore } from "../store/photos.ts";
import { installNetGuard } from "../bridge/netGuard.ts";
import { CloudSync } from "../service/cloudSync.ts";
import { NoAdminOnThisDevice } from "../service/pin.ts";
import type { BootstrapReport } from "../service/types.ts";
import { registerOfflineShell, requestPersistence, type Persistence } from "./pwa.ts";

export interface BootedApp {
  service: LedgerService;
  hostMeta: HostMeta | null;
  report: BootstrapReport;
  /** True when running with no local host: IndexedDB only, no CSV mirror. */
  degraded: boolean;
  /** The installable phone build (`npm run build:pwa`), synced through the cloud. */
  pwa: boolean;
  /** Whether the browser agreed not to evict IndexedDB (phone build only). */
  persistence: Persistence;
}

const FALLBACK_DEVICE_KEY = "raid_ledger_device_id";

/**
 * Device id when there is no host to supply one.
 *
 * 40 bits, matching host.py's DEVICE_ID_HEX_CHARS. Two installs sharing an id
 * would mint duplicate event_ids, so this is not a place to be frugal.
 */
function fallbackDeviceId(): string {
  const existing = globalThis.localStorage?.getItem(FALLBACK_DEVICE_KEY);
  if (existing) return existing;
  const bytes = new Uint8Array(5);
  crypto.getRandomValues(bytes);
  const id = "INV" + Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
  globalThis.localStorage?.setItem(FALLBACK_DEVICE_KEY, id);
  return id;
}

export async function bootApp(): Promise<BootedApp> {
  installNetGuard();

  // Inside the desktop program the main process is the host, reached over
  // the preload bridge rather than HTTP; everything below is the same. The
  // desktop wins even in a phone build: it has a real host and a folder.
  const desktop = desktopApi();
  if (__LEDGER_PWA__ && !desktop) return bootPhone();

  const hostMeta = desktop ? await desktop.meta() : await probeHost();
  const mirror = desktop ? new DesktopMirror(desktop)
    : hostMeta ? new HostMirror(hostMeta) : new NullMirror();

  const config: LedgerConfig = {
    ...DEFAULT_CONFIG,
    locations: hostMeta?.locations && Object.keys(hostMeta.locations).length
      ? hostMeta.locations
      : DEFAULT_CONFIG.locations,
  };

  const deviceId = hostMeta?.deviceId ?? fallbackDeviceId();
  const store = new DexieLedgerStore({ deviceId });
  // With a host, the host checks the admin PIN (the hash never leaves
  // config.ini) and carries out the sync folder's file side. Without one there
  // is no config.ini, so admin actions are refused as "no PIN set".
  // The desktop also syncs through the cloud relay, beside the folder. Its
  // main process makes those requests and keeps the token; this page only
  // sees the status and takes in the rows it wrote to disk.
  const service = new LedgerService({
    store, config, mirror,
    ...(desktop ? {
      pin: new DesktopPinVerifier(desktop),
      sync: new DesktopSync(desktop),
      cloud: new DesktopCloud(desktop, await desktop.cloudStatus()),
      reader: new DesktopReader(desktop),
      adminSessions: new DesktopAdminSessions(desktop),
      rawArchive: new DesktopRawArchive(desktop),
      rfidSettings: new DesktopRfidSettings(desktop),
    } : {
      ...(hostMeta ? { pin: new HostPinVerifier(), sync: new HostSync() } : {}),
      rawArchive: new DexieRawArchive(deviceId),
      rfidSettings: new LocalRfidSettings(),
    }),
  });

  const report = await service.bootstrap();

  return { service, hostMeta, report, degraded: !hostMeta, pwa: false, persistence: "unsupported" };
}

/**
 * The installable phone build. There is no host on a phone, so it does not
 * look for one (on the cloud origin `/api/meta` is not a host, and asking
 * would only be a wasted request). IndexedDB is the ledger; the cloud relay
 * is how its rows meet everyone else's.
 */
async function bootPhone(): Promise<BootedApp> {
  void registerOfflineShell();
  const persistence = await requestPersistence();
  const deviceId = fallbackDeviceId();
  const store = new DexieLedgerStore({ deviceId });
  const cloud = new CloudSync({ baseUrl: __LEDGER_CLOUD_API__, deviceId });
  const service = new LedgerService({
    store, config: DEFAULT_CONFIG, cloud, pin: new NoAdminOnThisDevice(),
    rawArchive: new DexieRawArchive(deviceId), rfidSettings: new LocalRfidSettings(),
    photos: new DexiePhotoStore(deviceId),
  });
  const report = await service.bootstrap();
  return { service, hostMeta: null, report, degraded: true, pwa: true, persistence };
}
