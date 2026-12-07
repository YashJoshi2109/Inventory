/**
 * LedgerService -- the application/orchestration layer.
 *
 * This is the ONLY thing React talks to. It owns ephemeral session state (who
 * is logged in, which shelf is armed) and orchestrates: classify a scan, append
 * a row through the storage boundary, mirror it to CSV, recompute status.
 *
 * It owns no domain rules. Classification, resolution, merging, ordering and
 * status all come from ledger/core, so offline mode and cloud mode cannot
 * disagree about what a ledger means.
 */
import { computeStatus, statusSnapshotRows, STATUS_SNAPSHOT_COLUMNS } from "../core/status.ts";
import { computeStock } from "../core/stock.ts";
import { buildCheckpoint } from "../core/sync.ts";
import { toCsv } from "../core/csv.ts";
import { EVENT_COLUMNS, ITEM_COLUMNS } from "../core/schema.ts";
import { mergeEventRows } from "../core/merge.ts";
import { buildRegistry } from "../core/registry.ts";
import { normalizeGtin, parseGs1 } from "../core/gs1.ts";
import { decodeSgtin96, looksLikeEpc } from "../core/epc.ts";
import type { EventRow, ItemRow } from "../core/schema.ts";
import {
  checkItemDraft, describeEpc, draftOf, itemCommandFields, itemFields, knownCategories, liveHoldersOf, nextItemId, planRelabel,
  type FieldError, type ItemDraft, type ItemFields, type RelabelPlan,
} from "../core/items.ts";
import { correctionMarks, itemHistory, type CorrectionMark, type ItemHistory } from "../core/history.ts";
import { handheldColumns, type EventFields, type HandheldFields } from "../core/rfidImport.ts";
import { missingFields, summarizeCount, type CountSummary } from "../core/cycleCount.ts";
import type { Delivery, LedgerStore, NewEvent, StoreMeta } from "../store/types.ts";
import {
  DEFAULT_CONFIG, type BootstrapReport, type Classification, type LedgerConfig,
  type LedgerMirror, type PublishResult, type ScanOutcome, type StatusView,
  type SyncChannel, type SyncReport, type SyncStatus,
  type CloudChannel, type CloudSyncReport, type CloudSyncStatus,
  type MovementSummary, type RawArchive, type ReaderChannel, type ReaderConfigChange, type ReaderStatus,
  type RfidSettings, type RfidSettingsStore, type PhotoStore, type AdminSessionIssuer, type OpenCount,
} from "./types.ts";
import { DEFAULT_RFID_TUNING, validateAntennaMap, validateTuning } from "../core/rfid.ts";
import { BatchRefusedError, parseBatch, planBatch, type BatchPlan, type BatchProblem } from "../core/rfidImport.ts";
import { movementSummary } from "../core/history.ts";
import { MemoryRawArchive, MemoryRfidSettings } from "../store/rfid.ts";
import { ADMIN_SESSION_MS, LocalPinVerifier, NoAdminOnThisDevice, type PinVerifier } from "./pin.ts";

export { ADMIN_SESSION_MS } from "./pin.ts";
import {
  COMMAND_IDLE_SECONDS, COUNT_IDLE_SECONDS, canonicalLocationCode, commandFor, mergeLocationCatalog,
  type CommandVerb, type LocationCatalog,
} from "../core/locations.ts";
import { parseCatalog } from "../core/catalog.ts";

/**
 * Marker written into `notes` when a scanned code matches no known identifier
 * format. See docs/QUESTIONS_FOR_DR_JONES_2026-08.md question 4: the contract
 * has no event type for this, so the row is logged on the `gtin` channel (the
 * barcode channel it arrived on) and marked. Changing that ruling means
 * changing this constant and `eventTypeForScan` below, and nothing else.
 */
export const UNRECOGNISED_MARKER = "unrecognised-identifier";

/**
 * Written into `notes` on every row the catalog import appends, so a reader can
 * tell a scan that happened at the bench from a row that arrived from the
 * sheet. The timestamp is the import's own: no past event is invented.
 */
export const CATALOG_IMPORT_MARKER = "catalog-import";

/** What an import did, or would do when `dryRun` is set. */
export interface CatalogImportReport {
  newItems: number;
  alreadyPresent: number;
  /** Imported rows whose location the sheet did not give, or we could not map. */
  withoutLocation: number;
  unmappedLocations: string[];
  skippedEmpty: number;
  skippedExample: number;
  dryRun: boolean;
}

function eventTypeForScan(kind: Classification["kind"]): string {
  if (kind === "epc") return "epc";
  return "gtin";
}

export interface LedgerServiceOptions {
  store: LedgerStore;
  config?: LedgerConfig;
  mirror?: LedgerMirror;
  /** Injected so tests are deterministic. */
  now?: () => number;
  /**
   * Who checks the admin PIN. The shipped program passes HostPinVerifier, so
   * the host's hashlib and attempt count decide; the default checks the hash in
   * `config.adminPinSha256` with WebCrypto.
   */
  pin?: PinVerifier;
  /** The shared sync folder, when there is a file side to carry it out. */
  sync?: SyncChannel;
  /** The cloud relay, on a device that syncs through it (the phone PWA). */
  cloud?: CloudChannel;
  /** Live reader input: the desktop main process. Absent on a phone or in a browser. */
  reader?: ReaderChannel;
  /** Where raw RFID reads are archived. Defaults to memory, which only tests should rely on. */
  rawArchive?: RawArchive;
  /** Antenna map and tuning. Defaults to memory holding the reference defaults. */
  rfidSettings?: RfidSettingsStore;
  /** Item photos, where the build keeps them (the phone). */
  photos?: PhotoStore;
  /** Admin sessions in the process that holds the PIN (the desktop), for calls it re-checks. */
  adminSessions?: AdminSessionIssuer;
}

/** The delivery channel the desktop reader's outbox ids are recorded under. */
export const READER_OUTBOX_CHANNEL = "reader-outbox";
/** The station a handheld scan uses when its bridge sends no reader id. */
const HANDHELD_DEFAULT_SOURCE = "handheld";

/** How many recent moves the Movement view lists. */
export const MOVEMENT_RECENT_LIMIT = 50;

export interface RfidImportOptions {
  /** Where the operator stood; required for a Zebra summary. */
  zone?: string;
  /** The handheld's id; defaults to the format's. */
  readerId?: string;
}

export interface RfidImportPreview {
  format: BatchPlan["format"] | "unknown";
  problems: BatchProblem[];
  plan: BatchPlan | null;
  /** Why nothing would be imported, or null. */
  error: string | null;
}

export interface RfidImportResult extends RfidImportPreview {
  written: number;
}


/** Thrown when an admin-gated action is refused; `reason` says why. */
export class AdminRefusedError extends Error {
  constructor(message: string, readonly reason: string, readonly retryAfterS?: number) {
    super(message);
    this.name = "AdminRefusedError";
  }
}

/**
 * A scan refused for what it is (an empty code, a handheld field that is not
 * a measurement), never for the state of the store. Only these are dropped
 * from the reader outbox; any other failure leaves the input to be offered
 * again.
 */
export class ScanRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScanRefusedError";
  }
}

/** An item draft the master will not take; one message per field, for the form. */
export class ItemDraftError extends Error {
  constructor(readonly errors: FieldError[]) {
    super(errors.map((e) => `${e.field.replace("_", " ")}: ${e.message}`).join("; "));
    this.name = "ItemDraftError";
  }
}

interface Armed {
  kind: "location";
  value: string;
  expiresAtMs: number;
}

