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
import type { EventRow, ItemAction, ItemRow } from "../core/schema.ts";
import type { LedgerStore, StoreMeta } from "../store/types.ts";
import {
  DEFAULT_CONFIG, type BootstrapReport, type Classification, type LedgerConfig,
  type LedgerMirror, type PublishResult, type ScanOutcome, type StatusView,
  type SyncChannel, type SyncReport, type SyncStatus,
  type CloudChannel, type CloudSyncReport, type CloudSyncStatus,
} from "./types.ts";
import { LocalPinVerifier, type PinVerifier } from "./pin.ts";
import {
  COMMAND_IDLE_SECONDS, canonicalLocationCode, commandFor, mergeLocationCatalog,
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
}

/** How long an unlocked admin session lasts without use. */
export const ADMIN_SESSION_MS = 5 * 60 * 1000;

/** Thrown when an admin-gated action is refused; `reason` says why. */
export class AdminRefusedError extends Error {
  constructor(message: string, readonly reason: string, readonly retryAfterS?: number) {
    super(message);
    this.name = "AdminRefusedError";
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
}

export class LedgerService {
  readonly config: LedgerConfig;
  private readonly store: LedgerStore;
  private readonly mirror: LedgerMirror | null;
  private readonly nowMs: () => number;
  private readonly pinVerifier: PinVerifier;
  private readonly syncChannel: SyncChannel | null;
  private readonly cloudChannel: CloudChannel | null;

  /** Ephemeral session state. Deliberately not persisted. */
  private user = "";
  private armed: Armed | null = null;
  private mode: Mode | null = null;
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
   * laptop is asleep.
   */
  getMode(): { command: CommandVerb; location: string; locationLabel: string; secondsRemaining: number | null } | null {
    if (!this.mode) return null;
    if (this.mode.expiresAtMs !== null && this.mode.expiresAtMs <= this.nowMs()) {
      this.mode = null;
      return null;
    }
    return {
      command: this.mode.command,
      location: this.mode.location,
      locationLabel: this.mode.location ? this.labelFor(this.mode.location) : "",
      secondsRemaining: this.mode.expiresAtMs === null
        ? null
        : Math.round((this.mode.expiresAtMs - this.nowMs()) / 1000),
    };
  }

  /** Check-out and return end after this much idle time (station sheet). */
  private idleMs(): number {
    return (this.config.commandIdleSeconds ?? COMMAND_IDLE_SECONDS) * 1000;
  }

