import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Printer, X } from "lucide-react";
import { Button } from "@sear/ui";
import {
  COMMAND_SHEET, LABEL_STOCKS, PAPER_MM, isReferenceStock, isTemporaryLabel, itemLabel, locationLabel,
  nextTemporaryNumber, paginate, perSheet, temporaryLabel,
  type GtinStyle, type LabelFace, type LabelItem, type LabelStock,
} from "../../service/codes.ts";
import { LabelArt } from "./codes/Symbols.tsx";
import {
  CommandSheetPage, POINTS_PER_INCH, PlaceLabel5160, PlaceLabelZebra, TempLabel5160, layoutCommandSheet,
} from "./codes/ReferenceLabels.tsx";

/**
 * Printable sheets: shelf and place labels, item labels, and the station
 * command sheet. Drawn at true size, so the preview is the print, and made
 * entirely here: no font, script or image is fetched and nothing goes to a
 * print service. The browser's print dialog does the rest, Save as PDF
 * included.
 *
 * On Avery 5160 and the Zebra 4 x 2 in roll the labels are drawn to the
 * reference station's own geometry, Code 128 only, so a reprint matches the
 * label already on the shelf. A QR code for phone cameras is an option there
 * and the default on the other stocks.
 *
 * Opened from the Scan guide, the Items tab, the desktop Print menu, or the
 * address #print/shelves, #print/items, #print/commands.
 */
export type PrintKind = "shelves" | "items" | "commands";

const KINDS: { id: PrintKind; label: string }[] = [
  { id: "shelves", label: "Shelf labels" },
  { id: "items", label: "Item labels" },
  { id: "commands", label: "Command sheet" },
];

type PlaceFilter = "all" | "places" | "shelves";
type ItemSource = "registered" | "temporary";
type CommandPaper = "letter" | "a4";
const SHELF_NAME = /^(.*\S)\s+[A-Z]-\d+$/;
const MM_PX = 96 / 25.4;
const MAX_TEMP = 600;

interface Slot { face: LabelFace; kind: "place" | "item" | "temp" }