/**
 * A station command in force. `location` is set only for a count, which the
 * sheet requires to start from a place. `expiresAtMs` is null for a count:
 * only check-out and return time out, and a half-counted shelf must not
 * silently stop counting.
 */
interface Mode {
  command: CommandVerb;
  location: string;
  expiresAtMs: number | null;
  /** Set while a cycle count is open. */
  count?: CountSession;
}

/** What a scanning station has armed and which command stands there. */
interface Station {
  armed: Armed | null;
  mode: Mode | null;
}

/** What an open cycle count has seen. Session state: a reload ends the count unwritten. */
interface CountSession {
  startedUtc: string;
  /** Items status put at the place when the count began. */
  placedBefore: Set<string>;
  seen: Set<string>;
  unknown: string[];
}

export class LedgerService {
  readonly config: LedgerConfig;
  private readonly store: LedgerStore;
  private readonly mirror: LedgerMirror | null;
  private readonly nowMs: () => number;
  private readonly pinVerifier: PinVerifier;
  private readonly syncChannel: SyncChannel | null;
  private readonly cloudChannel: CloudChannel | null;
  private readonly reader: ReaderChannel | null;
  private readonly rawArchive: RawArchive;
  private readonly rfidSettingsStore: RfidSettingsStore;
  private readonly photos: PhotoStore | null;
  private readonly adminSessions: AdminSessionIssuer | null;
  /** The main process's token for the unlocked session, or "". */
  private adminToken = "";

  /** Ephemeral session state. Deliberately not persisted. */
  private user = "";
  /** The keyboard (wedge, camera, typed) station: what is armed and which command stands. */
  private readonly keyboard: Station = { armed: null, mode: null };
  /** One station per handheld reader id (see stationFor). */
  private readonly handhelds = new Map<string, Station>();
  /** The admin session ends at this time; 0 when locked. */
  private adminUntilMs = 0;
  /**
   * Upper-cased location code -> the key as config.ini spelled it. Python's
   * configparser lowercases option keys unless told otherwise, so a config
   * rewritten by any ordinary script arrives as `loc-hvac-bench` and a
   * case-sensitive lookup would silently stop recognising every place label.
   */
  private readonly locationIndex: Map<string, string>;
  /**
   * Printed values that mean a configured place: the cloud app's QR labels
   * (`LOC:A1`, `LOC:A1` -> `LOC-A1`) and any other value its catalog lists.
   * Upper-cased value -> upper-cased code.
   */
  private readonly locationAliases = new Map<string, string>();
  /**
   * The registry of the last item master seen, rebuilt only when the master
   * changed. Rows are only ever added, so the count and the first and last
   * event ids identify a master; building one at 100k rows takes long enough
   * that doing it on every scan would break the Doherty budget.
   */
  private registryCache: { key: string; registry: ReturnType<typeof buildRegistry> } | null = null;

  /** The reader take in progress, so two never run at once. */
  private taking: Promise<{ observations: number; scans: number; refused: string[] }> | null = null;
  /** addItem calls queue behind this so two never read the same max id. */
  private itemAllocation: Promise<void> = Promise.resolve();

  constructor(opts: LedgerServiceOptions) {
    this.store = opts.store;
    // A copy: the cloud's places are merged into this instance's locations,
    // and must never leak into the shared default.
    const base = opts.config ?? DEFAULT_CONFIG;
    this.config = { ...base, locations: { ...base.locations } };
    this.locationIndex = new Map(
      Object.keys(this.config.locations).map((code) => [code.trim().toUpperCase(), code]),
    );
    this.mirror = opts.mirror ?? null;
    this.nowMs = opts.now ?? (() => Date.now());
    this.pinVerifier = opts.pin
      ?? new LocalPinVerifier(() => this.config.adminPinSha256 ?? "", this.nowMs);
    this.syncChannel = opts.sync ?? null;
    this.cloudChannel = opts.cloud ?? null;
    this.reader = opts.reader ?? null;
    this.rawArchive = opts.rawArchive ?? new MemoryRawArchive();
    this.rfidSettingsStore = opts.rfidSettings ?? new MemoryRfidSettings();
    this.photos = opts.photos ?? null;
    this.adminSessions = opts.adminSessions ?? null;
    this.applyLocationCatalog(this.cloudChannel?.status().catalog ?? null);
  }

  /**
   * Take the cloud app's places in, under the configured ones (a printed lab
   * label keeps its printed name). Called at start with what the cloud channel
   * kept from the last sync, and after every sync. Adds, never removes: a
   * place a past row names keeps its label even if the cloud drops it.
   */
  applyLocationCatalog(catalog: LocationCatalog | null): void {
    if (!catalog) return;
    const merged = mergeLocationCatalog(this.config.locations, catalog);
    for (const [code, label] of Object.entries(merged.locations)) {
      const key = code.trim().toUpperCase();
      if (this.locationIndex.has(key)) continue;
      this.config.locations[code] = label;
      this.locationIndex.set(key, code);
    }
    for (const [value, code] of Object.entries(merged.aliases)) this.locationAliases.set(value, code);
  }

  /** True when the code is one of the configured places (aliases are for scans, not for typed codes). */
  private knownLocation(upper: string): boolean {
    return this.locationIndex.has(upper);
  }

  /** The configured place a scanned value names, upper-cased, or null. */
  private placeFor(upper: string): string | null {
    if (this.locationIndex.has(upper)) return upper;
    const alias = this.locationAliases.get(upper);
    if (alias && this.locationIndex.has(alias)) return alias;
    const canonical = canonicalLocationCode(upper);
    return this.locationIndex.has(canonical) ? canonical : null;
  }

  // -- session -------------------------------------------------------------

  /** Name login, no password (manual section 4). Accountability, not security. */
  setUser(name: string): void { this.user = name.trim(); }
  getUser(): string { return this.user; }

  /**
   * The command in force, or null. Reading it is what expires it, exactly as
   * getArmed() does: there is no timer, so nothing fires while the lab's
   * laptop is asleep. Without a station, the keyboard station's.
   */
  getMode(station: Station = this.keyboard): { command: CommandVerb; location: string; locationLabel: string; secondsRemaining: number | null } | null {
    const mode = station.mode;
    if (!mode) return null;
    if (mode.expiresAtMs !== null && mode.expiresAtMs <= this.nowMs()) {
      station.mode = null;
      return null;
    }
    return {
      command: mode.command,
      location: mode.location,
      locationLabel: mode.location ? this.labelFor(mode.location) : "",
      secondsRemaining: mode.expiresAtMs === null
        ? null
        : Math.round((mode.expiresAtMs - this.nowMs()) / 1000),
    };
  }

  /** Check-out and return end after this much idle time (station sheet). */
  private idleMs(): number {
    return (this.config.commandIdleSeconds ?? COMMAND_IDLE_SECONDS) * 1000;
  }

  /**
   * A count left open this long with no scan ends unwritten, as the
   * reference's does (COUNT_IDLE_SECONDS): a handheld that never sent
   * CMD-DONE must not turn every later trigger pull into a count.
   */
  private countIdleMs(): number {
    return COUNT_IDLE_SECONDS * 1000;
  }

  getArmed(station: Station = this.keyboard): { location: string; label: string; msRemaining: number } | null {
    const armed = station.armed;
    if (!armed || armed.kind !== "location") return null;
    const msRemaining = armed.expiresAtMs - this.nowMs();
    if (msRemaining <= 0) return null;
    return {
      location: armed.value,
      label: this.labelFor(armed.value),
      msRemaining,
    };
  }

