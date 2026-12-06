import { useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowRight, FlaskConical, MapPin, Package, Printer, TerminalSquare, X } from "lucide-react";
import { Badge, Button, Card, SectionTitle } from "@sear/ui";
import type { LedgerService } from "../../service/ledgerService.ts";
import {
  commandLabel, explainScan, locationLabel, type LabelFace, type ScanExplanation,
} from "../../service/codes.ts";
import { Code128Svg } from "./codes/Symbols.tsx";
import { PlaceLabel5160, TempLabel5160 } from "./codes/ReferenceLabels.tsx";

/**
 * "What to scan": the three kinds of code a station reads, drawn as the real
 * labels, and the two orders they are scanned in. Plus a box that says what
 * any code would do without recording it.
 *
 * The samples are the labels already printed in Woolf Hall 411, drawn to the
 * reference station's layout: the Avery 5160 label on back shelf A-1, a
 * temporary item label, and a command from the laminated station sheet. All
 * Code 128, as printed; a USB scanner reads them straight off the screen.
 */

const SAMPLE_SHELF = { code: "LOC-BACK-A1", name: "Back shelves A-1" };
const SAMPLE_ITEM = "T-0042";
const SAMPLE_COMMAND = "CMD-CHECKOUT";

/** The lab's real code shapes, offered as one-tap tests: printed labels first, then the older and odd ones. */
const TRY = ["LOC-BACK-A1", "T-0042", "CMD-CHECKOUT", "LOC:A1", "E280111222233344440001"];

export function ScanGuide({
  service, armSeconds, onHide, onOpenCodes, onPrint, headingRef,
}: {
  service: LedgerService;
  armSeconds: number;
  onHide: () => void;
  onOpenCodes: (view: "places" | "commands" | "codes") => void;
  onPrint: () => void;
  headingRef?: React.Ref<HTMLHeadingElement>;
}) {
  const faces = useMemo(() => ({
    shelf: locationLabel(SAMPLE_SHELF.code, SAMPLE_SHELF.name),
    command: commandLabel(SAMPLE_COMMAND),
  }), []);

  return (
    <Card className="p-4 sm:p-5 space-y-5" data-testid="scan-guide" aria-labelledby="scan-guide-title">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2
            id="scan-guide-title"
            ref={headingRef}
            tabIndex={-1}
            className="text-base font-semibold focus:outline-none"
            style={{ color: "var(--text-primary)", fontFamily: "'Syne', sans-serif", fontWeight: 700 }}
          >
            What to scan
          </h2>
          <p className="text-sm mt-0.5" style={{ color: "var(--text-muted)" }}>
            Three kinds of code, scanned in one of two orders.
          </p>
        </div>
        <button
          type="button"
          onClick={onHide}
          aria-label="Hide the scanning guide"
          className="ui-focus inline-flex items-center justify-center rounded-xl shrink-0"
          style={{ minWidth: 44, minHeight: 44, color: "var(--text-secondary)" }}
        >
          <X size={18} aria-hidden="true" />
        </button>
      </div>

      <ul className="grid grid-cols-1 sm:grid-cols-3 gap-3" aria-label="kinds of code">
        <CodeKind
          icon={<MapPin size={15} aria-hidden="true" />}
          name="Shelf label"
          what="Stuck on each shelf and place. Starts with LOC-."
        >
          <PlaceLabel5160 face={faces.shelf} />
        </CodeKind>
        <CodeKind
          icon={<Package size={15} aria-hidden="true" />}
          name="Item label"
          what="On the item. Most carry a temporary T- label; some a product barcode or a tag serial instead."
        >
          <TempLabel5160 code={SAMPLE_ITEM} />
        </CodeKind>
        <CodeKind
          icon={<TerminalSquare size={15} aria-hidden="true" />}
          name="Command code"
          what="On the station's command sheet. Starts with CMD-."
        >
          <CommandChip face={faces.command} />
        </CodeKind>
      </ul>

      <ol className="space-y-3" aria-label="scanning orders">
        <Sequence
          n={1}
          title="Put things on a shelf"
          steps={["Shelf", "Item", "Item"]}
          note={`Scan the shelf, then its items within ${armSeconds} seconds.`}
        />
        <Sequence
          n={2}
          title="Check out or return"
          steps={["CMD-CHECKOUT", "Item", "Item", "CMD-DONE"]}
          note="The command applies to every item after it, until CMD-DONE or 5 idle minutes. CMD-RETURN works the same way."
        />
      </ol>

      <TestAScan service={service} />

      <div className="flex flex-wrap gap-2 pt-1" style={{ borderTop: "1px solid var(--border-subtle)" }}>
        <Button size="touch" variant="secondary" className="mt-3" onClick={() => onOpenCodes("places")}
                leftIcon={<MapPin size={16} aria-hidden="true" />}>
          All shelf codes
        </Button>
        <Button size="touch" variant="secondary" className="mt-3" onClick={() => onOpenCodes("commands")}
                leftIcon={<TerminalSquare size={16} aria-hidden="true" />}>
          Command sheet
        </Button>
        <Button size="touch" variant="secondary" className="mt-3" onClick={onPrint}
                leftIcon={<Printer size={16} aria-hidden="true" />}>
          Print labels
        </Button>
      </div>
    </Card>
  );
}

function CommandChip({ face }: { face: LabelFace }) {
  return (
    <div className="code-paper px-3 pt-2.5 pb-2" role="img" aria-label={`command code ${face.code}`} data-label={face.code}>
      {face.linear && <Code128Svg code={face.linear} height={30} style={{ width: "100%", height: 44 }} />}
      <p aria-hidden="true" className="text-center font-bold text-sm mt-1" style={{ color: "#000", fontFamily: "Helvetica, Arial, sans-serif" }}>
        {face.code}
      </p>
    </div>
  );
}

