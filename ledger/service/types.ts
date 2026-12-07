/**
 * Application-layer types.
 *
 * React imports from here and from ledgerService.ts. It must not import
 * ledger/core, Dexie, or the bridge client directly -- a test enforces that.
 */
import type { EventRow, ItemRow } from "../core/schema.ts";
import type { CommandVerb, LocationCatalog } from "../core/locations.ts";
import type { Conflict, StatusRow } from "../core/status.ts";
import type { CountSummary } from "../core/cycleCount.ts";
import type { StockBalance } from "../core/stock.ts";
import { COMMAND_IDLE_SECONDS, LAB_LOCATIONS } from "../core/locations.ts";

/**
 * Re-exported so the UI has exactly one import surface. A React component that
 * needs to reach into ledger/core or ledger/store for a type is a component
 * one step away from reaching in for a function.
 */
export type { EventRow, ItemRow } from "../core/schema.ts";
export type { Conflict, ConflictKind, StatusRow, StatusSource, Confidence } from "../core/status.ts";
export type { ShelfQuantity, StockBalance } from "../core/stock.ts";
export type { PinVerdict, PinVerifier } from "./pin.ts";
export type { StoreMeta } from "../store/types.ts";
export type { CommandVerb, LocationCatalog } from "../core/locations.ts";
export type { CountSummary } from "../core/cycleCount.ts";
export type { FieldError, ItemDraft, ItemField, RelabelPlan } from "../core/items.ts";
export type { CorrectionMark, HistoryEntry, ItemHistory, MovementSummary, TagPosition } from "../core/history.ts";
export type { BatchProblem, EventFields, HandheldFields, RawRfidRow } from "../core/rfidImport.ts";
export type { AntennaMap, LiveTag, RfidTuning } from "../core/rfid.ts";
import type { EventFields, HandheldFields, RawRfidRow } from "../core/rfidImport.ts";
import type { LiveTag, RfidTuning } from "../core/rfid.ts";

export interface LedgerConfig {
  /** Location code -> human label. Printed as shelf barcode labels. */
  locations: Record<string, string>;
  /** A location or command scan arms the device for this long. */
  armSeconds: number;
  /** Opposing cross-device events inside this window become a conflict. */
  ambiguitySeconds: number;
  /**
   * Check-out and return end after this much idle time, per the station sheet.
   * Optional so a config written before commands existed still loads.
   */
  commandIdleSeconds?: number;
  /**
   * The admin PIN hash as config.ini's `admin_pin_sha256` holds it: salted
   * PBKDF2 (`pbkdf2_sha256$...`) or a legacy bare sha256. Used only by
   * LocalPinVerifier; the shipped program asks the host instead. Empty or
   * absent means no PIN is configured, which blocks the gated actions.
   */
  adminPinSha256?: string;
  /** RFID observations below this confidence (0..1) make no claim. */
  rfidMinConfidence?: number;
}

export const DEFAULT_CONFIG: LedgerConfig = {
  locations: { ...LAB_LOCATIONS },
  armSeconds: 60,
  ambiguitySeconds: 10,
  commandIdleSeconds: COMMAND_IDLE_SECONDS,
};

export type ScanKind = "location" | "command" | "gtin" | "epc" | "unrecognised";

export interface Classification {
  kind: ScanKind;
  /** Set when the scan was one of the station sheet's CMD- codes. */
  command?: CommandVerb;
  /** Canonical form: GTIN-14, upper-case EPC, upper-case location code, or the raw value. */
  value: string;
  /** Set when the scan was a GS1 element string carrying more than a GTIN. */
  serial?: string;
  batch?: string;
}

export type ScanOutcome =
  | { result: "armed"; location: string; locationLabel: string; expiresAtMs: number }
  /** A CMD- code took effect: the next item scans carry this command. */
  | { result: "mode"; command: CommandVerb; location: string; locationLabel: string; expiresAtMs: number | null }
  /** CMD-CYCLE-COUNT without a place. The sheet says scan the place first. */
  | { result: "needs-location"; command: CommandVerb; message: string }
  /**
   * CMD-DONE during a count. Nothing is written yet: the person sees what will
   * be marked missing and either commits (LedgerService.commitCount) or keeps
   * counting.
   */
  | { result: "count-summary"; summary: CountSummary }
  | {
      result: "logged";
      event: EventRow;
      classification: Classification;
      /** The item it resolved to, or null when nothing in the master matches. */
      item: ItemRow | null;
      /** What was applied: place / checkout / return / seen. */
      applied: string;
      /**
       * True when the algorithm had to assume something. The event is already
       * logged either way -- the user may confirm or ignore.
       */
      needsConfirmation: boolean;
      confirmationPrompt: string | null;
    };