  /**
   * The station a handheld's scans arm and count in: one per reader id, kept
   * apart from the keyboard's, so a trigger pull on a handheld across the room
   * never lands on the shelf someone just armed at the bench.
   */
  private stationFor(source: string): Station {
    let st = this.handhelds.get(source);
    if (!st) {
      st = { armed: null, mode: null };
      this.handhelds.set(source, st);
    }
    return st;
  }

  /** The printed name for a location code, whatever case either is in. */
  labelFor(code: string): string {
    const key = this.locationIndex.get((code ?? "").trim().toUpperCase());
    return (key !== undefined ? this.config.locations[key] : undefined) ?? code;
  }

  meta(): Promise<StoreMeta> { return this.store.meta(); }

  // -- classification ------------------------------------------------------

  /**
   * Decide what a scanned string is. Pure delegation to ledger/core; no
   * heuristics live here.
   */
  classify(raw: string): Classification {
    const code = (raw ?? "").trim();
    const upper = code.toUpperCase();

    const command = commandFor(upper);
    if (command) return { kind: "command", value: upper, command };

    const place = this.placeFor(upper);
    if (place) return { kind: "location", value: place };

    const gs1 = parseGs1(code);
    if (gs1?.gtin) {
      return { kind: "gtin", value: gs1.gtin, serial: gs1.serial, batch: gs1.batch };
    }

    if (looksLikeEpc(code)) {
      const decoded = decodeSgtin96(upper);
      return decoded
        ? { kind: "epc", value: upper, serial: decoded.serial }
        : { kind: "epc", value: upper };
    }

    const gtin = normalizeGtin(code);
    if (gtin) return { kind: "gtin", value: gtin };

    return { kind: "unrecognised", value: upper };
  }

  // -- the scan pipeline ---------------------------------------------------

  /**
   * Ingest one scan.
   *
   * A location scan arms placement. Any other scan is logged immediately --
   * even an unrecognised one, because a swallowed scan is an item that quietly
   * stops being tracked.
   *
   * `source` names a handheld (its reader id): its scans arm and count in a
   * station of their own. `delivery` is the reader outbox id this scan came
   * from, recorded in the same transaction as the row (takeReaderInput).
   */
  async scan(raw: string, opts: {
    mode?: "auto" | "checkout" | "return"; handheld?: HandheldFields; source?: string; delivery?: Delivery;
  } = {}): Promise<ScanOutcome> {
    if (!this.user) throw new Error("pick your name before scanning");
    const code = (raw ?? "").trim();
    if (!code) throw new ScanRefusedError("empty scan");

    const st = opts.source ? this.stationFor(opts.source) : this.keyboard;
    const classification = this.classify(code);
    const mode = opts.mode ?? "auto";
    // Checked before anything is written: a bad field refuses the whole scan.
    let handheld: ReturnType<typeof handheldColumns>;
    try {
      handheld = handheldColumns(opts.handheld);
    } catch (e) {
      throw new ScanRefusedError(e instanceof Error ? e.message : String(e));
    }

    if (classification.kind === "command" && classification.command) {
      return this.runCommand(st, classification.command, classification.value, opts.delivery);
    }

    if (classification.kind === "location" && mode === "auto") {
      // A place scan supersedes a standing command, the same way an explicit
      // command supersedes arming: the last thing scanned is what the person
      // in front of the scanner meant.
      st.mode = null;
      const expiresAtMs = this.nowMs() + this.config.armSeconds * 1000;
      st.armed = { kind: "location", value: classification.value, expiresAtMs };
      await this.appendAndMirror({
        event_type: "location",
        value: classification.value,
        user: this.user,
        ...handheld.columns,
      }, opts.delivery);
      return {
        result: "armed",
        location: classification.value,
        locationLabel: this.labelFor(classification.value),
        expiresAtMs,
      };
    }

    let location = "";
    let command = "";
    if (mode === "checkout" || mode === "return") {
      command = mode;
      st.armed = null;                   // an explicit command supersedes arming
    } else {
      const standing = this.getMode(st);
      if (standing) {
        // A scanned CMD- code governs until CMD-DONE. A count carries the place
        // it started from; check-out and return carry none.
        command = standing.command === "cycle-count" ? "count" : standing.command;
        location = standing.location;
        if (st.mode && st.mode.expiresAtMs !== null) {
          // Idle, not elapsed.
          st.mode.expiresAtMs = this.nowMs() + (st.mode.count ? this.countIdleMs() : this.idleMs());
        }
      } else {
        const armed = this.getArmed(st);
        if (armed) { location = armed.location; command = "place"; }
      }
    }

    const notes = [classification.kind === "unrecognised" ? UNRECOGNISED_MARKER : "", handheld.tidNote]
      .filter(Boolean).join("; ");
    const event = await this.appendAndMirror({
      event_type: eventTypeForScan(classification.kind),
      value: classification.value,
      user: this.user,
      location_context: location,
      command_context: command,
      ...handheld.columns,
      notes,
    }, opts.delivery);

    const registry = this.registryFor(await this.store.getItems());
    const item = registry.resolve(classification.value);
    if (command === "count" && st.mode?.count) {
      if (item) st.mode.count.seen.add(item.item_id);
      else st.mode.count.unknown.push(classification.value);
    }

    const needsConfirmation = !command || !item;
    return {
      result: "logged",
      event,
      classification,
      item,
      applied: command || "seen",
      needsConfirmation,
      confirmationPrompt: needsConfirmation ? this.promptFor(classification, item, command) : null,
    };
  }

  /**
   * A CMD- code from the station sheet. The row is appended whatever happens,
   * because a swallowed scan is a scan the person believes was recorded.
   */
  private async runCommand(st: Station, command: CommandVerb, code: string, delivery?: Delivery): Promise<ScanOutcome> {
    if (command === "done" && this.getMode(st) && st.mode?.count) {
      if (st !== this.keyboard) {
        // A handheld has nobody looking at a summary: its CMD-DONE is the
        // decision. The missing rows, the done row and the outbox id land in
        // one transaction.
        return { result: "count-summary", summary: await this.closeCount(st, delivery) };
      }
      // At the keyboard, ending a count writes a verdict on every item it did
      // not find, so the person sees that verdict first (commitCount) and may
      // keep counting. Nothing is written now.
      return { result: "count-summary", summary: await this.countSummary(st.mode) };
    }
    if (command === "done") {
      const ending = st.mode;
      st.mode = null;
      st.armed = null;
      await this.appendAndMirror({
        event_type: "command",
        value: code,
        user: this.user,
        location_context: ending?.location ?? "",
        command_context: "done",
      }, delivery);
      return {
        result: "mode",
        command,
        location: ending?.location ?? "",
        locationLabel: ending?.location ? this.labelFor(ending.location) : "",
        expiresAtMs: null,
      };
    }

    if (command === "cycle-count") {
      // "To count a place: scan its location label, then this." Without a place
      // there is nothing to count against, and guessing one would invent a
      // shelf's contents.
      const armed = this.getArmed(st);
      const start = await this.appendAndMirror({
        event_type: "command",
        value: code,
        user: this.user,
        location_context: armed?.location ?? "",
        command_context: "cycle-count",
      }, delivery);
      if (!armed) {
        return {
          result: "needs-location",
          command,
          message: "Scan the place you are counting first, then CMD-CYCLE-COUNT.",
        };
      }
      const placedBefore = new Set((await this.getStatus()).rows
        .filter((r) => r.location.toUpperCase() === armed.location.toUpperCase()).map((r) => r.item_id));
      st.mode = {
        command, location: armed.location, expiresAtMs: this.nowMs() + this.countIdleMs(),
        count: { startedUtc: start.datetime_utc, placedBefore, seen: new Set(), unknown: [] },
      };
      st.armed = null;
      return {
        result: "mode",
        command,
        location: armed.location,
        locationLabel: this.labelFor(armed.location),
        expiresAtMs: null,
      };
    }

    // check-out and return
    const expiresAtMs = this.nowMs() + this.idleMs();
    st.mode = { command, location: "", expiresAtMs };
    st.armed = null;
    await this.appendAndMirror({
      event_type: "command",
      value: code,
      user: this.user,
      command_context: command,
    }, delivery);
    return { result: "mode", command, location: "", locationLabel: "", expiresAtMs };
  }