  getArmed(): { location: string; label: string; msRemaining: number } | null {
    if (!this.armed || this.armed.kind !== "location") return null;
    const msRemaining = this.armed.expiresAtMs - this.nowMs();
    if (msRemaining <= 0) return null;
    return {
      location: this.armed.value,
      label: this.labelFor(this.armed.value),
      msRemaining,
    };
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
   */
  async scan(raw: string, opts: { mode?: "auto" | "checkout" | "return" } = {}): Promise<ScanOutcome> {
    if (!this.user) throw new Error("pick your name before scanning");
    const code = (raw ?? "").trim();
    if (!code) throw new Error("empty scan");

    const classification = this.classify(code);
    const mode = opts.mode ?? "auto";

    if (classification.kind === "command" && classification.command) {
      return this.runCommand(classification.command, classification.value);
    }

    if (classification.kind === "location" && mode === "auto") {
      // A place scan supersedes a standing command, the same way an explicit
      // command supersedes arming: the last thing scanned is what the person
      // in front of the scanner meant.
      this.mode = null;
      const expiresAtMs = this.nowMs() + this.config.armSeconds * 1000;
      this.armed = { kind: "location", value: classification.value, expiresAtMs };
      const event = await this.appendAndMirror({
        event_type: "location",
        value: classification.value,
        user: this.user,
      });
      void event;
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
      this.armed = null;                 // an explicit command supersedes arming
    } else {
      const standing = this.getMode();
      if (standing) {
        // A scanned CMD- code governs until CMD-DONE. A count carries the place
        // it started from; check-out and return carry none.
        command = standing.command === "cycle-count" ? "count" : standing.command;
        location = standing.location;
        if (this.mode && this.mode.expiresAtMs !== null) {
          this.mode.expiresAtMs = this.nowMs() + this.idleMs();   // idle, not elapsed
        }
      } else {
        const armed = this.getArmed();
        if (armed) { location = armed.location; command = "place"; }
      }
    }

    const notes = classification.kind === "unrecognised" ? UNRECOGNISED_MARKER : "";
    const event = await this.appendAndMirror({
      event_type: eventTypeForScan(classification.kind),
      value: classification.value,
      user: this.user,
      location_context: location,
      command_context: command,
      notes,
    });

    const registry = buildRegistry(await this.store.getItems());
    const item = registry.resolve(classification.value);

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
  private async runCommand(command: CommandVerb, code: string): Promise<ScanOutcome> {
    if (command === "done") {
      const ending = this.mode;
      this.mode = null;
      this.armed = null;
      await this.appendAndMirror({
        event_type: "command",
        value: code,
        user: this.user,
        location_context: ending?.location ?? "",
        command_context: "done",
      });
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
      const armed = this.getArmed();
      await this.appendAndMirror({
        event_type: "command",
        value: code,
        user: this.user,
        location_context: armed?.location ?? "",
        command_context: "cycle-count",
      });
      if (!armed) {
        return {
          result: "needs-location",
          command,
          message: "Scan the place you are counting first, then CMD-CYCLE-COUNT.",
        };
      }
      this.mode = { command, location: armed.location, expiresAtMs: null };
      this.armed = null;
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
    this.mode = { command, location: "", expiresAtMs };
    this.armed = null;
    await this.appendAndMirror({
      event_type: "command",
      value: code,
      user: this.user,
      command_context: command,
    });
    return { result: "mode", command, location: "", locationLabel: "", expiresAtMs };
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
   * Item ids are ITM-NNNN, max+1 over the local master -- the same rule as
   * Jones's reference implementation, so both allocate identically. Two
   * overlapping calls would both read the same max, so allocation is serialized
   * per service. Across devices the rule cannot be made unique without changing
   * the contract; buildRegistry detects that case and reports it as an
   * id-collision instead (docs/QUESTIONS_FOR_DR_JONES_2026-08.md, question 5).
   */
  async addItem(input: {
    description: string; category?: string; gtin?: string;
    serial_number?: string; epc?: string;
    /** Overrides the logged-in name. The catalog import passes the name the
     *  student wrote in the sheet, so an imported row stays attributable to
     *  whoever actually catalogued the thing. */
    user?: string;
  }): Promise<ItemRow> {
    const run = this.itemAllocation.then(() => this.allocateItem(input));
    this.itemAllocation = run.then(() => undefined, () => undefined);
    return run;
  }

  private async allocateItem(input: {
    description: string; category?: string; gtin?: string;
    serial_number?: string; epc?: string; user?: string;
  }): Promise<ItemRow> {
    if (!this.user) throw new Error("pick your name before adding an item");
    const description = input.description.trim();
    if (!description) throw new Error("description is required");

    const gtin = (input.gtin ?? "").trim();
    let normalizedGtin = "";
    if (gtin) {
      const g = normalizeGtin(gtin);
      if (!g) throw new Error(`'${gtin}' fails the GTIN check digit (Companion Book 3.2)`);
      normalizedGtin = g;
    }

    const existing = await this.store.getItems();
    let highest = 0;
    for (const row of existing) {
      const m = /^ITM-(\d+)$/.exec(row.item_id ?? "");
      if (m) highest = Math.max(highest, Number(m[1]));
    }

    const row = await this.store.appendItem({
      item_id: `ITM-${String(highest + 1).padStart(4, "0")}`,
      action: "add",
      description,
      category: (input.category ?? "").trim(),
      gtin: normalizedGtin,
      serial_number: (input.serial_number ?? "").trim(),
      epc: (input.epc ?? "").trim().toUpperCase(),
      user: (input.user ?? "").trim() || this.user,
    });
    await this.mirrorRows({ items: [row] });
    return row;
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
      this.adminUntilMs = this.nowMs() + ADMIN_SESSION_MS;
      return true;
    }
    this.adminUntilMs = 0;
    if (verdict.reason === "unset" || verdict.reason === "locked" || verdict.reason === "unavailable") {
      throw new AdminRefusedError(verdict.message, verdict.reason, verdict.retryAfterS);
    }
    return false;
  }

  lockAdmin(): void { this.adminUntilMs = 0; }
  isAdminUnlocked(): boolean { return this.adminUntilMs > this.nowMs(); }

  private async requireAdmin(pin?: string): Promise<void> {
    if (pin) {
      const verdict = await this.pinVerifier.verify(pin);
      if (!verdict.ok) throw new AdminRefusedError(verdict.message, verdict.reason, verdict.retryAfterS);
      return;
    }
    if (this.isAdminUnlocked()) {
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
      .find((c) => c.item_id === itemId && c.kind !== "id-collision");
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

  /** Admin-gated (manual §4); the ledger records it as an append-only revision. */
  async reviseItem(itemId: string, action: ItemAction, patch: Partial<ItemRow>, pin?: string): Promise<ItemRow> {
    await this.requireAdmin(pin);
    const items = await this.store.getItems();
    const current = buildRegistry(items).byItemId.get(itemId);
    if (!current) throw new Error(`unknown item ${itemId}`);
    const row = await this.store.appendItem({
      item_id: itemId,
      action,
      description: patch.description ?? current.description,
      category: patch.category ?? current.category,
      gtin: patch.gtin ?? current.gtin,
      serial_number: patch.serial_number ?? current.serial_number,
      epc: patch.epc ?? current.epc,
      user: this.user || "admin",
    });
    await this.mirrorRows({ items: [row] });
    return row;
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
      nonContractEventTypes: result.stats.nonContractEventTypes,
      stock: Object.fromEntries(stock.byItem),
      malformedStockRows: stock.malformed,
      generatedAtMs: this.nowMs(),
    };
  }

  getEvents(): Promise<EventRow[]> { return this.store.getEvents(); }
  getItems(): Promise<ItemRow[]> { return this.store.getItems(); }

  // -- persistence plumbing ------------------------------------------------

  private async appendAndMirror(input: Parameters<LedgerStore["appendEvent"]>[0]): Promise<EventRow> {
    const row = await this.store.appendEvent(input);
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
