/**
 * Correction and confirmation rows (manual section 2.2 and 4; team
 * instructions section 3 and 4).
 *
 * Corrections are append-only rows, never file edits: "The admin overwrites
 * the derived status, not the ledger." They are applied LAST, whenever they
 * were written: a correction that syncs in with an earlier clock still applies.
 *
 *   void     takes its target out of consideration. A void may target another
 *            correction (or a confirmation), which undoes it. Later corrections
 *            decide earlier ones, so voids are read newest first: a void that is
 *            itself voided voids nothing.
 *   amend    replaces its target's location context. A location makes the
 *            target a placement; an empty one takes a placement back to a plain
 *            sighting. The latest amend of a target wins.
 *
 * Both follow the Python reference (status_algorithm.corrections and
 * _effective) row for row. One extension is ours, flagged for Jones (spec
 * section 3.4): semicolon-separated `set_location`, `set_command` and
 * `set_value` keys in an amend's notes. `set_location` overrides
 * location_context; `set_command` replaces the command after the location rule
 * has run; `set_value` re-points the scan at another identifier.
 */
import type { EventRow } from "./schema.ts";
import { normalizeEventRow, sortEvents } from "./normalize.ts";

export interface Amendment {
  /** The amend row itself. */
  row: EventRow;
  /** Replacement location context (may be "" -- that un-places the target). */
  location: string;
  command?: string;
  value?: string;
  by: string;
}

export interface CorrectionWarning {
  event_id: string;
  message: string;
}

export interface Corrections {
  voided: Set<string>;
  amendments: Map<string, Amendment>;
  /** Target event_id -> the (unvoided) confirmation row naming it. Latest wins. */
  confirmations: Map<string, EventRow>;
  warnings: CorrectionWarning[];
  /**
   * The row as the replay should read it: amend first, otherwise a
   * confirmation. Voiding is the caller's job.
   */
  apply(row: EventRow): EventRow;
}

const RECOGNISED_KEYS = new Set(["set_command", "set_value", "set_location"]);

function parseNotesKeys(
  notes: string,
  eventId: string,
  warnings: CorrectionWarning[],
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (notes ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;                          // free prose, not a directive
    const key = part.slice(0, eq).trim().toLowerCase();
    const value = part.slice(eq + 1).trim();
    if (!key) continue;
    if (!key.startsWith("set_")) continue;            // e.g. reason=..., ignore quietly
    if (!RECOGNISED_KEYS.has(key)) {
      warnings.push({ event_id: eventId, message: `unrecognised amend key '${key}'` });
      continue;
    }
    out[key] = value;
  }
  return out;
}

export function buildCorrections(events: readonly EventRow[]): Corrections {
  const warnings: CorrectionWarning[] = [];
  const ordered = sortEvents(events.map(normalizeEventRow));
  const corr = ordered.filter((r) => r.event_type === "correction");

  // Newest first: a correction already voided by a later one voids nothing.
  const voided = new Set<string>();
  for (let i = corr.length - 1; i >= 0; i--) {
    const c = corr[i];
    if (voided.has(c.event_id)) continue;
    if (c.command_context === "void") {
      if (!c.value) {
        warnings.push({ event_id: c.event_id, message: "correction has no target event_id" });
        continue;
      }
      voided.add(c.value);
    }
  }

  const amendments = new Map<string, Amendment>();
  for (const c of corr) {
    if (voided.has(c.event_id)) continue;
    const verb = c.command_context;
    if (verb === "void") continue;
    if (verb !== "amend") {
      warnings.push({
        event_id: c.event_id,
        message: `unknown correction verb '${verb}' (expected void or amend)`,
      });
      continue;
    }
    if (!c.value) {
      warnings.push({ event_id: c.event_id, message: "correction has no target event_id" });
      continue;
    }
    const keys = parseNotesKeys(c.notes, c.event_id, warnings);
    const amendment: Amendment = {
      row: c,
      location: (keys["set_location"] ?? c.location_context).trim().toUpperCase(),
      by: c.user || "admin",
    };
    if (keys["set_command"]) amendment.command = keys["set_command"].toLowerCase();
    if (keys["set_value"]) amendment.value = keys["set_value"].toUpperCase();
    amendments.set(c.value, amendment);
  }

  const confirmations = new Map<string, EventRow>();
  for (const e of ordered) {
    if (e.event_type === "confirmation" && e.value && !voided.has(e.event_id)) {
      confirmations.set(e.value, e);
    }
  }

  function apply(row: EventRow): EventRow {
    const a = amendments.get(row.event_id);
    const c = confirmations.get(row.event_id);
    if (!a && !c) return row;
    const out = { ...row };
    const cmd = out.command_context;
    if (a) {
      out.location_context = a.location;
      if (a.location && (cmd === "" || cmd === "place")) out.command_context = "place";
      else if (!a.location && cmd === "place") out.command_context = "";
      if (a.command !== undefined) out.command_context = a.command;
      if (a.value !== undefined) out.value = a.value;
      return out;
    }
    // A confirmation never overrides a context the scan already had. It can
    // say "checking out" or "returned", or supply the place an unpaired scan
    // was missing.
    if (!out.location_context && !cmd && c) {
      const ccmd = c.command_context;
      if (ccmd === "checkout" || ccmd === "return") out.command_context = ccmd;
      else if (c.location_context) {
        out.location_context = c.location_context;
        out.command_context = "place";
      }
    }
    return out;
  }

  return { voided, amendments, confirmations, warnings, apply };
}