  /** A count as it would close now. */
  private async countSummary(mode: Mode): Promise<CountSummary> {
    if (!mode.count) throw new Error("no cycle count is open");
    return summarizeCount({
      place: mode.location,
      rows: (await this.getStatus()).rows,
      seenItemIds: mode.count.seen,
      placedBefore: mode.count.placedBefore,
      unknownValues: mode.count.unknown,
    });
  }

  /** The station a count belongs to: "" is the keyboard, anything else a handheld's reader id. */
  private stationById(stationId: string): Station | null {
    return stationId ? this.handhelds.get(stationId) ?? null : this.keyboard;
  }

  /** The summary of a station's open count, for a "Finish count" button. Null when none is open. */
  async pendingCount(stationId = ""): Promise<CountSummary | null> {
    const station = this.stationById(stationId);
    if (!station || !this.getMode(station)) return null;
    return station.mode?.count ? this.countSummary(station.mode) : null;
  }

  /** Every station with a count open: the keyboard's ("") and each handheld's. */
  openCounts(): OpenCount[] {
    const out: OpenCount[] = [];
    for (const [station, st] of [["", this.keyboard] as const, ...this.handhelds]) {
      if (!this.getMode(st) || !st.mode?.count) continue;
      out.push({
        station, place: st.mode.location, placeLabel: this.labelFor(st.mode.location),
        seen: st.mode.count.seen.size, startedUtc: st.mode.count.startedUtc,
      });
    }
    return out;
  }

  /**
   * Close a station's open count: one `missing` row per item it did not find
   * (core/cycleCount.ts), then the CMD-DONE row, in one append. The summary
   * is recomputed here, so a scan that arrived after the preview counts.
   *
   * The count is taken off the station before the first await, so a second
   * call (a double click) finds nothing open and writes nothing; if the write
   * fails, the count is put back and can be committed again.
   */
  async commitCount(stationId = ""): Promise<CountSummary> {
    const station = this.stationById(stationId);
    if (!station) throw new Error("no cycle count is open");
    return this.closeCount(station);
  }

  /** The commit itself. With `delivery`, the outbox id is recorded with the rows. */
  private async closeCount(station: Station, delivery?: Delivery): Promise<CountSummary> {
    const mode = this.getMode(station) ? station.mode : null;
    if (!mode?.count) throw new Error("no cycle count is open");
    const session = mode.count;
    station.mode = null;
    try {
      const summary = await this.countSummary(mode);
      const rows = await this.store.appendEvents([
        ...missingFields(summary, this.user, session.startedUtc),
        {
          event_type: "command", value: "CMD-DONE", user: this.user,
          location_context: summary.place, command_context: "done",
          notes: `${session.seen.size} counted; ${summary.missing.length} missing`,
        },
      ], delivery);
      await this.mirrorRows({ events: rows });
      station.armed = null;
      return summary;
    } catch (e) {
      if (station.mode === null) station.mode = mode;
      throw e;
    }
  }

  private promptFor(c: Classification, item: ItemRow | null, command: string): string {
    if (!item) return `${c.value} matches no item in the master. Register it?`;
    if (!command) return `Scanned ${item.description || item.item_id} with no shelf armed. Where is it?`;
    return `Confirm ${command} of ${item.description || item.item_id}?`;
  }

  /**
   * Append a confirmation row for an earlier event (manual section 2.2).
   * Ignoring the prompt is legitimate: the original event is already logged and
   * simply stays flagged unconfirmed.
   */
  async confirm(eventId: string, context: { location?: string; command?: string }): Promise<EventRow> {
    if (!this.user) throw new Error("pick your name before confirming");
    await this.requireEvent(eventId);
    const location = (context.location ?? "").trim().toUpperCase();
    if (location && !this.knownLocation(location)) throw new Error(`${location} is not a configured location`);
    return this.appendAndMirror({
      event_type: "confirmation",
      value: eventId,
      user: this.user,
      location_context: location,
      command_context: context.command ?? "",
    });
  }

  // -- item master ---------------------------------------------------------

  /**
   * Register an item. Its id is ITM-<install>-<n> (core/items.ts), counted per
   * install, so two laptops adding offline never mint the same id. Allocation
   * is still serialized per service: two overlapping calls would otherwise read
   * the same highest number.
   *
   * Throws ItemDraftError with one message per field when the draft is not
   * acceptable; nothing is written then.
   */
  async addItem(input: Partial<ItemDraft> & {
    /** Overrides the logged-in name. The catalog import passes the name the
     *  student wrote in the sheet, so an imported row stays attributable to
     *  whoever actually catalogued the thing. */
    user?: string;
  }): Promise<ItemRow> {
    const run = this.itemAllocation.then(() => this.allocateItem(input));
    this.itemAllocation = run.then(() => undefined, () => undefined);
    return run;
  }

  private async allocateItem(input: Partial<ItemDraft> & { user?: string }): Promise<ItemRow> {
    if (!this.user) throw new Error("pick your name before adding an item");
    const existing = await this.store.getItems();
    const check = checkItemDraft(input, buildRegistry(existing));
    if (!check.ok) throw new ItemDraftError(check.errors);
    const { deviceId } = await this.store.meta();
    const row = await this.store.appendItem(
      itemFields(nextItemId(existing, deviceId), "add", check.value, (input.user ?? "").trim() || this.user),
    );
    await this.mirrorRows({ items: [row] });
    return row;
  }

  private registryFor(items: readonly ItemRow[]): ReturnType<typeof buildRegistry> {
    const key = `${items.length}|${items[0]?.event_id ?? ""}|${items[items.length - 1]?.event_id ?? ""}`;
    if (this.registryCache?.key !== key) this.registryCache = { key, registry: buildRegistry(items) };
    return this.registryCache.registry;
  }

  /** True where a photo can be kept with an item (the phone build). */
  canKeepPhotos(): boolean { return this.photos !== null; }

  /** Keep a photo of an item on this device. Not a ledger row: it does not sync. */
  async saveItemPhoto(itemId: string, blob: Blob): Promise<void> {
    if (!this.photos) throw new Error("this build keeps no photos");
    await this.currentItem(itemId);
    await this.photos.put(itemId, blob, new Date(this.nowMs()).toISOString());
  }

  async itemPhoto(itemId: string): Promise<Blob | null> {
    return this.photos ? this.photos.get(itemId) : null;
  }

  /** event_id -> how a correction changed it, for the log's strikethrough. */
  async correctionMarks(): Promise<Record<string, CorrectionMark>> {
    return correctionMarks(await this.store.getEvents());
  }

  /** The categories the form offers: the catalog sheet's, then the master's own. */
  async itemCategories(): Promise<string[]> {
    return knownCategories(await this.store.getItems());
  }

  /** What an EPC decodes to, in words, for the form's preview. */
  describeEpc(epc: string): string { return describeEpc(epc); }

