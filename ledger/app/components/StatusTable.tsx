import type { ReactNode } from "react";
import { AlertOctagon, CircleHelp, LogOut, Package, PackageCheck, PackagePlus } from "lucide-react";
import {
  Badge, Button, Card, EmptyState, Page, PageHeader, SectionTitle, SkeletonCard, StatCard,
  TBody, TD, TH, THead, TR, Table,
} from "@sear/ui";
import type { EventRow, StatusView, StockBalance } from "../../service/types.ts";

/**
 * The derived status view -- "where is everything right now" -- laid out as
 * the cloud Dashboard: KPI tiles, then the table, then recent activity.
 *
 * Rendering only. The rows arrive already computed by ledger/core; this file
 * contains no status rules, no ordering, and no resolution logic. The tiles
 * are counts of what the service returned, nothing more.
 */
const CONFIDENCE_VARIANT = {
  high: "success",
  medium: "info",
  low: "warning",
  disputed: "danger",
} as const;

/**
 * `status` is the contract code (on-shelf-X, checked-out-by-N, in-zone-Y,
 * conflict, unknown); its kind is the part before the place or the person.
 */
function statusKind(status: string): string {
  if (status.startsWith("on-shelf-")) return "on-shelf";
  if (status.startsWith("checked-out-by-")) return "checked-out";
  if (status.startsWith("in-zone-")) return "in-zone";
  return status;
}

const STATUS_DOT: Record<string, string> = {
  "on-shelf": "var(--accent-success-text)",
  "checked-out": "var(--accent-2)",
  "in-zone": "var(--accent-cyan)",
  conflict: "var(--accent-danger-text)",
};

