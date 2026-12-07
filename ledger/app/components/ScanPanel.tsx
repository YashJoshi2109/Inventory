import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  AlertTriangle, CheckCircle2, CircleHelp, ClipboardCheck, Loader2, MapPin, Printer, QrCode, ScanLine, Sparkles, Undo2, XCircle,
} from "lucide-react";
import { Badge, Button, Card, Page, PageHeader, SectionTitle, cn } from "@sear/ui";
import type { LedgerService } from "../../service/ledgerService.ts";
import type { CountSummary, OpenCount, ScanOutcome } from "../../service/types.ts";
import { CameraScanner } from "./CameraScanner.tsx";
import { ScanGuide } from "./ScanGuide.tsx";
import { LoadFromCloudButton, type CloudLoad } from "./CloudFirstRun.tsx";

/** Per-device memory for the guide: a convenience, so storage may be missing. */
const GUIDE_KEY = "ledger-scan-guide";
const COACH_KEY = "ledger-scan-coach";
function readFlag(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}
function writeFlag(key: string, value: string): void {
  try { localStorage.setItem(key, value); } catch { /* private mode: forget on reload */ }
}

/**
 * The scan surface.
 *
 * A USB keyboard-wedge scanner types into a focused field and presses Enter --
 * zero drivers, works offline, and it is the primary input path per
 * TEAM_INSTRUCTIONS_INVENTORY section 2. So the box is focused by default and
 * takes focus back whenever nothing else holds it.
 *
 * Feedback is immediate (Doherty, < 400 ms): the moment Enter is pressed the
 * card switches to "Recording…", and the outcome replaces it when the service
 * answers. `data-scan-result` carries a per-scan sequence number so the e2e
 * suite can time that from inside the page.
 *
 * The Record button and the mode switch never move (Fitts): the outcome renders
 * below them, so a scan's result cannot push the next target around.
 *
 * This component classifies nothing and decides nothing: it hands the raw
 * string to LedgerService and renders what comes back.
 */
type Mode = "auto" | "checkout" | "return";

interface HistoryEntry { seq: number; raw: string; summary: string; tone: Tone }
type Tone = "success" | "warning" | "danger" | "primary";

