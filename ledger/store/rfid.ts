/**
 * RFID settings and the raw RFID archive for a device with no main process
 * (the phone build and a browser on host.py), plus in-memory versions for
 * tests. The desktop keeps both in its data folder instead
 * (bridge/desktop.ts).
 *
 * The raw archive is its own IndexedDB database, not a table beside the
 * ledger: nothing that mirrors, syncs or exports the ledger can reach it by
 * accident (manual section 2.4: raw reads are "never merged into the event
 * log").
 */
import Dexie, { type Table } from "dexie";
import { DEFAULT_RFID_TUNING } from "../core/rfid.ts";
import type { RawRfidRow } from "../core/rfidImport.ts";
import type { RawArchive, RfidSettings, RfidSettingsStore } from "../service/types.ts";

/** The lab's four zones on the reference install's four antennas (reader_ledger/config.ini.example). */
export const DEFAULT_ANTENNA_MAP: Readonly<Record<string, string>> = Object.freeze({
  "1": "LOC-ZONE-A", "2": "LOC-ZONE-B", "3": "LOC-ZONE-C", "4": "LOC-ZONE-D",
});

export function defaultRfidSettings(): RfidSettings {
  return { antennaMap: { ...DEFAULT_ANTENNA_MAP }, tuning: { ...DEFAULT_RFID_TUNING } };
}

/** Parse stored settings, falling back field by field to the defaults. */
function parseSettings(text: string | null): RfidSettings {
  const base = defaultRfidSettings();
  if (!text) return base;
  try {
    const raw = JSON.parse(text) as Partial<RfidSettings>;
    const map = raw.antennaMap && typeof raw.antennaMap === "object" ? raw.antennaMap : base.antennaMap;
    return {
      antennaMap: Object.fromEntries(Object.entries(map).map(([k, v]) => [String(k), String(v)])),
      tuning: { ...base.tuning, ...(raw.tuning ?? {}) },
    };
  } catch {
    return base;
  }
}

const SETTINGS_KEY = "raid_ledger_rfid_settings";

/** Settings in the browser's localStorage. The service checks the PIN before calling save. */
export class LocalRfidSettings implements RfidSettingsStore {
  constructor(private readonly storage: Pick<Storage, "getItem" | "setItem"> | undefined = globalThis.localStorage) {}
  async load(): Promise<RfidSettings> {
    try { return parseSettings(this.storage?.getItem(SETTINGS_KEY) ?? null); } catch { return defaultRfidSettings(); }
  }
  async save(settings: RfidSettings): Promise<void> {
    if (!this.storage) throw new Error("this browser keeps no settings: RFID settings cannot be saved here");
    this.storage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  }
}

export class MemoryRfidSettings implements RfidSettingsStore {
  constructor(private settings: RfidSettings = defaultRfidSettings()) {}
  async load(): Promise<RfidSettings> { return structuredClone(this.settings); }
  async save(settings: RfidSettings): Promise<void> { this.settings = structuredClone(settings); }
}

interface RawRecord { id?: number; day: string; row: RawRfidRow }

class RawDatabase extends Dexie {
  raw!: Table<RawRecord, number>;
  constructor(name: string) {
    super(name);
    this.version(1).stores({ raw: "++id, day" });
  }
}

/** Raw reads in IndexedDB, one record per read, indexed by UTC day like the desktop's day files. */
export class DexieRawArchive implements RawArchive {
  readonly where = "this browser's storage (raw RFID archive, never synced)";
  private readonly db: RawDatabase;
  constructor(deviceId: string, databaseName = `raid_ledger_raw_${deviceId}`) {
    this.db = new RawDatabase(databaseName);
  }
  async append(rows: readonly RawRfidRow[]): Promise<void> {
    if (!rows.length) return;
    await this.db.raw.bulkAdd(rows.map((row) => ({ day: row.datetime_utc.slice(0, 10), row })));
  }
  count(): Promise<number> { return this.db.raw.count(); }
}

export class MemoryRawArchive implements RawArchive {
  readonly where = "memory";
  readonly rows: RawRfidRow[] = [];
  async append(rows: readonly RawRfidRow[]): Promise<void> { this.rows.push(...rows); }
  async count(): Promise<number> { return this.rows.length; }
}
