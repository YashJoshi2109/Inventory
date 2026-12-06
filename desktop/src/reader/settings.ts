/**
 * The reader's settings in config.ini, under the same section and key names
 * the reference reader program uses (reader_ledger/config.ini.example), so a
 * lab that already wrote one can copy its [antenna_zones] and [tuning] across:
 *
 *     [reader]
 *     reader_id = impinj-r700-lab01
 *     push_enabled = false        the local endpoint for handheld bridges
 *     push_port = 5002
 *     push_key = <minted on first run, 48 hex>
 *     llrp_host =                 blank: no fixed reader
 *     llrp_port = 5084
 *     antennas = 0                0 = all
 *
 *     [antenna_zones]
 *     1 = LOC-ZONE-A
 *
 *     [tuning]
 *     w1 = 0.1   w2 = 1.5   window_seconds = 3   hysteresis_windows = 3
 *     hysteresis_margin = 0.15   lost_after_seconds = 30   min_confidence_points = 10
 */
import { randomBytes } from "node:crypto";
import { DEFAULT_RFID_TUNING, type RfidTuning } from "../../../ledger/core/rfid.ts";
import type { RfidSettings } from "../../../ledger/service/types.ts";
import { DEFAULT_LLRP_PORT } from "../llrp/client.ts";
import type { ConfigFile } from "../config.ts";
import { DEFAULT_PUSH_PORT, DEFAULT_READER_ID, type ReaderHubConfig } from "./hub.ts";

/** Bytes of entropy in a push key. */
const PUSH_KEY_BYTES = 24;

/** config.ini key -> RfidTuning field. */
const TUNING_KEYS: Readonly<Record<string, keyof RfidTuning>> = Object.freeze({
  w1: "w1",
  w2: "w2",
  window_seconds: "windowSeconds",
  hysteresis_windows: "hysteresisWindows",
  hysteresis_margin: "hysteresisMargin",
  lost_after_seconds: "lostAfterSeconds",
  min_confidence_points: "minConfidencePoints",
  confidence_full_scale_points: "confidenceFullScalePoints",
});

/** The reference's install: four antennas, the four zones (config.ini.example). */
const DEFAULT_ZONES: Readonly<Record<string, string>> = Object.freeze({
  "1": "LOC-ZONE-A", "2": "LOC-ZONE-B", "3": "LOC-ZONE-C", "4": "LOC-ZONE-D",
});

export function loadRfidSettings(config: ConfigFile): RfidSettings {
  const zones = config.entries("antenna_zones");
  const tuning: RfidTuning = { ...DEFAULT_RFID_TUNING };
  for (const [key, field] of Object.entries(TUNING_KEYS)) {
    const raw = config.getIn("tuning", key);
    const v = Number(raw);
    if (raw !== "" && Number.isFinite(v)) tuning[field] = v;
  }
  return { antennaMap: Object.keys(zones).length ? zones : { ...DEFAULT_ZONES }, tuning };
}

export function saveRfidSettings(config: ConfigFile, settings: RfidSettings): void {
  config.replaceSection("antenna_zones", settings.antennaMap);
  config.setIn("tuning", Object.fromEntries(
    Object.entries(TUNING_KEYS).map(([key, field]) => [key, String(settings.tuning[field])]),
  ));
}

/** The install's push key, minted on first use and kept in config.ini. */
export function pushKey(config: ConfigFile): string {
  const existing = config.getIn("reader", "push_key");
  if (existing) return existing;
  const key = randomBytes(PUSH_KEY_BYTES).toString("hex");
  config.setIn("reader", { push_key: key });
  return key;
}

function antennas(raw: string): number[] {
  return raw.split(",").map((a) => Number(a.trim())).filter((a) => Number.isInteger(a) && a >= 0);
}

export function hubConfig(config: ConfigFile, dataDir: string): ReaderHubConfig {
  const port = Number(config.getIn("reader", "push_port"));
  const llrpPort = Number(config.getIn("reader", "llrp_port"));
  return {
    deviceId: config.get("device_id"),
    dataDir,
    readerId: config.getIn("reader", "reader_id") || DEFAULT_READER_ID,
    settings: loadRfidSettings(config),
    push: {
      enabled: config.getIn("reader", "push_enabled").toLowerCase() === "true",
      port: Number.isInteger(port) && port > 0 ? port : DEFAULT_PUSH_PORT,
      key: pushKey(config),
    },
    llrp: {
      host: config.getIn("reader", "llrp_host"),
      port: Number.isInteger(llrpPort) && llrpPort > 0 ? llrpPort : DEFAULT_LLRP_PORT,
      antennas: antennas(config.getIn("reader", "antennas") || "0"),
    },
  };
}