export function PrintSheets({
  kind, onKind, onClose, locations, items, armSeconds,
}: {
  kind: PrintKind;
  onKind: (k: PrintKind) => void;
  onClose: () => void;
  locations: Record<string, string>;
  items: LabelItem[];
  armSeconds: number;
}) {
  const [stockId, setStockId] = useState(LABEL_STOCKS[0].id);
  const [paper, setPaper] = useState<CommandPaper>("letter");
  const [filter, setFilter] = useState<PlaceFilter>("all");
  const [style, setStyle] = useState<GtinStyle>("code128");
  const [source, setSource] = useState<ItemSource>("registered");
  const nextTemp = useMemo(() => nextTemporaryNumber(items.map((i) => i.serial_number)), [items]);
  const [tempFrom, setTempFrom] = useState(nextTemp);
  const [tempCount, setTempCount] = useState(30);
  const [skip, setSkip] = useState(0);
  const [cutLines, setCutLines] = useState(false);
  const [qrChoice, setQrChoice] = useState<boolean | null>(null);
  const stock = LABEL_STOCKS.find((s) => s.id === stockId)!;
  const reference = isReferenceStock(stock);
  const withQr = qrChoice ?? !reference;
  const headingRef = useRef<HTMLHeadingElement>(null);
  const previewRef = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState(1);

  useEffect(() => { headingRef.current?.focus(); }, []);
  useEffect(() => { setTempFrom(nextTemp); }, [nextTemp]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const slots = useMemo<Slot[]>(() => {
    if (kind === "shelves") {
      return Object.entries(locations)
        .filter(([, n]) => filter === "all" || (filter === "shelves") === SHELF_NAME.test(n))
        .map(([c, n]) => ({ face: locationLabel(c, n), kind: "place" as const }));
    }
    if (kind === "items" && source === "temporary") {
      const n = Math.max(1, Math.min(MAX_TEMP, Math.floor(tempCount) || 1));
      return Array.from({ length: n }, (_, i) => {
        const code = temporaryLabel(Math.max(1, tempFrom) + i);
        return { face: itemLabel({ item_id: "", description: code, gtin: "", serial_number: code, epc: "" })!, kind: "temp" as const };
      });
    }
    if (kind === "items") {
      return items
        .map((i) => itemLabel(i, style))
        .filter((f): f is LabelFace => f !== null)
        .map((face) => ({ face, kind: isTemporaryLabel(face.code) ? "temp" as const : "item" as const }));
    }
    return [];
  }, [kind, locations, items, filter, style, source, tempFrom, tempCount]);
  const leftOut = kind === "items" && source === "registered" ? items.length - slots.length : 0;

  const commandPages = useMemo(() => {
    if (kind !== "commands") return [];
    const size = PAPER_MM[paper];
    const places = Object.entries(locations).filter(([, n]) => !SHELF_NAME.test(n));
    return layoutCommandSheet(size.width / 25.4 * POINTS_PER_INCH, size.height / 25.4 * POINTS_PER_INCH,
      COMMAND_SHEET.map((c) => ({ code: c.code, meaning: `${c.title}: ${c.meaning.charAt(0).toLowerCase()}${c.meaning.slice(1)}` })), places, armSeconds);
  }, [kind, paper, locations, armSeconds]);

  const pageSize = kind === "commands" ? PAPER_MM[paper] : PAPER_MM[stock.paper];
  const pages = useMemo(() => (kind === "commands" ? [] : paginate(slots, stock, skip)), [kind, slots, stock, skip]);

  // Fit the page to the preview width. Print ignores this (styles.css).
  useLayoutEffect(() => {
    const el = previewRef.current;
    if (!el) return;
    const fit = () => setZoom(Math.min(1, (el.clientWidth - 24) / (pageSize.width * MM_PX)));
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [pageSize.width]);

  const sheetCount = kind === "commands" ? commandPages.length : pages.length;
  const summary = kind === "commands"
    ? `${COMMAND_SHEET.length} commands and ${Object.values(locations).filter((n) => !SHELF_NAME.test(n)).length} places, ${sheetCount} ${paper === "a4" ? "A4" : "Letter"} page${sheetCount === 1 ? "" : "s"}`
    : `${slots.length} label${slots.length === 1 ? "" : "s"} on ${sheetCount} ${stock.id === "zebra-4x2" ? "label" : "sheet"}${sheetCount === 1 ? "" : "s"}`;
  const pageCss = kind === "commands" ? (paper === "a4" ? "A4" : "letter")
    : stock.paper === "a4" ? "A4" : stock.paper === "letter" ? "letter" : "4in 2in";

  return createPortal(
    <div className="print-host" role="dialog" aria-modal="true" aria-labelledby="print-title" data-print-kind={kind}>
      <style>{`@page { size: ${pageCss}; margin: 0; }`}</style>
      <div className="print-toolbar no-print">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <h2 id="print-title" ref={headingRef} tabIndex={-1}
                className="text-lg font-bold focus:outline-none"
                style={{ color: "var(--text-primary)", fontFamily: "'Syne', sans-serif" }}>
              Print labels
            </h2>
            <p className="text-xs" style={{ color: "var(--text-muted)" }} data-testid="print-summary">{summary}</p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <Button size="touch" onClick={() => window.print()} leftIcon={<Printer size={16} aria-hidden="true" />}
                    disabled={kind !== "commands" && slots.length === 0}>
              Print
            </Button>
            <button type="button" onClick={onClose} aria-label="Close print preview"
                    className="ui-focus inline-flex items-center justify-center rounded-xl"
                    style={{ minWidth: 44, minHeight: 44, color: "var(--text-secondary)", border: "1px solid var(--border-card)" }}>
              <X size={18} aria-hidden="true" />
            </button>
          </div>
        </div>

        <div className="flex gap-1 overflow-x-auto" role="group" aria-label="what to print">
          {KINDS.map((k) => (
            <button key={k.id} type="button" aria-pressed={kind === k.id} onClick={() => onKind(k.id)}
                    className="ui-focus shrink-0 px-3 rounded-xl text-sm font-semibold"
                    style={{
                      minHeight: 44,
                      background: kind === k.id ? "rgba(var(--accent-rgb), 0.12)" : "transparent",
                      border: kind === k.id ? "1px solid var(--accent)" : "1px solid var(--border-card)",
                      color: kind === k.id ? "var(--accent-text)" : "var(--text-secondary)",
                    }}>
              {k.label}
            </button>
          ))}
        </div>

        <div className="grid grid-cols-2 lg:grid-cols-5 gap-2 items-end">
          {kind === "commands" ? (
            <Field label="Paper">
              <select value={paper} onChange={(e) => setPaper(e.target.value as CommandPaper)} className="print-select">
                <option value="letter">US Letter</option>
                <option value="a4">A4</option>
              </select>
            </Field>
          ) : (
            <>
              <Field label="Label stock" wide>
                <select value={stockId} onChange={(e) => { setStockId(e.target.value); setSkip(0); setQrChoice(null); }}
                        className="print-select">
                  {LABEL_STOCKS.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                </select>
              </Field>
              {kind === "shelves" ? (
                <Field label="Which codes">
                  <select value={filter} onChange={(e) => setFilter(e.target.value as PlaceFilter)} className="print-select">
                    <option value="all">Places and shelves</option>
                    <option value="places">Places only</option>
                    <option value="shelves">Back shelves only</option>
                  </select>
                </Field>
              ) : (
                <Field label="Labels for">
                  <select value={source} onChange={(e) => setSource(e.target.value as ItemSource)} className="print-select">
                    <option value="registered">Registered items</option>
                    <option value="temporary">New temporary labels</option>
                  </select>
                </Field>
              )}
              {kind === "items" && source === "temporary" && (
                <>
                  <Field label="First number">
                    <input type="number" min={1} value={tempFrom} className="print-select"
                           onChange={(e) => setTempFrom(Math.max(1, Number(e.target.value) || 1))} />
                  </Field>
                  <Field label="How many">
                    <input type="number" min={1} max={MAX_TEMP} value={tempCount} className="print-select"
                           onChange={(e) => setTempCount(Math.max(1, Math.min(MAX_TEMP, Number(e.target.value) || 1)))} />
                  </Field>
                </>
              )}
              {kind === "items" && source === "registered" && (
                <Field label="Product barcode">
                  <select value={style} onChange={(e) => setStyle(e.target.value as GtinStyle)} className="print-select">
                    <option value="code128">Code 128 GTIN-14, reads in both apps</option>
                    <option value="gs1-128">GS1-128 with serial</option>
                  </select>
                </Field>
              )}
              {stock.id !== "zebra-4x2" && (
                <Field label="Start at label">
                  <input type="number" min={1} max={perSheet(stock)} value={skip + 1} className="print-select"
                         onChange={(e) => setSkip(Math.max(0, Math.min(perSheet(stock) - 1, Number(e.target.value) - 1 || 0)))} />
                </Field>
              )}
              <div className="col-span-2 lg:col-span-5 flex flex-wrap gap-x-5">
                <Check checked={withQr} onChange={setQrChoice}
                       label={reference ? "Add a QR code for phone cameras (changes the printed layout)" : "QR code for phone cameras"} />
                {stock.id !== "zebra-4x2" && (
                  <Check checked={cutLines} onChange={setCutLines} label="Cut lines, for plain paper" />
                )}
              </div>
            </>
          )}
        </div>
        {leftOut > 0 && (
          <p className="text-xs" style={{ color: "var(--accent-warning-text)" }}>
            {leftOut} item{leftOut === 1 ? " has" : "s have"} no GTIN, serial or EPC and {leftOut === 1 ? "is" : "are"} left out.
          </p>
        )}
      </div>

      <div className="print-preview ui-focus" ref={previewRef} tabIndex={0} role="region" aria-label="print preview">
        {kind === "commands" ? commandPages.map((items, p) => (
          <div key={p} className="sheet" data-sheet={p + 1}
               style={{ width: `${pageSize.width}mm`, height: `${pageSize.height}mm`, zoom }}>
            <CommandSheetPage items={items} index={p}
                              pageW={pageSize.width / 25.4 * POINTS_PER_INCH} pageH={pageSize.height / 25.4 * POINTS_PER_INCH} />
          </div>
        )) : slots.length === 0 ? (
          <p className="no-print text-sm p-6" style={{ color: "var(--text-muted)" }}>
            {kind === "items" ? "No registered item has a code to print yet. Print new temporary labels, or register items with a GTIN, serial or EPC." : "No codes match."}
          </p>
        ) : pages.map((page, p) => (
          <div key={p} className="sheet" data-sheet={p + 1}
               style={{ width: `${pageSize.width}mm`, height: `${pageSize.height}mm`, zoom }}>
            {page.map((slot, i) => {
              const col = i % stock.columns;
              const row = Math.floor(i / stock.columns);
              return (
                <div key={i} className={`sheet-cell${cutLines && stock.id !== "zebra-4x2" ? " cut" : ""}`}
                     style={{
                       left: `${stock.marginLeft + col * stock.pitchX}mm`,
                       top: `${stock.marginTop + row * stock.pitchY}mm`,
                       width: `${stock.labelWidth}mm`,
                       height: `${stock.labelHeight}mm`,
                     }}>
                  {slot && <LabelDrawing slot={slot} stock={stock} withQr={withQr} />}
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </div>,
    document.body,
  );
}

/** The reference station's drawing where it has one for this stock; ours otherwise. */
function LabelDrawing({ slot, stock, withQr }: { slot: Slot; stock: LabelStock; withQr: boolean }) {
  if (!withQr && slot.kind === "place" && stock.id === "avery-5160") return <PlaceLabel5160 face={slot.face} />;
  if (!withQr && slot.kind === "place" && stock.id === "zebra-4x2") return <PlaceLabelZebra face={slot.face} />;
  if (!withQr && slot.kind === "temp" && stock.id === "avery-5160") return <TempLabel5160 code={slot.face.code} />;
  return <LabelArt face={slot.face} width={stock.labelWidth} height={stock.labelHeight} showQr={withQr} />;
}

function Field({ label, children, wide = false }: { label: string; children: React.ReactNode; wide?: boolean }) {
  return (
    <label className={`flex flex-col gap-1 text-xs font-semibold min-w-0${wide ? " col-span-2 lg:col-span-1" : ""}`}
           style={{ color: "var(--text-secondary)" }}>
      {label}
      {children}
    </label>
  );
}

function Check({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <label className="flex items-center gap-2 text-sm" style={{ minHeight: 44, color: "var(--text-secondary)" }}>
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} style={{ width: 20, height: 20 }} />
      {label}
    </label>
  );
}
