/**
 * The storage boundary.
 *
 * LedgerService is constructed with a LedgerStore and never learns which
 * implementation it holds. Gate 2 ships DexieLedgerStore (IndexedDB) and
 * MemoryLedgerStore (tests); Gate 3 adds CloudLedgerStore behind this same
 * interface without moving any business logic.
 *
 * A store persists rows and allocates sequence numbers. It does NOT compute
 * status, resolve identifiers, parse GS1, or arbitrate merges — those live in
 * ledger/core and are the same code in every mode.
 */
import type { EventRow, ItemAction, ItemRow } from "../core/schema.ts";

export interface StoreMeta {
  kind: "local" | "cloud";
  deviceId: string;
  schemaVersion: number;
  statusAlgorithmVersion: number;
  programVersion: string;
  itemRowCount: number;
  eventRowCount: number;
}

/** An item row before the store assigns event_id / datetime_utc. */
export interface NewItem {
  item_id: string;
  action: ItemAction;
  description?: string;
  category?: string;
  gtin?: string;
  serial_number?: string;
  epc?: string;
  user: string;
}

/** An event row before the store assigns event_id / seq / device_id / datetime_utc. */
export interface NewEvent {
  event_type: string;
  value: string;
  user?: string;
  /**
   * When the event happened, if not now. An RFID observation happened at the
   * end of its window and an import at the file's own time; stamping them
   * with the moment they were written would let an old read outrank a newer
   * scan in the deterministic order (manual section 2.2).
   */
  datetime_utc?: string;
  location_context?: string;
  command_context?: string;
  reader_id?: string;
  antenna_id?: string;
  avg_rssi_dbm?: string;
  read_count?: string;
  window_start_utc?: string;
  window_end_utc?: string;
  confidence?: string;
  notes?: string;
}

/**
 * An input from a channel that delivers at least once (the desktop reader's
 * outbox). Recording its id in the transaction that writes its rows makes the
 * delivery exactly-once: an id at or below the recorded one is skipped.
 */
export interface Delivery {
  channel: string;
  id: number;
}

export interface ImportOutcome {
  itemsAdded: number;
  eventsAdded: number;
  duplicatesSkipped: number;
  /** event_ids that arrived carrying a different payload than the row we already hold. */
  collisions: string[];
}

export interface LedgerStore {
  readonly kind: "local" | "cloud";
  meta(): Promise<StoreMeta>;
  getItems(): Promise<ItemRow[]>;
  getEvents(): Promise<EventRow[]>;
  appendItem(input: NewItem): Promise<ItemRow>;
  /**
   * An item row and the events that explain it (a retire and its reason),
   * in one transaction: both or neither.
   */
  appendItemWithEvents(item: NewItem, events: readonly NewEvent[]): Promise<{ item: ItemRow; events: EventRow[] }>;
  /** One event. With `delivery`, the delivery is recorded in the same transaction. */
  appendEvent(input: NewEvent, delivery?: Delivery): Promise<EventRow>;
  /**
   * Several events in one transaction, with consecutive seq numbers in input
   * order. A batch import or a reader's observations land all or nothing.
   */
  appendEvents(inputs: readonly NewEvent[], delivery?: Delivery): Promise<EventRow[]>;
  /** Record a delivery that wrote no row (a handheld CMD-DONE that only showed a summary). */
  markDelivered(delivery: Delivery): Promise<void>;
  /** The highest delivery id recorded on this channel, or 0. */
  delivered(channel: string): Promise<number>;
  /**
   * Merge rows in from another source (CSV on disk, or later a cloud pull).
   * Exact duplicates are skipped. An event_id carrying a different payload is
   * reported as a collision and NOT written — deciding what it means is the
   * caller's job, via ledger/core.
   */
  importRows(rows: { items?: ItemRow[]; events?: EventRow[] }): Promise<ImportOutcome>;
  clear(): Promise<void>;
}