  /** The current master row for an item, or null. */
  async getItem(itemId: string): Promise<ItemRow | null> {
    return buildRegistry(await this.store.getItems()).byItemId.get(itemId) ?? null;
  }

  /** Every master row and every event about one item, corrections shown rather than applied away. */
  async getItemHistory(itemId: string): Promise<ItemHistory> {
    const [items, events] = await Promise.all([this.store.getItems(), this.store.getEvents()]);
    return itemHistory(items, events, itemId);
  }

  /** The current row of an item that exists, or an error naming it. */
  private async currentItem(itemId: string): Promise<{ row: ItemRow; items: ItemRow[] }> {
    const items = await this.store.getItems();
    const row = buildRegistry(items).byItemId.get(itemId);
    if (!row) throw new Error(`unknown item ${itemId || "(none given)"}`);
    return { row, items };
  }

  /** Append one item row and the lifecycle command beside it, then mirror both. */
  /** The item row and the command that explains it, in one transaction, then mirrored. */
  private async appendItemChange(fields: ItemFields, command?: EventFields): Promise<ItemRow> {
    const { item, events } = await this.store.appendItemWithEvents(fields, command ? [command] : []);
    await this.mirrorRows({ items: [item], events });
    return item;
  }

  /**
   * Change an item's description, category or identifiers: a `revise` row,
   * admin-gated (manual section 2.1). A retired item stays retired; restoring
   * one is restoreItem, so a typo fix can never bring a disposed item back.
   */
  async reviseItem(itemId: string, patch: Partial<ItemDraft>, opts: { pin?: string } = {}): Promise<ItemRow> {
    await this.requireAdmin(opts.pin);
    const { row, items } = await this.currentItem(itemId);
    if (row.action === "retire") throw new Error(`${itemId} is retired: restore it before revising it`);
    const check = checkItemDraft({ ...draftOf(row), ...patch }, buildRegistry(items), itemId, row);
    if (!check.ok) throw new ItemDraftError(check.errors);
    return this.appendItemChange(itemFields(itemId, "revise", check.value, this.user || "admin"));
  }

  /**
   * Retire an item (manual section 2.1, admin-gated). The row is a `retire`
   * with every field carried over; the reason the item master has no column
   * for is written as a `retire` command event beside it.
   */
  async retireItem(itemId: string, reason: string, opts: { pin?: string } = {}): Promise<ItemRow> {
    if (!reason.trim()) throw new Error("say why the item is retired: the reason is the audit trail");
    await this.requireAdmin(opts.pin);
    const { row } = await this.currentItem(itemId);
    if (row.action === "retire") throw new Error(`${itemId} is already retired`);
    const user = this.user || "admin";
    return this.appendItemChange(itemFields(itemId, "retire", draftOf(row), user), itemCommandFields("retire", itemId, user, reason));
  }

  /** Bring a retired item back: a `revise` row after the `retire` (latest row wins). */
  async restoreItem(itemId: string, reason: string, opts: { pin?: string } = {}): Promise<ItemRow> {
    if (!reason.trim()) throw new Error("say why the item is restored");
    await this.requireAdmin(opts.pin);
    const { row, items } = await this.currentItem(itemId);
    if (row.action !== "retire") throw new Error(`${itemId} is not retired`);
    // Restoring must not put a second live item on an identifier: scans of it
    // would then name neither.
    const blocking = liveHoldersOf(buildRegistry(items), row);
    if (blocking.length) {
      throw new Error(blocking.map((b) => `${b.identifier} is now carried by ${b.owner.item_id} (${b.owner.description})`).join("; ")
        + ": relabel one of them before restoring");
    }
    const user = this.user || "admin";
    return this.appendItemChange(itemFields(itemId, "revise", draftOf(row), user), itemCommandFields("restore", itemId, user, reason));
  }

  /** What relabelling would do, without writing: the UI shows it before the PIN. */
  async previewRelabel(fromCode: string, toCode: string): Promise<RelabelPlan> {
    return planRelabel(buildRegistry(await this.store.getItems()), fromCode, toCode);
  }

  /**
   * Give an item its permanent tag (requirements gap 11): a `revise` row that
   * adds the new EPC or GTIN and keeps the label it carried, plus a `relabel`
   * command naming both codes. Admin-gated, because it is a revise.
   */
  async relabelItem(fromCode: string, toCode: string, opts: { pin?: string } = {}): Promise<{ row: ItemRow; plan: RelabelPlan }> {
    await this.requireAdmin(opts.pin);
    const plan = planRelabel(buildRegistry(await this.store.getItems()), fromCode, toCode);
    const user = this.user || "admin";
    const row = await this.appendItemChange(
      itemFields(plan.item.item_id, "revise", plan.draft, user),
      itemCommandFields("relabel", plan.item.item_id, user, `from=${plan.from}; ${plan.field}=${plan.value}`, plan.value),
    );
    return { row, plan };
  }

  // -- admin gate ----------------------------------------------------------

  /**
   * Manual §4: the PIN gates revise, retire, void, amend, conflict resolution
   * and checkpoint publishing. Every gated method takes the PIN; one called
   * without it uses an unlocked session, which ends after ADMIN_SESSION_MS
   * without use or on lockAdmin(). The verifier owns the attempt limit, so a
   * session cannot be used to dodge it.
   */
  async unlockAdmin(pin: string): Promise<boolean> {
    const verdict = await this.pinVerifier.verify(pin);
    if (verdict.ok) {
      this.adminToken = this.adminSessions ? await this.adminSessions.open(pin) : "";
      this.adminUntilMs = this.nowMs() + ADMIN_SESSION_MS;
      return true;
    }
    this.adminUntilMs = 0;
    if (verdict.reason === "unset" || verdict.reason === "locked" || verdict.reason === "unavailable") {
      throw new AdminRefusedError(verdict.message, verdict.reason, verdict.retryAfterS);
    }
    return false;
  }

  /** False on a device that never holds the admin PIN (the phone): the UI says where to go instead. */
  adminPossibleHere(): boolean { return !(this.pinVerifier instanceof NoAdminOnThisDevice); }

  lockAdmin(): void {
    this.adminUntilMs = 0;
    this.adminToken = "";
    void this.adminSessions?.close();
  }

  /**
   * What to hand a channel that checks admin again in another process: the
   * PIN when one was typed, otherwise the unlocked session's token. Throws as
   * requireAdmin does when neither is good.
   */
  private async adminCredential(pin?: string): Promise<string> {
    await this.requireAdmin(pin);
    return pin || this.adminToken;
  }
  isAdminUnlocked(): boolean { return this.adminUntilMs > this.nowMs(); }

  private async requireAdmin(pin?: string): Promise<void> {
    if (pin) {
      const verdict = await this.pinVerifier.verify(pin);
      if (!verdict.ok) throw new AdminRefusedError(verdict.message, verdict.reason, verdict.retryAfterS);
      return;
    }
    if (this.isAdminUnlocked()) {
      // Where another process holds the session too, it is kept in step:
      // extended with this one, and if it has already ended there, this one
      // ends now, so the person is asked for the PIN instead of meeting a
      // refusal halfway through a change.
      if (this.adminSessions && this.adminToken && !(await this.adminSessions.refresh(this.adminToken))) {
        this.lockAdmin();
        throw new AdminRefusedError("the admin session has ended; enter the PIN again", "wrong");
      }
      this.adminUntilMs = this.nowMs() + ADMIN_SESSION_MS;     // idle, not elapsed
      return;
    }
    // Asked with no PIN, the verifier says "unset" when there is none to give.
    const verdict = await this.pinVerifier.verify("");
    throw new AdminRefusedError(
      verdict.ok ? "admin PIN required" : verdict.message,
      verdict.ok ? "wrong" : verdict.reason,
    );
  }