export interface StatusView {
  rows: StatusRow[];
  conflicts: Conflict[];
  unknownScans: EventRow[];
  /** Rows kept out of status because their timestamp is unreadable. */
  malformedRows: EventRow[];
  /** Rows dated after now (a reader or handheld with its clock ahead): set aside, making no claim. */
  futureRows: EventRow[];
  nonContractEventTypes: string[];
  /**
   * The cloud app's quantities per shelf, by item_id (core/stock.ts). An
   * item absent here has no published count: unknown, which is not zero.
   * Never feeds status: an item's place comes from `rows` alone.
   */
  stock: Record<string, StockBalance>;
  /** Stock rows whose notes could not be read. */
  malformedStockRows: EventRow[];
  generatedAtMs: number;
}

/** What the local host reports about itself. Defined here, not in the bridge, so the UI has one import surface and there is no cycle. */
export interface HostMeta {
  deviceId: string;
  port: number;
  programVersion: string;
  schemaVersion: number;
  statusAlgorithmVersion: number;
  locations: Record<string, string>;
  dataDir: string;
  itemsFile: string;
  eventsFile: string;
  /** True when started with --demo: a separate data-demo/ folder. */
  demoMode?: boolean;
  /** Whether config.ini holds an admin PIN. The hash itself never leaves the host. */
  adminPinSet?: boolean;
  /** The shared sync folder from config.ini, or "" when none is chosen. */
  syncFolder?: string;
  /** When this install last synced, or null if never. */
  lastSyncedUtc?: string | null;
}

export interface MirrorResult {
  itemsWritten: number;
  eventsWritten: number;
  duplicatesSkipped: number;
  collisions: string[];
  /** Rows refused because another device wrote them. */
  foreignRefused?: number;
}

/** Where the shared folder stands, for the "last synced" banner. */
export interface SyncStatus {
  syncFolder: string;
  reachable: boolean;
  lastSyncedUtc: string | null;
}

/** What one sync did on the file side (manual section 3). */
export interface FolderSyncResult {
  ok: boolean;
  error?: string;
  at?: string;
  pushed?: string[];
  pulled?: string[];
  pushRefused?: { file: string; reason: string }[];
  rejected?: { file: string; have: number; incoming: number }[];
  skipped?: { file: string; reason: string }[];
  checkpoint?: string[];
  warning?: string;
  lastSyncedUtc?: string | null;
}

/** Rows held from other devices and from reconciled checkpoints. */
export interface SharedRows {
  items: ItemRow[];
  events: EventRow[];
  /** File names they came from, for the health panel. */
  files: string[];
}

export interface CheckpointFiles {
  items: string;
  events: string;
  status: string;
}

export interface PublishResult {
  ok: boolean;
  files?: string[];
  error?: string;
  reason?: string;
  retryAfterS?: number;
}

/**
 * The sync folder, as the service sees it. The browser cannot touch folders,
 * so the host implements this (bridge/client.ts); an Electron main process
 * implements it with node:fs (node/folderSync.ts). Both carry out the plans
 * core/sync.ts makes.
 */
export interface SyncChannel {
  status(): Promise<SyncStatus>;
  setFolder(path: string): Promise<SyncStatus>;
  /**
   * A native folder picker, where the program has one (the desktop program
   * does; a browser talking to host.py does not). Null when cancelled.
   */
  pickFolder?(): Promise<SyncStatus | null>;
  sync(): Promise<FolderSyncResult>;
  readShared(): Promise<SharedRows>;
  publishCheckpoint(pin: string, files: CheckpointFiles): Promise<PublishResult>;
}

/** A sync as the user sees it: the file side plus what entered this instance. */
export interface SyncReport extends FolderSyncResult {
  imported: { items: number; events: number };
  collisions: string[];
}

/**
 * The CSV mirror boundary. Implemented by the bridge client against the local
 * host; a no-op implementation is used when no host is present (for example
 * when the PWA is opened directly from a browser tab).
 */
export interface LedgerMirror {
  available(): boolean;
  readAll(): Promise<{ items: ItemRow[]; events: EventRow[] }>;
  write(rows: { items?: ItemRow[]; events?: EventRow[] }): Promise<MirrorResult>;
}