export function ScanPanel({
  service, user, onChanged, ledgerEmpty, onOpenCodes, onPrint, cloudLoad,
}: {
  service: LedgerService;
  user: string;
  onChanged: () => void;
  /** No item and no event yet: a first run, which gets the coach mark. */
  ledgerEmpty: boolean;
  onOpenCodes: (view: "places" | "commands" | "codes") => void;
  onPrint: (kind: "shelves" | "items" | "commands") => void;
  /** Where the device syncs through the cloud: the lab's inventory is a sign-in away. */
  cloudLoad?: CloudLoad;
}) {
  const [guideOpen, setGuideOpen] = useState(() => readFlag(GUIDE_KEY) !== "hidden");
  const [coachDone, setCoachDone] = useState(() => readFlag(COACH_KEY) === "done");
  const guideHeading = useRef<HTMLHeadingElement>(null);
  const [focusGuide, setFocusGuide] = useState(false);
  useEffect(() => {
    if (!focusGuide || !guideOpen) return;
    setFocusGuide(false);
    guideHeading.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    guideHeading.current?.focus({ preventScroll: true });
  }, [focusGuide, guideOpen]);
  function showGuide() {
    setGuideOpen(true);
    writeFlag(GUIDE_KEY, "shown");
    setFocusGuide(true);
  }
  function hideGuide() {
    setGuideOpen(false);
    writeFlag(GUIDE_KEY, "hidden");
    inputRef.current?.focus();
  }
  function finishCoach() {
    setCoachDone(true);
    writeFlag(COACH_KEY, "done");
    inputRef.current?.focus();
  }
  const [value, setValue] = useState("");
  const [mode, setMode] = useState<Mode>("auto");
  const [last, setLast] = useState<ScanOutcome | null>(null);
  const [lastRaw, setLastRaw] = useState("");
  const [pending, setPending] = useState<string | null>(null);
  const [seq, setSeq] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [armed, setArmed] = useState<{ label: string; msRemaining: number } | null>(null);
  const [standing, setStanding] = useState<
    { command: string; locationLabel: string; secondsRemaining: number | null } | null>(null);
  const [confirmTo, setConfirmTo] = useState("");
  /** Counts a handheld opened and has not finished, so someone at the station can record them. */
  const [handheldCounts, setHandheldCounts] = useState<OpenCount[]>([]);
  /** A count is being written: its button stays disabled until it is. */
  const [committing, setCommitting] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const historyKey = useRef(0);
  const modeRef = useRef<Mode>(mode);
  modeRef.current = mode;

  // Keep the wedge target focused. A scanner that types into nothing is a
  // scan silently lost. Only reclaim focus when nothing else has it, so a
  // keyboard user can still Tab to the mode buttons and the confirm picker.
  // Not on a touch screen: there, focusing the box pops the on-screen keyboard
  // over the page every second, and a phone scans with its camera instead.
  useEffect(() => {
    if (window.matchMedia?.("(pointer: coarse)").matches) return;
    const focus = () => inputRef.current?.focus();
    focus();
    const t = setInterval(() => {
      const a = document.activeElement;
      if (!a || a === document.body || a.id === "main") focus();
    }, 1000);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    const t = setInterval(() => {
      const a = service.getArmed();
      setArmed(a ? { label: a.label, msRemaining: a.msRemaining } : null);
      const m = service.getMode();
      setStanding(m ? {
        command: m.command, locationLabel: m.locationLabel, secondsRemaining: m.secondsRemaining,
      } : null);
      setHandheldCounts(service.openCounts().filter((c) => c.station));
    }, 250);
    return () => clearInterval(t);
  }, [service]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const raw = value.trim();
    if (!raw) return;
    setValue("");
    await logScan(raw);
  }

  /** One scan, typed, wedged or from the camera: the same path for all three. */
  async function logScan(raw: string) {
    const mode = modeRef.current;
    setError(null);
    setPending(raw);
    try {
      const outcome = await service.scan(raw, { mode });
      setLast(outcome);
      setLastRaw(raw);
      historyKey.current += 1;
      const key = historyKey.current;
      setHistory((h) => [{ seq: key, raw, ...summarize(outcome) }, ...h].slice(0, 6));
      if (mode !== "auto") setMode("auto");   // one-shot, like the baseline
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPending(null);
      setSeq((s) => s + 1);
      inputRef.current?.focus();
    }
  }

  /** CMD-DONE showed the summary; this writes the missing rows and ends the count. */
  async function commitCount() {
    if (committing) return;
    setError(null);
    setCommitting(true);
    try {
      const summary = await service.commitCount();
      setLast(null);
      historyKey.current += 1;
      const key = historyKey.current;
      setHistory((h) => [{ seq: key, raw: "CMD-DONE", summary: `${summary.missing.length} marked missing`, tone: "primary" as Tone }, ...h].slice(0, 6));
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCommitting(false);
      inputRef.current?.focus();
    }
  }

  async function recordHandheldCount(station: string) {
    if (committing) return;
    setError(null);
    setCommitting(true);
    try {
      const summary = await service.commitCount(station);
      historyKey.current += 1;
      const key = historyKey.current;
      setHistory((h) => [{ seq: key, raw: `${station} count`, summary: `${summary.missing.length} marked missing`, tone: "primary" as Tone }, ...h].slice(0, 6));
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCommitting(false);
    }
  }

  async function finishCount() {
    const summary = await service.pendingCount();
    if (summary) setLast({ result: "count-summary", summary });
  }

  async function confirmPlace(eventId: string, location: string) {
    await service.confirm(eventId, { location, command: "place" });
    setLast(null);
    onChanged();
    inputRef.current?.focus();
  }

  function pickMode(m: Mode) {
    setMode(m);
    inputRef.current?.focus();
  }

  return (
    <Page>
      <PageHeader
        eyebrow={`Scan station · ${user}`}
        title="Scan"
        subtitle="Scan a shelf or place label, then the items. CMD- codes from the station sheet switch mode."
        actions={
          <Button size="touch" variant="secondary" onClick={showGuide} aria-expanded={guideOpen}
                  aria-controls="scan-guide" leftIcon={<CircleHelp size={16} aria-hidden="true" />}>
            What to scan
          </Button>
        }
      />

      <div className="grid grid-cols-1 xl:grid-cols-3 gap-4 items-start">
        <div className="xl:col-span-2 space-y-4">
          <Card className="p-4 sm:p-5 space-y-4">
            <form onSubmit={submit} className="flex gap-2 sm:gap-3">
              <div className="relative flex-1 min-w-0">
                <ScanLine
                  size={20}
                  aria-hidden="true"
                  className="absolute left-4 top-1/2 -translate-y-1/2 pointer-events-none"
                  style={{ color: "var(--accent)" }}
                />
                <input
                  ref={inputRef}
                  value={value}
                  onChange={(e) => setValue(e.target.value)}
                  placeholder="Scan a code"
                  aria-label="scan input"
                  aria-describedby="scan-hint"
                  autoComplete="off"
                  autoCapitalize="characters"
                  spellCheck={false}
                  enterKeyHint="send"
                  className="w-full font-mono text-base focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
                  style={{
                    height: 56,
                    paddingLeft: 48,
                    paddingRight: 14,
                    borderRadius: 14,
                    background: "var(--bg-input)",
                    border: "1px solid var(--border-card)",
                    color: "var(--text-primary)",
                  }}
                />
              </div>
              <Button
                type="submit"
                size="touch"
                className="shrink-0"
                style={{ height: 56, minWidth: 88 }}
                leftIcon={<QrCode size={18} aria-hidden="true" />}
                // Not "Log": the Event log tab is a different button, and two
                // controls a screen reader announces alike are one too many.
                aria-label="Record scan"
              >
                Record
              </Button>
            </form>

            <div className="flex flex-wrap items-center gap-2" role="group" aria-label="scan mode">
              <span className="text-xs font-semibold uppercase tracking-wide mr-1" style={{ color: "var(--text-secondary)" }}>
                Next scan
              </span>
              {(["auto", "checkout", "return"] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  aria-pressed={mode === m}
                  onClick={() => pickMode(m)}
                  className="ui-focus inline-flex items-center gap-1.5 px-4 rounded-xl text-sm font-semibold capitalize transition-all"
                  style={{
                    minHeight: 44,
                    background: mode === m ? "rgba(var(--accent-rgb), 0.12)" : "var(--bg-card)",
                    border: mode === m ? "1px solid var(--accent)" : "1px solid var(--border-card)",
                    color: mode === m ? "var(--accent-text)" : "var(--text-secondary)",
                  }}
                >
                  {m === "checkout" ? <Undo2 size={14} className="rotate-180" aria-hidden="true" />
                    : m === "return" ? <Undo2 size={14} aria-hidden="true" />
                    : <ScanLine size={14} aria-hidden="true" />}
                  {m}
                </button>
              ))}
            </div>

            <p id="scan-hint" className="text-xs" style={{ color: "var(--text-muted)" }}>
              The box stays focused for a USB scanner. Checkout and return apply to the next item only.
            </p>

            {ledgerEmpty && !coachDone && (
              // Below the controls, so it can go away without moving them (Fitts).
              <div className="coach-mark p-3 sm:p-4 space-y-3" role="note" aria-labelledby="coach-title" data-testid="coach-mark">
                <p id="coach-title" className="flex items-start gap-2 text-sm" style={{ color: "var(--text-primary)" }}>
                  <Sparkles size={16} aria-hidden="true" className="shrink-0 mt-0.5" style={{ color: "var(--accent)" }} />
                  {cloudLoad ? (
                    <span>
                      <strong>Nothing recorded yet.</strong> The lab's items and shelves are already in the cloud:
                      load them first. Then scan a shelf label (LOC-) and the items on that shelf.
                    </span>
                  ) : (
                    <span>
                      <strong>Nothing recorded yet.</strong> Start with a shelf label (LOC-), then scan the items on
                      that shelf. No labels on the shelves? Print them first.
                    </span>
                  )}
                </p>
                <div className="flex flex-wrap gap-2">
                  {cloudLoad && <LoadFromCloudButton {...cloudLoad} />}
                  <Button size="touch" variant={cloudLoad ? "secondary" : "primary"} onClick={showGuide}
                          leftIcon={<CircleHelp size={16} aria-hidden="true" />}>
                    Show me the codes
                  </Button>
                  <Button size="touch" variant="secondary" onClick={() => onPrint("shelves")}
                          leftIcon={<Printer size={16} aria-hidden="true" />}>
                    Print shelf labels
                  </Button>
                  <Button size="touch" variant="ghost" onClick={finishCoach}>Got it</Button>
                </div>
              </div>
            )}

            {__LEDGER_PWA__ && <CameraScanner onScan={(v) => void logScan(v)} />}
          </Card>

          {handheldCounts.length > 0 && (
            <div className="glass rounded-2xl p-4 space-y-2" data-testid="handheld-counts">
              <p className="text-sm font-semibold" style={{ color: "var(--text-primary)" }}>Counts open on handhelds</p>
              <ul className="space-y-2">
                {handheldCounts.map((c) => (
                  <li key={c.station} className="flex flex-wrap items-center justify-between gap-2 text-sm">
                    <span style={{ color: "var(--text-secondary)" }}>
                      <span className="font-mono">{c.station}</span> counting {c.placeLabel}, {c.seen} found so far
                    </span>
                    <Button type="button" size="touch" variant="secondary" disabled={committing}
                            onClick={() => void recordHandheldCount(c.station)}>
                      Record the count from {c.station}
                    </Button>
                  </li>
                ))}
              </ul>
              <p className="text-xs" style={{ color: "var(--text-muted)" }}>
                A handheld's CMD-DONE records its count by itself; an open count with no scan for half an hour ends unrecorded.
              </p>
            </div>
          )}

          <ArmedCard standing={standing} armed={armed}
                     onFinishCount={standing?.command === "cycle-count" ? () => void finishCount() : undefined} />

          <div aria-live="polite" aria-atomic="true">
            {pending ? (
              <Feedback tone="primary" icon={<Loader2 size={18} className="animate-spin" aria-hidden="true" />}
                        data-scan-pending={seq + 1}>
                Recording <span className="font-mono">{pending}</span>…
              </Feedback>
            ) : (
              <div data-scan-result={seq}>
                {error && (
                  <Feedback tone="danger" icon={<XCircle size={18} aria-hidden="true" />} role="alert">
                    {error}
                  </Feedback>
                )}
                {!error && last && (
                  <Outcome
                    last={last}
                    raw={lastRaw}
                    locations={service.config.locations}
                    confirmTo={confirmTo}
                    setConfirmTo={setConfirmTo}
                    onConfirm={(id, to) => { void confirmPlace(id, to); setConfirmTo(""); }}
                    onIgnore={() => { setLast(null); inputRef.current?.focus(); }}
                    onCommitCount={() => void commitCount()}
                    committing={committing}
                  />
                )}
              </div>
            )}
          </div>

          {guideOpen && (
            <div id="scan-guide">
              <ScanGuide
                service={service}
                armSeconds={service.config.armSeconds}
                onHide={hideGuide}
                onOpenCodes={onOpenCodes}
                onPrint={() => onPrint("shelves")}
                headingRef={guideHeading}
              />
            </div>
          )}
        </div>

        <Card className="p-4 sm:p-5 space-y-3">
          <SectionTitle>This session</SectionTitle>
          {history.length === 0 ? (
            <p className="text-sm" style={{ color: "var(--text-muted)" }}>
              Scans you make here are listed until you leave the page. The full record is on the Log tab.
            </p>
          ) : (
            <ul className="space-y-2">
              {history.map((h) => (
                <li key={h.seq} className="flex items-center justify-between gap-3 text-sm">
                  <span className="font-mono truncate" style={{ color: "var(--text-primary)" }}>{h.raw}</span>
                  <Badge variant={h.tone}>{h.summary}</Badge>
                </li>
              ))}
            </ul>
          )}
          <p className="pt-2 text-xs" style={{ color: "var(--text-muted)", borderTop: "1px solid var(--border-subtle)" }}>
            Shelf labels start with LOC-, commands with CMD-. Every code the station reads is under
            Items, with its barcode, ready to print.
          </p>
        </Card>
      </div>
    </Page>
  );
}

