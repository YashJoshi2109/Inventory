import { useQuery } from "@tanstack/react-query";
import { syncApi, type Whereabouts } from "@/api/ledger";
import { sinceLabel } from "@/lib/twoWaySync";

const REFRESH_MS = 30_000;

/** Ledger whereabouts for a page of items, in one request. Empty while loading or on error. */
export function useWhereabouts(itemIds: number[]): Record<string, Whereabouts> {
  const ids = [...itemIds].sort((a, b) => a - b);
  const { data } = useQuery({
    queryKey: ["ledger-whereabouts", ids],
    queryFn: () => syncApi.whereabouts(ids),
    enabled: ids.length > 0,
    refetchInterval: REFRESH_MS,
    retry: false,
  });
  return data ?? {};
}

/** Where the ledger last put the item, in words. */
export function whereaboutsText(w: Whereabouts | undefined): string {
  if (!w) return "";
  if (w.conflict) return "Conflict: needs review";
  const at = w.whereabouts;
  if (!at) return "Not scanned yet";
  const place = at.location_label ? `${at.location_label}` : at.location;
  switch (at.status) {
    case "on-shelf": return `On ${place}`;
    case "checked-out": return `Checked out by ${at.user || "someone"}`;
    case "returned": return "Returned, not yet shelved";
    case "missing": return `Not found on ${place}`;
  }
}

/**
 * The ledger's latest whereabouts claim beside the cloud's stock: one short
 * line, with who and when on hover and for screen readers. It is the newest
 * claim across phones, computers and the cloud, not the full status blend each
 * device derives; an open conflict on the review list is shown as one.
 */
export function LedgerWhereabouts({ w, compact = false }: { w: Whereabouts | undefined; compact?: boolean }) {
  if (!w) return <span style={{ color: "var(--text-muted)" }}>—</span>;
  const at = w.whereabouts;
  const who = at ? `${at.from_cloud ? "the cloud app" : at.device_id}${at.user ? `, ${at.user}` : ""}` : "";
  const when = at ? sinceLabel(at.datetime_utc, Date.now()) : "";
  const color = w.conflict ? "var(--accent-danger-text)" : at ? "var(--text-primary)" : "var(--text-muted)";
  return (
    <span className="inline-flex flex-col leading-tight" data-testid="ledger-whereabouts"
          title={at ? `Recorded by ${who}, ${when} (${at.event_id})` : undefined}>
      <span className="text-sm" style={{ color }}>{whereaboutsText(w)}</span>
      {at && !compact && (
        <span className="text-xs" style={{ color: "var(--text-muted)" }}>{who}, {when}</span>
      )}
    </span>
  );
}