export interface BootstrapReport {
  mirrorAvailable: boolean;
  importedFromDisk: { items: number; events: number };
  writtenToDisk: { items: number; events: number };
  duplicatesSkipped: number;
  /** event_ids where disk and IndexedDB disagree. Surfaced, never auto-resolved. */
  collisions: string[];
  /** Rows taken in from peers' files and checkpoints already held on disk. */
  importedShared?: { items: number; events: number };
}

// -- the cloud relay (phones; plan Phase 4) -------------------------------------

/** Where this device stands with the cloud relay, for the "last synced to cloud" line. */
export interface CloudSyncStatus {
  /** True once this device holds a device token. */
  connected: boolean;
  deviceId: string;
  /** The name it was registered under, if any. */
  label: string;
  /** The relay's API base, e.g. "/api/v1". */
  endpoint: string;
  /** Whether the browser thinks it is online right now. */
  online: boolean;
  /** When a sync last reached the relay and finished. Never a guess. */
  lastSyncedUtc: string | null;
  lastAttemptUtc: string | null;
  /** Why the last attempt did not finish, or null. */
  lastError: string | null;
  /** Sent to cloud: the last sync that sent this device's rows, and how many the relay took. */
  lastSentUtc?: string | null;
  lastSentRows?: number;
  /** Received from cloud: the last sync that brought rows new to this device, and how many. */
  lastReceivedUtc?: string | null;
  lastReceivedRows?: number;
  /** The relay cursor already taken in. */
  cursor: number;
  /**
   * Requests made to the cloud since this page loaded. The phone build is
   * served by the cloud app's own origin, so netGuard counts these as local;
   * this is the number that says how much left the device, and when.
   */
  requests: number;
  /**
   * Which kind of device this is. "desktop" when the desktop program's main
   * process runs the relay client (it keeps the token; the page sees only this
   * status); absent on a phone.
   */
  host?: "desktop";
  /** Desktop: false when the last attempt could not reach the cloud at all. */
  reachable?: boolean;
  /**
   * Desktop: goes up each time rows pulled from the cloud were written to
   * data/synced/cloud/, so the page knows to take them in without a request.
   */
  generation?: number;
  /** What the last disconnect did (and, on the desktop, the last connect), in a sentence. */
  notice?: string | null;
  /**
   * The cloud app's places as the last sync fetched them (GET
   * /ledger/locations), or null before the first. LedgerService merges them
   * under the configured places so the cloud's shelf labels scan as places.
   */
  catalog?: LocationCatalog | null;
}

/** What one cloud sync did. */
export interface CloudSyncReport {
  ok: boolean;
  /** True when it did not try because the browser is offline. */
  offline?: boolean;
  error?: string;
  at: string;
  pushed: { items: number; events: number };
  /** Rows the relay already held (a resend). */
  duplicates: number;
  /** Own files the folder rules would not push, with the reason. */
  pushRefused: { file: string; reason: string }[];
  /** event_ids the relay holds with a different payload than ours. */
  relayCollisions: string[];
  pulled: number;
  imported: { items: number; events: number };
  /** event_ids that arrived with a payload different from the row held here. */
  collisions: string[];
  skipped: { file: string; reason: string }[];
}

/** The store's union by event_id, as the cloud channel needs it. */
export type ImportRows = (rows: { items: ItemRow[]; events: EventRow[] }) => Promise<{
  itemsAdded: number; eventsAdded: number; collisions: string[];
}>;

/**
 * The cloud relay, as the service sees it (service/cloudSync.ts). It carries
 * out the plans core/cloudSync.ts makes; `importRows` is the store's union by
 * event_id, the same one the sync folder uses.
 */
export interface CloudChannel {
  status(): CloudSyncStatus;
  connect(username: string, password: string, label: string): Promise<CloudSyncStatus>;
  /** Revoke the token at the relay with the token itself, then forget it here, even when the relay cannot be reached. */
  disconnect(): void | Promise<void>;
  sync(local: { items: ItemRow[]; events: EventRow[] }, importRows: ImportRows): Promise<CloudSyncReport>;
  /**
   * True when the channel syncs on its own schedule (the desktop's main
   * process), so the page never starts a background request itself; it only
   * takes in what has already arrived, with `takeIn`.
   */
  readonly selfScheduled?: boolean;
  /** Rows the channel already holds that the store may lack. No network. */
  takeIn?(importRows: ImportRows): Promise<{ itemsAdded: number; eventsAdded: number; collisions: string[] }>;
}