  private async requireEvent(eventId: string): Promise<EventRow> {
    const id = (eventId ?? "").trim();
    const found = (await this.store.getEvents()).find((e) => e.event_id === id);
    if (!found) throw new Error(`no event ${id || "(none given)"}`);
    return found;
  }

  private appendCorrection(target: string, verb: "void" | "amend", reason: string, location = ""): Promise<EventRow> {
    return this.appendAndMirror({
      event_type: "correction",
      value: target,
      user: this.user || "admin",
      location_context: location,
      command_context: verb,
      notes: reason.trim(),
    });
  }

  /**
   * Take an event out of consideration (manual §2.2). The original row is
   * untouched; a correction row names it and syncs like any other row. A
   * correction may itself be voided, which undoes it.
   */
  async voidEvent(eventId: string, opts: { pin?: string; reason?: string } = {}): Promise<EventRow> {
    await this.requireAdmin(opts.pin);
    const target = await this.requireEvent(eventId);
    return this.appendCorrection(target.event_id, "void", opts.reason ?? "");
  }

  /** Replace an event's location context. An empty location un-places it. */
  async amendEvent(eventId: string, location: string, opts: { pin?: string; reason?: string } = {}): Promise<EventRow> {
    await this.requireAdmin(opts.pin);
    const target = await this.requireEvent(eventId);
    const loc = (location ?? "").trim().toUpperCase();
    if (loc && !this.knownLocation(loc)) throw new Error(`${loc} is not a configured location`);
    return this.appendCorrection(target.event_id, "amend", opts.reason ?? "", loc);
  }

  /** The admin conflict queue. Computed from the ledgers every time, never stored. */
  async getConflictQueue() {
    return (await this.getStatus()).conflicts;
  }

  /**
   * Settle a queued conflict by naming the event that is right. Every other
   * event in that entry is voided with an ordinary correction row, so the
   * resolution syncs like any scan and every instance converges on it.
   */
  async resolveConflict(
    itemId: string, keepEventId: string, opts: { pin?: string; reason?: string } = {},
  ): Promise<{ kept: string; voided: string[] }> {
    await this.requireAdmin(opts.pin);
    const entry = (await this.getConflictQueue())
      .find((c) => c.item_id === itemId && c.kind !== "id-collision" && c.kind !== "identifier-clash");
    if (!entry) throw new Error(`${itemId || "that item"} has nothing in the conflict queue`);
    if (!entry.event_ids.includes(keepEventId)) {
      throw new Error(`keep must be one of ${entry.event_ids.join(", ")}`);
    }
    const reason = (opts.reason ?? "").trim() || `conflict resolved: kept ${keepEventId}`;
    const voided: string[] = [];
    for (const id of entry.event_ids) {
      if (id === keepEventId) continue;
      await this.appendCorrection(id, "void", reason);
      voided.push(id);
    }
    return { kept: keepEventId, voided };
  }

  // -- sync folder (manual §3) ---------------------------------------------

  /** True when there is a file side to sync through. */
  canSync(): boolean { return this.syncChannel !== null; }

  async syncStatus(): Promise<SyncStatus | null> {
    if (!this.syncChannel) return null;
    try {
      return await this.syncChannel.status();
    } catch {
      return null;
    }
  }

  async setSyncFolder(path: string): Promise<SyncStatus> {
    if (!this.syncChannel) throw new Error("no local host: this browser cannot reach a folder");
    return this.syncChannel.setFolder(path);
  }

  /** True when the file side offers a native folder picker (the desktop program does). */
  canPickSyncFolder(): boolean { return typeof this.syncChannel?.pickFolder === "function"; }

  /** Opens the native folder picker; null when the user cancelled it. */
  async pickSyncFolder(): Promise<SyncStatus | null> {
    if (!this.syncChannel?.pickFolder) throw new Error("this program has no folder picker; type the path");
    return this.syncChannel.pickFolder();
  }

  /**
   * Push own files, pull everyone else's and the newest checkpoint, then take
   * the rows into this instance. Safe offline: an unreachable folder is a
   * result, not an exception, and the status keeps its "last synced" time.
   */
  async sync(): Promise<SyncReport> {
    if (!this.syncChannel) throw new Error("no local host: this browser cannot reach a folder");
    const result = await this.syncChannel.sync();
    const report: SyncReport = { ...result, imported: { items: 0, events: 0 }, collisions: [] };
    // Import what is held even when this sync failed: an earlier sync's files
    // are still on disk and still true.
    const imported = await this.importShared();
    report.imported = { items: imported.itemsAdded, events: imported.eventsAdded };
    report.collisions = imported.collisions;
    return report;
  }

  /** Rows from peers' files and from checkpoints, into the store. */
  private async importShared() {
    if (!this.syncChannel) return { itemsAdded: 0, eventsAdded: 0, duplicatesSkipped: 0, collisions: [] as string[] };
    const shared = await this.syncChannel.readShared();
    return this.store.importRows({ items: shared.items, events: shared.events });
  }

  /**
   * Publish a reconciled checkpoint (manual §3 rule 3): every row known,
   * deduped by event_id and sorted deterministically, plus the derived status
   * as an informational snapshot. Refused while an event_id carries two
   * payloads: a checkpoint would make one of them disappear for every
   * instance that bootstraps from it.
   */
  async publishCheckpoint(pin: string): Promise<PublishResult> {
    if (!this.syncChannel) throw new Error("no local host: this browser cannot reach a folder");
    if (!pin) throw new AdminRefusedError("admin PIN required", "wrong");
    const [items, events] = await Promise.all([this.store.getItems(), this.store.getEvents()]);
    const cp = buildCheckpoint(items, events);
    if (cp.collisions.length) {
      throw new Error(`refusing to publish: ${cp.collisions.length} event_id(s) carry two different rows `
        + `(${cp.collisions.slice(0, 3).join(", ")}); resolve them first`);
    }
    const status = await this.getStatus();
    return this.syncChannel.publishCheckpoint(pin, {
      items: toCsv(cp.items, ITEM_COLUMNS),
      events: toCsv(cp.events, EVENT_COLUMNS),
      status: toCsv(statusSnapshotRows(status.rows), STATUS_SNAPSHOT_COLUMNS),
    });
  }

  // -- cloud relay (phones) ------------------------------------------------

  /** True when this device syncs through the cloud relay. */
  canCloudSync(): boolean { return this.cloudChannel !== null; }

  cloudStatus(): CloudSyncStatus | null {
    return this.cloudChannel ? this.cloudChannel.status() : null;
  }

  connectCloud(username: string, password: string, label: string): Promise<CloudSyncStatus> {
    if (!this.cloudChannel) throw new Error("this build does not sync through the cloud");
    return this.cloudChannel.connect(username, password, label);
  }

  async disconnectCloud(): Promise<void> { await this.cloudChannel?.disconnect(); }

  /**
   * True when the cloud channel keeps its own schedule (the desktop's main
   * process). The page then never starts a background sync; it only takes in
   * what already arrived (`takeInCloud`).
   */
  cloudSelfScheduled(): boolean { return this.cloudChannel?.selfScheduled === true; }

  /** Rows the cloud channel already brought, into the store. Makes no request. */
  async takeInCloud(): Promise<{ itemsAdded: number; eventsAdded: number; collisions: string[] }> {
    if (!this.cloudChannel?.takeIn) return { itemsAdded: 0, eventsAdded: 0, collisions: [] };
    this.applyLocationCatalog(this.cloudChannel.status().catalog ?? null);
    return this.cloudChannel.takeIn((rows) => this.store.importRows(rows));
  }