export function StatusTable({
  status, events, onGoToItems, onOpenItem, switcher, firstRun,
}: {
  status: StatusView | null; events: EventRow[]; onGoToItems: () => void;
  onOpenItem: (itemId: string) => void;
  /** Item status / Movement: the Status tab's two views. */
  switcher: ReactNode;
  /** Shown instead of the plain empty state where the lab's inventory can come from the cloud. */
  firstRun?: ReactNode;
}) {
  if (!status) {
    return <Page><SkeletonCard rows={5} /></Page>;
  }

  const count = (kind: string) => status.rows.filter((r) => statusKind(r.status) === kind).length;
  const generated = new Date(status.generatedAtMs).toLocaleTimeString();
  const recent = events.slice(-5).reverse();

  return (
    <Page>
      <PageHeader
        eyebrow={`Derived from the ledgers · ${generated}`}
        title="Status"
        subtitle="Never stored: recomputed from every row each time it is shown."
      />
      {switcher}

      {/* A new device: the one useful thing is to load the lab's items, so it
          comes first, where a phone shows it without scrolling past zeros. */}
      {status.rows.length === 0 && firstRun ? <Card>{firstRun}</Card> : (
        <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-5 gap-3">
          <StatCard title="Items tracked" value={status.rows.length} icon={Package} tone="blue" />
          <StatCard title="On a shelf" value={count("on-shelf")} icon={PackageCheck} tone="green" />
          <StatCard title="Checked out" value={count("checked-out")} icon={LogOut} tone="orange" />
          <StatCard title="Conflicts" value={status.conflicts.length} icon={AlertOctagon} tone="red"
                    subtitle="resolved on the Sync tab" />
          <StatCard title="Unknown scans" value={status.unknownScans.length} icon={CircleHelp} tone="violet"
                    subtitle="recorded, never dropped" />
        </div>
      )}

      {status.rows.length === 0 ? (
        firstRun ? null : (
          <Card>
            <EmptyState
              icon={<PackagePlus size={40} aria-hidden="true" />}
              title="No items registered yet."
              description="Add one on the Items tab, or import the lab catalog sheet."
              action={<Button size="touch" onClick={onGoToItems}>Go to Items</Button>}
            />
          </Card>
        )
      ) : (
        <Table stack caption="Derived status of every item">
          <THead>
            <TH>Item</TH><TH>Description</TH><TH>Status</TH><TH>Code</TH><TH>On hand</TH>
            <TH>Confidence</TH><TH>Source</TH><TH>Last seen</TH><TH>By</TH>
          </THead>
          <TBody>
            {status.rows.map((r) => (
              <TR key={r.item_id} tone={r.status === "conflict" ? "danger" : undefined}>
                <TD label="Item" mono className="md:whitespace-nowrap">
                  <button type="button" onClick={() => onOpenItem(r.item_id)} aria-label={`Open ${r.item_id}`}
                          className="ui-focus rounded-lg font-mono text-xs underline underline-offset-4"
                          style={{ minHeight: 44, color: "var(--accent-text)" }}>
                    {r.item_id}
                  </button>
                </TD>
                <TD label="Description">{r.description || <Dash />}</TD>
                <TD label="Status" className="md:whitespace-nowrap">
                  <span className="inline-flex items-center gap-2">
                    <span
                      aria-hidden="true"
                      className="inline-block w-2 h-2 rounded-full shrink-0"
                      style={{ background: STATUS_DOT[statusKind(r.status)] ?? "var(--text-muted)" }}
                    />
                    {r.status_label}
                  </span>
                </TD>
                <TD label="Code" mono className="md:whitespace-nowrap">{r.status}</TD>
                <TD label="On hand">
                  <OnHand balance={status.stock[r.item_id]} />
                </TD>
                <TD label="Confidence">
                  {/* No event, no confidence: a never-seen item says nothing, not "low". */}
                  {r.last_event_id && r.confidence
                    ? <Badge variant={CONFIDENCE_VARIANT[r.confidence]}>{r.confidence}</Badge>
                    : <Dash />}
                  {r.rfid_confidence !== null && (
                    <span className="ml-1 text-xs" style={{ color: "var(--text-secondary)" }}>
                      {r.rfid_confidence.toFixed(2)}
                    </span>
                  )}
                </TD>
                <TD label="Source">{r.source || <Dash />}</TD>
                <TD label="Last seen" mono className="md:whitespace-nowrap">{r.last_seen_utc || <Dash text="never" />}</TD>
                <TD label="By">{r.last_user || <Dash />}</TD>
              </TR>
            ))}
          </TBody>
        </Table>
      )}

      <Card className="p-4 sm:p-5 space-y-3">
        <SectionTitle>Recent activity</SectionTitle>
        {recent.length === 0 ? (
          <p className="text-sm" style={{ color: "var(--text-secondary)" }}>No scans yet.</p>
        ) : (
          <ul className="divide-y" style={{ borderColor: "var(--border-subtle)" }}>
            {recent.map((e) => (
              <li key={e.event_id} className="flex items-center justify-between gap-3 py-2 text-sm">
                <span className="min-w-0 truncate" style={{ color: "var(--text-primary)" }}>
                  <span className="font-mono">{e.value}</span>
                  <span style={{ color: "var(--text-secondary)" }}> · {e.event_type} · {e.user}</span>
                </span>
                <span className="font-mono text-xs shrink-0" style={{ color: "var(--text-secondary)" }}>
                  {e.datetime_utc.replace("T", " ").replace("Z", "")}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </Page>
  );
}

/**
 * The cloud's count per shelf, beside (never instead of) the derived status.
 * No stock row means the count is unknown, which is said as such, not as zero.
 */
export function OnHand({ balance }: { balance: StockBalance | undefined }) {
  if (!balance) return <Dash text="not counted" />;
  if (balance.onHand.length === 0) {
    return <span data-testid="on-hand" style={{ color: "var(--text-secondary)" }}>none in stock</span>;
  }
  return (
    <span data-testid="on-hand" className="inline-flex flex-wrap gap-1"
          title={`as the cloud app recorded it, ${balance.datetime_utc}`}>
      {balance.onHand.map((s) => (
        <span key={s.location} className="font-mono text-xs rounded px-1.5 py-0.5"
              style={{ background: "var(--bg-hover)", border: "1px solid var(--border-subtle)", color: "var(--text-primary)" }}>
          {s.quantity} × {s.location}
        </span>
      ))}
    </span>
  );
}

function Dash({ text = "—" }: { text?: string }) {
  return <span style={{ color: "var(--text-secondary)" }}>{text}</span>;
}