// -- RFID ------------------------------------------------------------------------

/** Where antennas sit and how the pipeline is tuned. Changing either is admin-gated (manual section 4). */
export interface RfidSettings {
  antennaMap: Record<string, string>;
  tuning: RfidTuning;
}

/**
 * Where this device keeps its RFID settings: config.ini on the desktop (the
 * main process re-checks the PIN), the browser's own storage elsewhere.
 */
export interface RfidSettingsStore {
  load(): Promise<RfidSettings>;
  save(settings: RfidSettings, pin: string): Promise<void>;
}

/**
 * The raw RFID tier (manual section 2.4): every read, kept on this device for
 * research and replay, never merged into the event log and never synced.
 * data/raw_rfid/<device>_<YYYYMMDD>.csv on the desktop; IndexedDB in a browser.
 */
export interface RawArchive {
  /** Where the rows go, in words, for the UI. */
  readonly where: string;
  append(rows: readonly RawRfidRow[]): Promise<void>;
  count(): Promise<number>;
}

/** One live input source as the desktop main process sees it. */
export interface ReaderSource {
  kind: "push" | "llrp";
  /** The reader id, or for LLRP the host. */
  id: string;
  /** "off" when not configured; "online" only when input is actually arriving or the reader is connected. */
  state: "off" | "connecting" | "online" | "offline";
  reason: string;
  lastReadUtc: string | null;
  reads: number;
}

/** The live reader picture. In-memory, never written to the ledger. */
export interface ReaderStatus {
  /** True only while some source is delivering input. Drives READER OFFLINE. */
  live: boolean;
  sources: ReaderSource[];
  tags: LiveTag[];
  readsLastMinute: number;
  windowsClosed: number;
  readsSeen: number;
  tagsPresent: number;
  unmappedAntennas: string[];
  /** Rows waiting for this page to write them. */
  pending: number;
  /** Reads refused at the push endpoint (bad key, bad body, over the limit). */
  refused: number;
  rawArchive: { where: string; rows: number };
  push: { enabled: boolean; url: string };
  llrp: { host: string; port: number };
  checkedAtUtc: string;
}

/** A unit of live input the page turns into ledger rows. `id` orders and acknowledges. */
export type ReaderInput =
  | { id: number; kind: "observation"; fields: EventFields }
  | { id: number; kind: "scan"; value: string; handheld: HandheldFields };

/** What may be changed about live input; every change is PIN-checked by the main process. */
export interface ReaderConfigChange {
  pushEnabled?: boolean;
  llrpHost?: string;
  llrpPort?: number;
}

/**
 * Where the PIN is checked by another process (the desktop's main process):
 * a correct PIN opens a session there, and its token is what the service
 * passes for later admin calls made while unlocked.
 */
export interface AdminSessionIssuer {
  open(pin: string): Promise<string>;
  /** Extend the session; false when it has already ended there. */
  refresh(token: string): Promise<boolean>;
  close(): Promise<void>;
}

/** A cycle count still open on a station: "" is the keyboard, anything else a handheld's reader id. */
export interface OpenCount {
  station: string;
  place: string;
  placeLabel: string;
  seen: number;
  startedUtc: string;
}

/** Item photos, kept on the device that took them (store/photos.ts). */
export interface PhotoStore {
  put(itemId: string, blob: Blob, takenUtc: string): Promise<void>;
  get(itemId: string): Promise<Blob | null>;
}

/** The desktop main process's live reader input (desktop/src/reader/hub.ts). Absent elsewhere. */
export interface ReaderChannel {
  status(): Promise<ReaderStatus>;
  /**
   * Input not yet acknowledged, oldest first, with the outbox's identity: a
   * random id minted with the outbox file, so a lost or replaced file starts
   * a new delivery channel instead of colliding with the ids already recorded.
   */
  take(): Promise<{ outbox: string; inputs: ReaderInput[] }>;
  /** Everything up to and including this id has been written to the ledger. */
  ack(throughId: number): Promise<void>;
  configure(change: ReaderConfigChange, pin: string): Promise<ReaderStatus>;
  /** The per-install key a handheld bridge sends; shown only to an admin. */
  pushKey(pin: string): Promise<string>;
}