function summarize(o: ScanOutcome): { summary: string; tone: Tone } {
  switch (o.result) {
    case "armed": return { summary: "place armed", tone: "primary" };
    case "mode": return { summary: o.command === "done" ? "done" : o.command, tone: "primary" };
    case "needs-location": return { summary: "needs a place", tone: "warning" };
    case "count-summary": return { summary: `${o.summary.missing.length} missing?`, tone: "warning" };
    case "logged":
      return o.item
        ? { summary: o.applied, tone: o.needsConfirmation ? "warning" : "success" }
        : { summary: "unmatched", tone: "danger" };
  }
}

function ArmedCard({
  standing, armed, onFinishCount,
}: {
  standing: { command: string; locationLabel: string; secondsRemaining: number | null } | null;
  armed: { label: string; msRemaining: number } | null;
  /** Set while a count is open: the same as scanning CMD-DONE. */
  onFinishCount?: () => void;
}) {
  const active = Boolean(standing || armed);
  return (
    <div
      className={cn("flex items-start gap-3 rounded-2xl p-4", active ? "stat-card-blue" : "glass")}
    >
      <MapPin size={18} aria-hidden="true" className="mt-0.5 shrink-0"
              style={{ color: active ? "var(--accent)" : "var(--text-muted)" }} />
      <p className="text-sm" style={{ color: active ? "var(--text-primary)" : "var(--text-secondary)" }}>
        {standing ? (
          <>
            <strong>{standing.command}</strong>
            {standing.locationLabel ? <> at <strong>{standing.locationLabel}</strong></> : null}
            {" "}— every item you scan now, until you scan CMD-DONE
            {standing.secondsRemaining !== null ? <> ({standing.secondsRemaining}s idle left)</> : null}
          </>
        ) : armed ? (
          <>
            Armed: <strong>{armed.label}</strong> — next item scan is placed here
            ({Math.ceil(armed.msRemaining / 1000)}s)
          </>
        ) : (
          <>Nothing armed. Scan a place or shelf label to put items there, or a CMD- code from the station sheet.</>
        )}
      </p>
      {onFinishCount && (
        <Button type="button" size="touch" variant="secondary" className="ml-auto shrink-0" onClick={onFinishCount}>
          Finish count
        </Button>
      )}
    </div>
  );
}

