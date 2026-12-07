/**
 * The two-way sync switch, as words and rules the navbar control and the
 * Ledger page share. Pure, so it is unit tested without a browser.
 */
import type { IngestMode, IngestState, Review, ReviewKind } from "@/api/ledger";

export const MODES: readonly IngestMode[] = ["off", "dry_run", "on"];

export const MODE_LABEL: Record<IngestMode, string> = {
  off: "Off",
  dry_run: "Dry run",
  on: "On",
};

/** What each position does, in one sentence, for the control's description. */
export const MODE_MEANING: Record<IngestMode, string> = {
  off: "Phone and desktop scans are shown on the Ledger page but never change cloud stock.",
  dry_run: "Scans are checked against cloud stock and reported on the Ledger page; nothing changes.",
  on: "Phone and desktop scans change cloud stock. Conflicts wait on the Ledger page for review.",
};

export const CONFIRM_ON = "Phone and desktop scans will change cloud stock";

/** Only turning it on asks first: it is the one position that writes to stock. */
export function needsConfirmation(from: IngestMode, to: IngestMode): boolean {
  return to === "on" && from !== "on";
}

/** The toast after a change, naming the position as the control does. */
export function changedMessage(mode: IngestMode): string {
  if (mode === "on") return "Two-way sync is on: the next phone or desktop sync applies its scans";
  if (mode === "dry_run") return "Two-way sync is in dry run: the next sync reports what it would change";
  return "Two-way sync is off: scans no longer change cloud stock";
}

/** Arrow-key movement in the radio group, wrapping like a native radio group. */
export function stepMode(current: IngestMode, key: string): IngestMode | null {
  const i = MODES.indexOf(current);
  if (key === "ArrowRight" || key === "ArrowDown") return MODES[(i + 1) % MODES.length];
  if (key === "ArrowLeft" || key === "ArrowUp") return MODES[(i - 1 + MODES.length) % MODES.length];
  if (key === "Home") return MODES[0];
  if (key === "End") return MODES[MODES.length - 1];
  return null;
}

/** "just now", "4 min ago", "3 h ago", "2 days ago", or "never". */
export function sinceLabel(iso: string | null, nowMs: number): string {
  if (!iso) return "never";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "never";
  const s = Math.max(0, Math.round((nowMs - t) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)} h ago`;
  const d = Math.floor(s / 86_400);
  return `${d} day${d === 1 ? "" : "s"} ago`;
}

/** The status line under the control. */
export function statusLine(state: IngestState, nowMs: number): string {
  if (state.forced_off) return "Held off by the deployment (LEDGER_INGEST_ENABLED=force-off)";
  const last = state.mode === "dry_run" ? state.last_dry_run?.finished_at ?? null : state.last_ingest_at;
  const verb = state.mode === "dry_run" ? "Last dry run" : "Last applied";
  const review = state.open_reviews ? ` · ${state.open_reviews} to review` : "";
  return `${verb} ${sinceLabel(last, nowMs)}${review}`;
}

export const REVIEW_TITLE: Record<ReviewKind, string> = {
  conflict: "Two devices disagree",
  unknown_item: "Item not in the cloud",
  unknown_location: "Shelf not in the cloud",
  ambiguous_shelf: "Which shelf is not known",
  insufficient_stock: "Not enough stock",
  no_shelf: "No shelf to return to",
  count_mismatch: "Counted where the cloud has none",
  missing: "Counted missing",
  retired_item: "Item retired in the cloud",
  id_collision: "Item id used twice",
  possible_duplicate: "Maybe the same item",
  foreign_item: "A device changing a cloud item",
  future_dated: "Dated in the future",
  malformed: "Row could not be read",
  unsupported: "Needs a person",
  reversal_blocked: "Cannot be undone",
};

/** What a person can do with a review, in the order the buttons appear. */
export function reviewActions(r: Pick<Review, "kind">): ("keep" | "retry" | "dismiss" | "void")[] {
  if (r.kind === "conflict") return ["keep", "void"];
  return ["retry", "dismiss", "void"];
}