function CodeKind({ icon, name, what, children }: {
  icon: ReactNode; name: string; what: string; children: ReactNode;
}) {
  return (
    <li className="space-y-2 min-w-0">
      <p className="flex items-center gap-1.5 text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
        <span style={{ color: "var(--accent)" }}>{icon}</span>{name}
      </p>
      <div className="scan-sample">{children}</div>
      <p className="text-xs leading-relaxed" style={{ color: "var(--text-muted)" }}>{what}</p>
    </li>
  );
}

function Sequence({ n, title, steps, note }: { n: number; title: string; steps: string[]; note: string }) {
  return (
    <li className="flex gap-3">
      <span
        aria-hidden="true"
        className="shrink-0 inline-flex items-center justify-center rounded-full text-xs font-bold"
        style={{ width: 24, height: 24, background: "rgba(var(--accent-rgb), 0.12)", color: "var(--accent-text)" }}
      >
        {n}
      </span>
      <div className="min-w-0 space-y-1.5">
        <p className="text-sm font-semibold" style={{ color: "var(--text-primary)" }}>{title}</p>
        <p className="flex flex-wrap items-center gap-1.5">
          <span className="sr-only">{steps.join(", then ")}</span>
          {steps.map((s, i) => (
            <span key={i} className="inline-flex items-center gap-1.5" aria-hidden="true">
              {i > 0 && <ArrowRight size={13} style={{ color: "var(--text-muted)" }} />}
              <span
                className="font-mono text-xs px-2 py-1 rounded-md"
                style={{
                  background: s.startsWith("CMD-") ? "rgba(var(--accent-violet-rgb), 0.12)"
                    : s === "Shelf" ? "rgba(var(--accent-rgb), 0.12)" : "rgba(var(--accent-success-rgb), 0.12)",
                  color: s.startsWith("CMD-") ? "var(--accent-violet-text)"
                    : s === "Shelf" ? "var(--accent-text)" : "var(--accent-success-text)",
                }}
              >
                {s}
              </span>
            </span>
          ))}
        </p>
        <p className="text-xs" style={{ color: "var(--text-muted)" }}>{note}</p>
      </div>
    </li>
  );
}

const KIND_BADGE: Record<ScanExplanation["kind"], { label: string; variant: "primary" | "success" | "warning" | "danger" | "default" }> = {
  location: { label: "shelf", variant: "primary" },
  command: { label: "command", variant: "primary" },
  item: { label: "item", variant: "success" },
  unknown: { label: "unknown", variant: "danger" },
};

/**
 * Classify a code without recording it. The answer appears as soon as the
 * service answers (a classification and an in-memory lookup), well inside
 * the 400 ms the scan box is held to.
 */
function TestAScan({ service }: { service: LedgerService }) {
  const [value, setValue] = useState("");
  const [result, setResult] = useState<ScanExplanation | null>(null);
  const seq = useRef(0);

  async function test(raw: string) {
    const n = ++seq.current;
    const r = await explainScan(service, raw);
    if (n === seq.current) setResult(r);
  }

  const badge = result ? KIND_BADGE[result.kind] : null;
  return (
    <section className="space-y-3 rounded-2xl p-3 sm:p-4" aria-labelledby="test-scan-title"
             style={{ background: "rgba(var(--accent-rgb), 0.05)", border: "1px dashed var(--border-card)" }}>
      <div className="flex items-center gap-2">
        <FlaskConical size={16} aria-hidden="true" style={{ color: "var(--accent)" }} />
        <SectionTitle as="h3"><span id="test-scan-title">Test a scan</span></SectionTitle>
      </div>
      <form
        className="flex gap-2"
        onSubmit={(e) => { e.preventDefault(); void test(value); }}
      >
        <input
          value={value}
          onChange={(e) => setValue(e.target.value)}
          aria-label="code to test"
          aria-describedby="test-scan-hint"
          placeholder="Type or scan any code"
          autoComplete="off"
          spellCheck={false}
          className="ui-focus flex-1 min-w-0 font-mono text-sm rounded-xl px-3"
          style={{
            minHeight: 44, background: "var(--bg-input)", border: "1px solid var(--border-card)",
            color: "var(--text-primary)",
          }}
        />
        <Button type="submit" size="touch" variant="secondary" disabled={!value.trim()}>
          Test
        </Button>
      </form>
      <p id="test-scan-hint" className="text-xs" style={{ color: "var(--text-muted)" }}>
        Nothing is recorded. Try one:
      </p>
      <div className="flex flex-wrap gap-1.5">
        {TRY.map((t) => (
          <button
            key={t}
            type="button"
            onClick={() => { setValue(t); void test(t); }}
            aria-label={`Test ${t}`}
            className="ui-focus font-mono text-xs rounded-lg px-2.5 break-all text-left"
            style={{
              minHeight: 44, background: "var(--bg-card)", border: "1px solid var(--border-card)",
              color: "var(--text-secondary)",
            }}
          >
            {t}
          </button>
        ))}
      </div>
      <div aria-live="polite" aria-atomic="true" data-testid="test-scan-result">
        {result && badge && (
          <div className="rounded-xl p-3 space-y-1.5 animate-fade-in"
               style={{ background: "var(--bg-card)", border: "1px solid var(--border-card)" }}>
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant={result.recognised ? badge.variant : "warning"}>{badge.label}</Badge>
              <span className="text-xs" style={{ color: "var(--text-muted)" }}>{result.form}</span>
            </div>
            <p className="text-sm font-semibold break-words" style={{ color: "var(--text-primary)" }}>{result.title}</p>
            <p className="text-sm" style={{ color: "var(--text-secondary)" }}>{result.effect}</p>
          </div>
        )}
      </div>
    </section>
  );
}