const TONE_STYLE: Record<Tone, { rgb: string; color: string }> = {
  success: { rgb: "--accent-success-rgb", color: "var(--accent-success-text)" },
  warning: { rgb: "--accent-warning-rgb", color: "var(--accent-warning-text)" },
  danger: { rgb: "--accent-danger-rgb", color: "var(--accent-danger-text)" },
  primary: { rgb: "--accent-rgb", color: "var(--accent-text)" },
};

function Feedback({
  tone, icon, children, ...rest
}: { tone: Tone; icon: ReactNode; children: ReactNode } & React.HTMLAttributes<HTMLDivElement>) {
  const t = TONE_STYLE[tone];
  return (
    <div
      className="flex items-start gap-3 rounded-2xl p-4 text-sm animate-fade-in"
      style={{
        background: `rgba(var(${t.rgb}), 0.10)`,
        border: `1px solid rgba(var(${t.rgb}), 0.35)`,
        color: "var(--text-primary)",
      }}
      {...rest}
    >
      <span className="shrink-0 mt-0.5" style={{ color: t.color }}>{icon}</span>
      <div className="min-w-0 flex-1 space-y-3">{children}</div>
    </div>
  );
}

function Outcome({
  last, raw, locations, confirmTo, setConfirmTo, onConfirm, onIgnore, onCommitCount, committing,
}: {
  last: ScanOutcome;
  raw: string;
  locations: Record<string, string>;
  confirmTo: string;
  setConfirmTo: (v: string) => void;
  onConfirm: (eventId: string, location: string) => void;
  onIgnore: () => void;
  onCommitCount: () => void;
  committing: boolean;
}) {
  if (last.result === "count-summary") {
    return <CountSummaryCard summary={last.summary} locations={locations} onCommit={onCommitCount} onKeepCounting={onIgnore} busy={committing} />;
  }
  if (last.result === "armed") {
    return (
      <Feedback tone="success" icon={<CheckCircle2 size={18} aria-hidden="true" />}>
        <p>Armed {last.locationLabel}.</p>
      </Feedback>
    );
  }
  if (last.result === "mode") {
    return (
      <Feedback tone="success" icon={<CheckCircle2 size={18} aria-hidden="true" />}>
        <p>
          {last.command === "done"
            ? "Done. Nothing is armed."
            : <>Now {last.command}{last.locationLabel ? ` at ${last.locationLabel}` : ""} — scan the items.</>}
        </p>
      </Feedback>
    );
  }
  if (last.result === "needs-location") {
    return (
      <Feedback tone="warning" icon={<AlertTriangle size={18} aria-hidden="true" />} role="alert">
        <p>{last.message}</p>
      </Feedback>
    );
  }
  const matched = Boolean(last.item);
  return (
    <Feedback
      tone={!matched ? "danger" : last.needsConfirmation ? "warning" : "success"}
      icon={matched ? <CheckCircle2 size={18} aria-hidden="true" /> : <CircleHelp size={18} aria-hidden="true" />}
    >
      <p>
        Logged <span className="font-mono">{last.event.event_id}</span> —{" "}
        <strong>{last.applied}</strong>
        {last.item
          ? <> — {last.item.description || last.item.item_id}</>
          : <> — <span style={{ color: "var(--accent-danger-text)" }}>no matching item</span> for <span className="font-mono">{raw}</span>. It is recorded and listed under Health.</>}
      </p>
      {last.needsConfirmation && last.confirmationPrompt && (
        <div className="space-y-2">
          <p>{last.confirmationPrompt}</p>
          <div className="flex flex-wrap gap-2">
            <select
              aria-label="place it at"
              value={confirmTo}
              onChange={(e) => setConfirmTo(e.target.value)}
              className="ui-focus rounded-xl text-sm px-3 flex-1 min-w-[180px]"
              style={{
                minHeight: 44,
                background: "var(--bg-input)",
                border: "1px solid var(--border-card)",
                color: "var(--text-primary)",
              }}
            >
              <option value="">pick a place…</option>
              {Object.entries(locations).map(([code, label]) => (
                <option key={code} value={code}>{label}</option>
              ))}
            </select>
            <Button type="button" size="touch" disabled={!confirmTo}
                    onClick={() => onConfirm(last.event.event_id, confirmTo)}>
              Confirm
            </Button>
            <Button type="button" size="touch" variant="secondary" onClick={onIgnore}>
              Ignore
            </Button>
          </div>
          <p className="text-xs" style={{ color: "var(--text-secondary)" }}>
            Ignoring is fine. The scan is already recorded and simply stays flagged unconfirmed.
          </p>
        </div>
      )}
    </Feedback>
  );
}

