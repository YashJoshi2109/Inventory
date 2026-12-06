/**
 * Every time budget the ledger e2e suite uses, in one place.
 *
 * Two kinds of number live here and must not be confused:
 *
 *   requirements  what a person waits for (the Doherty threshold). Measured
 *                 inside the page and never scaled for a slow runner: a slow
 *                 machine is exactly where the requirement has to hold.
 *   allowances    how long the harness waits for the machine to do its own
 *                 work: start a host, settle a screen, run axe. These scale
 *                 with the runner, so a slow VM is given time and a stall
 *                 still fails with the name of the step that stalled.
 *
 * The scale is measured, not guessed: on the hosted windows-latest runners
 * the same axe tests took 37-49 s against 13-26 s on ubuntu-latest (lab CI
 * runs 47654707904 and 47646052605). E2E_RUNNER_FACTOR overrides it, e.g. to
 * rehearse a slow runner locally.
 */
const override = Number(process.env.E2E_RUNNER_FACTOR);

export const RUNNER_FACTOR = Number.isFinite(override) && override > 0 ? override
  : process.env.CI && process.platform === "win32" ? 3
  : 1;

const allow = (ms: number) => Math.round(ms * RUNNER_FACTOR);

export const BUDGETS = {
  // -- requirements ------------------------------------------------------------
  /**
   * Doherty: from the scan's Enter to its first feedback on screen, painted.
   * That feedback is "Recording…" (or the outcome, when it is painted first),
   * as ScanPanel documents: "the moment Enter is pressed the card switches
   * to 'Recording…', and the outcome replaces it when the service answers".
   */
  dohertyMs: 400,
  /**
   * From the scan's Enter to its outcome on screen, painted: the row is in
   * IndexedDB and in the CSV beside the program. The desktop suite holds a
   * wedge scan to the same 1 s ("places an item in under 1 s").
   */
  scanOutcomeMs: 1_000,

  // -- allowances --------------------------------------------------------------
  /** Playwright's per-test default. */
  testMs: allow(60_000),
  /** One click, fill or expect. */
  actionMs: allow(15_000),
  navigationMs: allow(20_000),
  /** page.goto() to <html data-app-ready="ready">: boot, IndexedDB, the host probe. */
  appReadyMs: allow(15_000),
  /** Fonts loaded and finite animations finished, before colours are measured. */
  settleMs: allow(10_000),
  /** One axe audit of one screen (about 0.2-0.4 s on a developer laptop). */
  axeAuditMs: allow(10_000),
} as const;
