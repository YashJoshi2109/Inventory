import { describe, expect, it } from "vitest";
import type { IngestState } from "@/api/ledger";
import {
  changedMessage, MODES, needsConfirmation, reviewActions, sinceLabel, statusLine, stepMode,
} from "../twoWaySync";

const NOW = Date.parse("2026-12-06T12:00:00Z");

function state(over: Partial<IngestState> = {}): IngestState {
  return {
    enabled: false, mode: "off", forced_off: false, env_default: "false", changed_by: null, changed_at: null,
    last_ingest_at: null, last_run: null, last_dry_run: null, open_reviews: 0, held_rows: 0, started: true,
    history_rows: 0, ...over,
  };
}

describe("the two-way sync switch", () => {
  it("asks only before turning stock writes on", () => {
    expect(needsConfirmation("off", "on")).toBe(true);
    expect(needsConfirmation("dry_run", "on")).toBe(true);
    expect(needsConfirmation("on", "on")).toBe(false);
    expect(needsConfirmation("on", "off")).toBe(false);
    expect(needsConfirmation("off", "dry_run")).toBe(false);
  });

  it("moves with the arrow keys and wraps, like a native radio group", () => {
    expect(stepMode("off", "ArrowRight")).toBe("dry_run");
    expect(stepMode("on", "ArrowRight")).toBe("off");
    expect(stepMode("off", "ArrowLeft")).toBe("on");
    expect(stepMode("dry_run", "ArrowUp")).toBe("off");
    expect(stepMode("dry_run", "End")).toBe("on");
    expect(stepMode("on", "Home")).toBe("off");
    expect(stepMode("on", "Enter")).toBeNull();
    expect(MODES).toEqual(["off", "dry_run", "on"]);
  });

  it("names each position the same way in its toast", () => {
    expect(changedMessage("on")).toMatch(/^Two-way sync is on/);
    expect(changedMessage("dry_run")).toMatch(/dry run/);
    expect(changedMessage("off")).toMatch(/off/);
  });

  it("says when it last ran, honestly", () => {
    expect(sinceLabel(null, NOW)).toBe("never");
    expect(sinceLabel("not a date", NOW)).toBe("never");
    expect(sinceLabel("2026-12-06T11:59:30Z", NOW)).toBe("just now");
    expect(sinceLabel("2026-12-06T11:56:00Z", NOW)).toBe("4 min ago");
    expect(sinceLabel("2026-12-06T09:00:00Z", NOW)).toBe("3 h ago");
    expect(sinceLabel("2026-12-05T11:00:00Z", NOW)).toBe("1 day ago");
    expect(statusLine(state(), NOW)).toBe("Last applied never");
    expect(statusLine(state({ mode: "on", last_ingest_at: "2026-12-06T11:56:00Z", open_reviews: 2 }), NOW))
      .toBe("Last applied 4 min ago · 2 to review");
    expect(statusLine(state({ forced_off: true }), NOW)).toMatch(/force-off/);
  });

  it("offers keep-one-side for a conflict and retry for anything else", () => {
    expect(reviewActions({ kind: "conflict" })).toEqual(["keep", "void"]);
    expect(reviewActions({ kind: "unknown_location" })).toEqual(["retry", "dismiss", "void"]);
  });
});
