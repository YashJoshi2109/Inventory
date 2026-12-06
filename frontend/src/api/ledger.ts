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
