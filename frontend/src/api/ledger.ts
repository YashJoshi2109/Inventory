/**
 * The offline ledger, as the cloud sees it (backend /api/v1/ledger).
 *
 * Read-only for inventory: what phones and lab laptops recorded, matched to
 * cloud items. Nothing here changes stock. The one write is the lab's ruling
 * on which printed ledger label a cloud shelf is (admins only).
 */
import { apiClient } from "./client";

export interface LedgerActivityRow {
  cursor: number;
  device_id: string;
  received_at: string;
  event_id: string;
  user: string;
  datetime_utc: string;
  event_type: string;
  value: string;
  location_context: string;
  location_label: string | null;
  command_context: string;
  notes: string;
  item: { id: number; sku: string; name: string; ledger_item_id: string } | null;
}

export interface LedgerActivity {
  cloud_device_id: string;
  rows: LedgerActivityRow[];
  next_before: number | null;
  latest_whereabouts?: LedgerActivityRow | null;
}

export interface CloudLocation {
  location_id: number;
  code: string;
  name: string;
  area: string | null;
  printed_labels: string[];
  default_code: string;
  ledger_code: string | null;
  publishes_as: string;
}

export const ledgerApi = {
  activity: (params: { item_id?: number; before?: number; limit?: number } = {}) =>
    apiClient.get<LedgerActivity>("/ledger/activity", { params }).then((r) => r.data),

  locations: () =>
    apiClient.get<{ locations: CloudLocation[]; unmapped: number }>("/ledger/cloud/locations").then((r) => r.data),

  mapLocation: (locationId: number, ledgerCode: string | null) =>
    apiClient.put<CloudLocation>(`/ledger/cloud/locations/${locationId}`, { ledger_code: ledgerCode })
      .then((r) => r.data),
};

/** What a ledger row says happened, in words. */
export function describeLedgerRow(r: LedgerActivityRow): string {
  const place = r.location_label ? `${r.location_label} (${r.location_context})` : r.location_context;
  switch (r.command_context) {
    case "place": return place ? `Placed on ${place}` : "Placed";
    case "count": return place ? `Counted on ${place}` : "Counted";
    case "checkout": return `Checked out by ${r.user || "someone"}`;
    case "return": return "Returned, not yet shelved";
    case "missing": return place ? `Not found on ${place} during a count` : "Not found during a count";
  }
  if (r.event_type === "location") return place ? `Scanned the shelf ${place}` : "Scanned a shelf";
  if (r.event_type === "command") return `Station command ${r.value}`;
  if (r.event_type === "correction") return `Correction (${r.command_context || "void"}) of ${r.value}`;
  if (r.event_type === "confirmation") return `Confirmed ${r.value}`;
  if (r.event_type === "observation") return place ? `Seen by an RFID reader in ${place}` : "Seen by an RFID reader";
  return "Scanned, no shelf given";
}

// -- two-way sync (backend app/api/v1/ledger_sync.py) ------------------------------------

export type IngestMode = "off" | "dry_run" | "on";

export interface IngestReport {
  dry_run: boolean;
  started_at: string;
  finished_at: string;
  rows_seen: number;
  rows_total: number;
  applied: number;
  noop: number;
  held: number;
  skipped: number;
  reversed: number;
  voided: number;
  waiting: number;
  items_created: number;
  items_revised: number;
  reviews_opened: number;
  retried: number;
  cursor: number;
  errors: string[];
  changes: string[];
}

export interface IngestState {
  enabled: boolean;
  mode: IngestMode;
  forced_off: boolean;
  env_default: string;
  changed_by: string | null;
  changed_at: string | null;
  last_ingest_at: string | null;
  last_run: IngestReport | null;
  last_dry_run: IngestReport | null;
  open_reviews: number;
  held_rows: number;
  /** False until two-way sync is first switched on. */
  started: boolean;
  /** Device rows recorded before that, which the first switch-on may include. */
  history_rows: number;
}

export type ReviewKind =
  | "conflict" | "unknown_item" | "unknown_location" | "ambiguous_shelf" | "insufficient_stock"
  | "no_shelf" | "count_mismatch" | "missing" | "retired_item" | "id_collision" | "possible_duplicate" | "foreign_item" | "future_dated"
  | "malformed" | "unsupported" | "reversal_blocked";

export interface ReviewEvent {
  event_id: string;
  device_id: string;
  user: string;
  datetime_utc: string;
  event_type: string;
  value: string;
  location_context: string;
  command_context: string;
}

export interface Review {
  id: number;
  kind: ReviewKind;
  status: "open" | "resolved" | "dismissed";
  detail: string;
  created_at: string;
  resolved_at: string | null;
  resolution: Record<string, unknown> | null;
  item: { id: number; sku: string | null; name: string | null } | null;
  events: ReviewEvent[];
}

export interface ResyncDifference {
  item_id: string;
  sku: string;
  field: string;
  cloud: string;
  ledger: string;
}

export interface ResyncCheck {
  cloud_device_id: string;
  checked_at: string;
  real_items: number;
  ledger_items: number;
  differences_total: number;
  differences: ResyncDifference[];
  ledger_only_items: string[];
  outbox_pending: number;
  outbox_stuck: number;
  in_sync: boolean;
}

export interface Whereabouts {
  whereabouts: {
    status: "on-shelf" | "checked-out" | "returned" | "missing";
    location: string;
    location_label: string | null;
    user: string;
    device_id: string;
    event_id: string;
    datetime_utc: string;
    from_cloud: boolean;
  } | null;
  conflict: boolean;
  ledger_on_hand: Record<string, string> | null;
}

export const syncApi = {
  ingestState: () => apiClient.get<IngestState>("/ledger/cloud/ingest").then((r) => r.data),
  setIngestMode: (mode: IngestMode, includeHistory = false) =>
    apiClient.put<IngestState>("/ledger/cloud/ingest", { mode, include_history: includeHistory })
      .then((r) => r.data),
  runIngest: (dryRun: boolean) =>
    apiClient.post<IngestReport>("/ledger/cloud/ingest/run", { dry_run: dryRun }).then((r) => r.data),
  reviews: (status: Review["status"] = "open") =>
    apiClient.get<{ reviews: Review[] }>("/ledger/cloud/review", { params: { status } }).then((r) => r.data.reviews),
  resolve: (id: number, keepEventId: string) =>
    apiClient.post<{ voids: string[] }>(`/ledger/cloud/review/${id}/resolve`, { keep_event_id: keepEventId })
      .then((r) => r.data),
  retry: (id: number) => apiClient.post<{ report: IngestReport }>(`/ledger/cloud/review/${id}/retry`).then((r) => r.data),
  dismiss: (id: number, voidOnDevices: boolean) =>
    apiClient.post<{ voids: string[] }>(`/ledger/cloud/review/${id}/dismiss`, { void: voidOnDevices })
      .then((r) => r.data),
  resyncCheck: () => apiClient.get<ResyncCheck>("/ledger/cloud/resync-check").then((r) => r.data),
  whereabouts: (itemIds: number[]) =>
    apiClient.get<{ items: Record<string, Whereabouts> }>("/ledger/whereabouts", {
      params: { item_ids: itemIds.join(",") },
    }).then((r) => r.data.items),
};

/** The server's reason for a refusal, or a fallback. */
export function apiDetail(e: unknown, fallback: string): string {
  const detail = (e as { response?: { data?: { detail?: unknown } } }).response?.data?.detail;
  return typeof detail === "string" ? detail : fallback;
}