  /**
   * Own rows up, everyone else's down, union by event_id into the store. Never
   * throws for being offline or for a relay error: those come back in the
   * report, and scanning carries on from IndexedDB regardless.
   */
  async syncCloud(): Promise<CloudSyncReport> {
    if (!this.cloudChannel) throw new Error("this build does not sync through the cloud");
    const [items, events] = await Promise.all([this.store.getItems(), this.store.getEvents()]);
    const report = await this.cloudChannel.sync({ items, events }, (rows) => this.store.importRows(rows));
    this.applyLocationCatalog(this.cloudChannel.status().catalog ?? null);
    return report;
  }

  // -- catalog import ------------------------------------------------------

  /**
   * Import the lab's catalog sheet: SEAR Lab Item Catalog.xlsx, Catalog tab,
   * exported as CSV. See docs/specs/2026-10-16-offline-first-run-design.md.
   *
   * Idempotent by printed label, because the sheet is imported again every
   * time it grows. Nothing is edited and nothing is deleted: a row whose label
   * is already in the master is left exactly as it is, even if the sheet now
   * says something different -- correcting an item is a revise, which is
   * admin-gated, and not something a re-import may do silently.
   */
  async importCatalog(csv: string, opts: { dryRun?: boolean } = {}): Promise<CatalogImportReport> {
    const parsed = parseCatalog(csv);

    const existing = await this.store.getItems();
    const seen = new Set<string>();
    for (const row of existing) {
      const serial = (row.serial_number ?? "").trim().toUpperCase();
      if (serial) seen.add(serial);
    }

    const incoming = parsed.rows.filter((r) => !seen.has(r.label.toUpperCase()));
    const report: CatalogImportReport = {
      newItems: incoming.length,
      alreadyPresent: parsed.rows.length - incoming.length,
      withoutLocation: incoming.filter((r) => !r.location).length,
      unmappedLocations: parsed.unmappedLocations,
      skippedEmpty: parsed.skipped.empty,
      skippedExample: parsed.skipped.example,
      dryRun: opts.dryRun === true,
    };
    if (opts.dryRun) return report;

    for (const row of incoming) {
      const item = await this.addItem({
        description: row.description,
        category: row.category,
        serial_number: row.serial_number,
        user: row.user,
      });

      // An item with no location gets no placing event: its status stays
      // unknown, which is true, rather than being put on a plausible shelf.
      if (!row.location) continue;

      const event = await this.store.appendEvent({
        event_type: "gtin",
        value: row.label,
        // The sheet's own name column, so the row stays attributable to whoever
        // catalogued it. Falls back to whoever is running the import.
        user: row.user || this.user,
        location_context: row.location,
        command_context: "place",
        notes: CATALOG_IMPORT_MARKER,
      });
      await this.mirrorRows({ events: [event] });
      void item;
    }

    return report;
  }

  // -- RFID --------------------------------------------------------------------

  /** True when this device has live reader input (the desktop program). */
  hasLiveReader(): boolean { return this.reader !== null; }

  /** Where raw reads are archived on this device, in words. */
  rawArchiveWhere(): string { return this.rawArchive.where; }

  rfidSettings(): Promise<RfidSettings> { return this.rfidSettingsStore.load(); }

  /**
   * Change the antenna map or the tuning (manual section 4: zone and antenna
   * configuration is admin-gated). Validated in core first; the change is
   * recorded as an `antenna_map` command row, as the reference reader does, so
   * the ledger shows when the physical install moved and who ran the program.
   */
  async saveRfidSettings(next: RfidSettings, pin: string): Promise<RfidSettings> {
    const credential = await this.adminCredential(pin);
    const tuning = { ...DEFAULT_RFID_TUNING, ...next.tuning };
    const antennaMap = Object.fromEntries(Object.entries(next.antennaMap)
      .map(([k, v]) => [k.trim(), v.trim().toUpperCase()]).filter(([k, v]) => k && v));
    const errors = [...validateTuning(tuning), ...validateAntennaMap(antennaMap, Object.keys(this.config.locations))];
    if (errors.length) throw new Error(errors.join("; "));
    const settings = { antennaMap, tuning };
    await this.rfidSettingsStore.save(settings, credential);
    await this.appendAndMirror({
      event_type: "command",
      value: Object.entries(antennaMap).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join("; "),
      user: this.user || "admin",
      command_context: "antenna_map",
      notes: `tuning: ${Object.entries(tuning).map(([k, v]) => `${k}=${v}`).join("; ")}`,
    });
    return settings;
  }

  /**
   * Read a handheld export and say what importing it would write, writing
   * nothing. Problems carry line numbers; a file with problems can still be
   * imported, and its good rows are what get written.
   */
  async previewRfidImport(text: string, opts: RfidImportOptions): Promise<RfidImportPreview> {
    const parsed = parseBatch(text);
    const settings = await this.rfidSettingsStore.load();
    if (parsed.format === "unknown" || !parsed.reads.length) {
      return { format: parsed.format, problems: parsed.problems, plan: null, error: parsed.problems[0]?.message ?? "no usable reads in the file" };
    }
    try {
      const plan = planBatch(parsed, {
        operator: this.user, readerId: opts.readerId, zone: opts.zone,
        antennaMap: settings.antennaMap, tuning: settings.tuning, nowMs: this.nowMs(),
      });
      return { format: parsed.format, problems: [...parsed.problems, ...plan.problems], plan, error: null };
    } catch (e) {
      const more = e instanceof BatchRefusedError ? e.problems : [];
      return { format: parsed.format, problems: [...parsed.problems, ...more], plan: null, error: e instanceof Error ? e.message : String(e) };
    }
  }

  /**
   * Import a handheld export (TEAM_INSTRUCTIONS_RFID.md section 4): raw reads
   * to this device's archive, observations to the event log in one append,
   * every row attributed to the logged-in operator.
   */
  async importRfidBatch(text: string, opts: RfidImportOptions): Promise<RfidImportResult> {
    if (!this.user) throw new Error("pick your name before importing: the operator is who the rows are attributed to");
    const preview = await this.previewRfidImport(text, opts);
    if (!preview.plan) throw new Error(preview.error ?? "nothing to import");
    await this.rawArchive.append(preview.plan.raw);
    const rows = await this.store.appendEvents(preview.plan.observations);
    await this.mirrorRows({ events: rows });
    return { ...preview, written: rows.length };
  }

  /** The reader's live picture, or null on a device with no live input. */
  async readerStatus(): Promise<ReaderStatus | null> {
    if (!this.reader) return null;
    return this.reader.status();
  }

  /**
   * Write whatever the live reader has decided since the last call: its
   * observations as rows, and handheld trigger pulls through the scan grammar,
   * each in its handheld's own station.
   *
   * The outbox delivers at least once (a crash can fall between writing the
   * rows and the acknowledgement). Each write records the outbox id it carried
   * in the same transaction as its rows, and anything at or below the recorded
   * id is skipped, so a redelivery writes nothing twice. Only one take runs at
   * a time, whoever asks.
   */
  takeReaderInput(): Promise<{ observations: number; scans: number; refused: string[] }> {
    if (!this.taking) {
      this.taking = this.takeOnce().finally(() => { this.taking = null; });
    }
    return this.taking;
  }