/**
 * CMD-DONE during a cycle count (requirements gap 6). Nothing has been written
 * yet: the count is shown, and the missing rows are written only when the
 * person says so. Keeping on counting leaves the count open.
 */
function CountSummaryCard({ summary, locations, onCommit, onKeepCounting, busy }: {
  summary: CountSummary;
  locations: Record<string, string>;
  onCommit: () => void;
  onKeepCounting: () => void;
  busy: boolean;
}) {
  const place = locations[summary.place] ?? summary.place;
  const missing = summary.missing.length;
  return (
    <Feedback tone={missing ? "warning" : "success"} icon={<ClipboardCheck size={18} aria-hidden="true" />} data-testid="count-summary">
      <p>
        <strong>Count of {place}:</strong> {summary.found.length} of {summary.expected.length} expected found
        {summary.surprises.length ? `, ${summary.surprises.length} found here that were recorded elsewhere` : ""}
        {summary.unknown.length ? `, ${summary.unknown.length} code${summary.unknown.length === 1 ? "" : "s"} matched no item` : ""}.
      </p>
      {missing > 0 ? (
        <div>
          <p>Not found, and will be marked missing from {place}:</p>
          <ul className="mt-1 list-disc pl-5">
            {summary.missing.map((r) => (
              <li key={r.item_id}><span className="font-mono">{r.item_id}</span> {r.description}</li>
            ))}
          </ul>
        </div>
      ) : <p>Everything expected here was found.</p>}
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="touch" onClick={onCommit} disabled={busy} loading={busy}>
          {missing ? `Mark ${missing} missing and finish` : "Record the count"}
        </Button>
        <Button type="button" size="touch" variant="secondary" onClick={onKeepCounting}>Keep counting</Button>
      </div>
    </Feedback>
  );
}