  private async takeOnce(): Promise<{ observations: number; scans: number; refused: string[] }> {
    const out = { observations: 0, scans: 0, refused: [] as string[] };
    if (!this.reader || !this.user) return out;
    const batch = await this.reader.take();
    const input = batch.inputs;
    if (!input.length) return out;
    const channel = `${READER_OUTBOX_CHANNEL}:${batch.outbox}`;
    const done = await this.store.delivered(channel);
    // Strictly increasing ids only: an id at or below one already taken (a
    // duplicated line in the outbox file) is skipped, never written twice.
    let last = done;
    const fresh = input.filter((i) => {
      if (i.id <= last) return false;
      last = i.id;
      return true;
    });

    // Observations in runs, each run one transaction with its last id.
    let run: { id: number; fields: EventFields }[] = [];
    const flush = async () => {
      if (!run.length) return;
      const rows = await this.store.appendEvents(run.map((r) => r.fields), { channel, id: run[run.length - 1].id });
      await this.mirrorRows({ events: rows });
      out.observations += rows.length;
      run = [];
    };
    for (const i of fresh) {
      if (i.kind === "observation") { run.push({ id: i.id, fields: i.fields }); continue; }
      await flush();
      const delivery = { channel, id: i.id };
      try {
        await this.scan(i.value, { handheld: i.handheld, source: i.handheld.reader_id || HANDHELD_DEFAULT_SOURCE, delivery });
        out.scans++;
      } catch (e) {
        // Refused (a bad field, an empty code): nothing was written, and it
        // must not be offered again either. Anything else (the store full or
        // closed, a disk error) is not the scan's fault: it is thrown, nothing
        // is acknowledged, and the same input is offered again next time.
        if (!(e instanceof ScanRefusedError)) throw e;
        await this.store.markDelivered(delivery);
        out.refused.push(`${i.value}: ${e.message}`);
      }
    }
    await flush();
    await this.reader.ack(input[input.length - 1].id);
    return out;
  }

  async configureReader(change: ReaderConfigChange, pin: string): Promise<ReaderStatus> {
    if (!this.reader) throw new Error("this program has no live reader input; import handheld files instead");
    return this.reader.configure(change, await this.adminCredential(pin));
  }

  async readerPushKey(pin: string): Promise<string> {
    if (!this.reader) throw new Error("this program has no live reader input");
    return this.reader.pushKey(await this.adminCredential(pin));
  }

  /** Where every tag was last observed, recent moves and lost tags, from the ledger. */
  async getMovement(limit = MOVEMENT_RECENT_LIMIT): Promise<MovementSummary> {
    const [items, events] = await Promise.all([this.store.getItems(), this.store.getEvents()]);
    return movementSummary(items, events, limit);
  }

  // -- derived views -------------------------------------------------------

  /** Status is always recomputed. It is never stored. */
  async getStatus(): Promise<StatusView> {
    const [items, events] = await Promise.all([this.store.getItems(), this.store.getEvents()]);
    const result = computeStatus({
      items, events,
      config: {
        ambiguitySeconds: this.config.ambiguitySeconds,
        locations: this.config.locations,
        rfidMinConfidence: this.config.rfidMinConfidence,
        nowMs: this.nowMs(),
      },
    });
    // Only the cloud counts units: its device id comes with the location
    // catalog. Before the first catalog there is no trusted count at all.
    const cloud = this.cloudChannel?.status().catalog?.cloud_device_id;
    const stock = computeStock(items, events, { trustedDevices: cloud ? [cloud] : [] });
    return {
      rows: result.rows,
      conflicts: result.conflicts,
      unknownScans: result.unknownScans,
      malformedRows: result.malformed,
      futureRows: result.futureDated,
      nonContractEventTypes: result.stats.nonContractEventTypes,
      stock: Object.fromEntries(stock.byItem),
      malformedStockRows: stock.malformed,
      generatedAtMs: this.nowMs(),
    };
  }

  getEvents(): Promise<EventRow[]> { return this.store.getEvents(); }
  getItems(): Promise<ItemRow[]> { return this.store.getItems(); }

  // -- persistence plumbing ------------------------------------------------

  private async appendAndMirror(input: NewEvent, delivery?: Delivery): Promise<EventRow> {
    const row = await this.store.appendEvent(input, delivery);
    await this.mirrorRows({ events: [row] });
    return row;
  }

  /**
   * Best-effort CSV mirror. A mirror failure must never lose the event: the row
   * is already committed to the store, and bootstrap reconciles on next launch.
   */
  private async mirrorRows(rows: { items?: ItemRow[]; events?: EventRow[] }): Promise<void> {
    if (!this.mirror?.available()) return;
    try {
      await this.mirror.write(rows);
    } catch {
      // Swallowed deliberately: the store already holds the row, and bootstrap
      // will push it to disk next launch. Losing the scan would be worse.
    }
  }

  /**
   * Reconcile IndexedDB against the CSV files on disk.
   *
   * Runs at launch. Either side can rebuild the other, so this is what makes
   * the data survive both a relaunch and a browser data wipe.
   */
  async bootstrap(): Promise<BootstrapReport> {
    const report: BootstrapReport = {
      mirrorAvailable: Boolean(this.mirror?.available()),
      importedFromDisk: { items: 0, events: 0 },
      writtenToDisk: { items: 0, events: 0 },
      duplicatesSkipped: 0,
      collisions: [],
    };
    if (!this.mirror?.available()) return report;

    const disk = await this.mirror.readAll();
    const localItems = await this.store.getItems();
    const localEvents = await this.store.getEvents();

    // Disk -> store. Duplicates are skipped; genuine id collisions are surfaced.
    const imported = await this.store.importRows(disk);
    report.importedFromDisk = { items: imported.itemsAdded, events: imported.eventsAdded };
    report.duplicatesSkipped += imported.duplicatesSkipped;
    report.collisions.push(...imported.collisions);

    // Store -> disk, for this device's rows the disk lacks. Only this device's:
    // the store also holds rows pulled from peers and checkpoints, and writing
    // those into our own file would publish them under our name.
    const own = (await this.store.meta()).deviceId;
    const diskEventIds = new Set(disk.events.map((r) => r.event_id));
    const missingEvents = localEvents.filter((r) =>
      !diskEventIds.has(r.event_id) && r.device_id === own && r.event_id.startsWith(own + "-"));
    const diskItemIds = new Set(disk.items.map((r) => r.event_id));
    const missingItems = localItems.filter((r) =>
      !diskItemIds.has(r.event_id) && r.event_id.startsWith(own + "-I-"));

    if (missingEvents.length || missingItems.length) {
      const written = await this.mirror.write({ items: missingItems, events: missingEvents });
      report.writtenToDisk = { items: written.itemsWritten, events: written.eventsWritten };
      report.duplicatesSkipped += written.duplicatesSkipped;
      report.collisions.push(...written.collisions);
    }

    // Cross-check with core's merge so an id collision between the two sides is
    // reported even when neither import surfaced it.
    const merged = mergeEventRows([disk.events, localEvents]);
    for (const c of merged.collisions) {
      if (!report.collisions.includes(c.event_id)) report.collisions.push(c.event_id);
    }

    // Peers' files and checkpoints already pulled by an earlier sync: a
    // relaunch, or a browser whose IndexedDB was wiped, gets them back without
    // waiting for the folder (which may be unplugged).
    try {
      const shared = await this.importShared();
      report.importedShared = { items: shared.itemsAdded, events: shared.eventsAdded };
      for (const id of shared.collisions) {
        if (!report.collisions.includes(id)) report.collisions.push(id);
      }
    } catch {
      // The host predates sync, or the read failed: own rows are already in.
    }

    return report;
  }
}
