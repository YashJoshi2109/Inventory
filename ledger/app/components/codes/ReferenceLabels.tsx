import type { LabelFace } from "../../../service/codes.ts";
import { code128Path, encodeCode128 } from "../../../service/codes.ts";

/**
 * The lab's labels as they are already printed in Woolf Hall 411, redrawn to
 * the reference station's own geometry so a reprint matches the label on the
 * shelf: Code 128 only, Helvetica, the same sizes and positions.
 *
 *   PlaceLabel5160   catalog/make_place_labels.py pdf()   Avery 5160 cell
 *   PlaceLabelZebra  catalog/make_place_labels.py zpl()   4 x 2 in, 203 dpi
 *   TempLabel5160    catalog/make_labels.py label()       Avery 5160 cell
 *   CommandSheet     catalog/make_command_sheet.py build() Letter page
 *
 * ReportLab measures from the bottom-left in points; SVG from the top-left.
 * Each drawing below works in the reference's own unit and flips y once.
 */

const PT = 72;                       // points per inch
const HELV = "Helvetica, Arial, 'Liberation Sans', sans-serif";
const GREY45 = "rgb(115,115,115)";   // Color(0.45, 0.45, 0.45)
const GREY60 = "rgb(153,153,153)";   // Color(0.6, 0.6, 0.6)

/** Code 128 bars in the caller's unit: `module` wide each, `height` tall, starting at x. */
function Bars({ text, x, y, module, height }: { text: string; x: number; y: number; module: number; height: number }) {
  const sym = encodeCode128(text);
  return (
    <svg x={x} y={y} width={sym.modules * module} height={height}
         viewBox={`0 0 ${sym.modules} 10`} preserveAspectRatio="none" shapeRendering="crispEdges">
      <path d={code128Path(sym, 10)} fill="#000" />
    </svg>
  );
}

/** Reference make_place_labels.code128_modules. */
function modulesOf(code: string): number {
  return encodeCode128(code).modules;
}

/** 2.625 x 1 in: the shelf large at the left, its place small at the right, the barcode centred below. */
export function PlaceLabel5160({ face }: { face: LabelFace }) {
  const W = 2.625 * PT, H = 1 * PT;
  const big = face.title;
  const bar = Math.min(0.0125 * PT, (W - 0.25 * PT) / modulesOf(face.code));
  const bw = modulesOf(face.code) * bar;
  const barH = 0.36 * PT;
  return (
    <svg viewBox={`0 0 ${W} ${H}`} width="2.625in" height="1in" data-label={face.code}
         role="img" aria-label={`${face.title} shelf label, ${face.code}`}
         style={{ display: "block", background: "#fff" }}>
      <text x={0.1 * PT} y={0.32 * PT} fontFamily={HELV} fontWeight={700} fontSize={big.length <= 6 ? 22 : 11} fill="#000">{big}</text>
      {face.subtitle && (
        <text x={W - 0.1 * PT} y={0.22 * PT} textAnchor="end" fontFamily={HELV} fontSize={8} fill={GREY45}>{face.subtitle}</text>
      )}
      <Bars text={face.code} x={(W - bw) / 2} y={H - 0.17 * PT - barH} module={bar} height={barH} />
      <text x={W / 2} y={H - 0.06 * PT} textAnchor="middle" fontFamily={HELV} fontSize={6.5} fill={GREY45}>{face.code}</text>
    </svg>
  );
}

/** 4 x 2 in at 203 dpi (812 x 406 dots), as the ZPL lays it out. */
export function PlaceLabelZebra({ face }: { face: LabelFace }) {
  const w = 812, h = 406, bar = 3;
  const big = face.title;
  const bigH = big.length <= 6 ? 140 : 64;
  const bw = modulesOf(face.code) * bar;
  const x = Math.max(10, Math.floor((w - bw) / 2));
  // ^A0 is a cap-height font: the baseline sits about 0.78 of the field height down.
  return (
    <svg viewBox={`0 0 ${w} ${h}`} width="4in" height="2in" data-label={face.code}
         role="img" aria-label={`${face.title} shelf label, ${face.code}`}
         style={{ display: "block", background: "#fff" }}>
      <text x={w / 2} y={24 + bigH * 0.78} textAnchor="middle" fontFamily={HELV} fontWeight={700} fontSize={bigH} fill="#000"
            {...(big.length * bigH * 0.55 > w - 20 ? { textLength: w - 20, lengthAdjust: "spacingAndGlyphs" as const } : {})}>
        {big}
      </text>
      {face.subtitle && (
        <text x={w / 2} y={176 + 34 * 0.78} textAnchor="middle" fontFamily={HELV} fontWeight={700} fontSize={34} fill="#000">{face.subtitle}</text>
      )}
      <Bars text={face.code} x={x} y={228} module={bar} height={110} />
      <text x={w / 2} y={350 + 26 * 0.78} textAnchor="middle" fontFamily={HELV} fontWeight={700} fontSize={26} fill="#000">{face.code}</text>
    </svg>
  );
}

/**
 * The temporary item label: a grey heading, the number large, and its Code
 * 128 at the right with the number under it. ReportLab's Code128 with
 * quiet=True pads a quarter inch each side, which places the bars.
 */
export function TempLabel5160({ code }: { code: string }) {
  const W = 2.625 * PT, H = 1 * PT;
  const module = 0.0125 * PT;
  const quiet = Math.max(0.25 * PT, module * 10);
  const width = modulesOf(code) * module + quiet * 2;
  const bx = W - width - 0.06 * PT;
  const barH = 0.42 * PT;
  return (
    <svg viewBox={`0 0 ${W} ${H}`} width="2.625in" height="1in" data-label={code}
         role="img" aria-label={`temporary item label ${code}`}
         style={{ display: "block", background: "#fff" }}>
      <text x={0.12 * PT} y={0.17 * PT} fontFamily={HELV} fontSize={6.5} fill={GREY60} xmlSpace="preserve">
        SEAR LAB  TEMPORARY INVENTORY LABEL
      </text>
      <text x={0.12 * PT} y={H - 0.38 * PT} fontFamily={HELV} fontWeight={700} fontSize={20} fill="#000">{code}</text>
      <Bars text={code} x={bx + quiet} y={H - 0.22 * PT - barH} module={module} height={barH} />
      <text x={bx + width / 2} y={H - 0.1 * PT} textAnchor="middle" fontFamily={HELV} fontSize={6} fill={GREY60}>{code}</text>
    </svg>
  );
}

// -- the station command sheet ----------------------------------------------------

interface SheetText { kind: "text"; x: number; y: number; size: number; bold?: boolean; grey?: boolean; text: string }
interface SheetBars { kind: "bars"; x: number; y: number; module: number; height: number; code: string }
interface SheetLine { kind: "line"; x1: number; x2: number; y: number }
type SheetItem = SheetText | SheetBars | SheetLine;

/** Helvetica's average advance, near enough to wrap a sentence as ReportLab does. */
const ADVANCE = 0.5;

/**
 * Lay out make_command_sheet.build(): title, the commands with their meanings
 * wrapped beside the barcode, then every place that is not a shelf in two
 * columns, breaking to a new page below one inch. Returns pages of items in
 * ReportLab coordinates (points, y up).
 */
export function layoutCommandSheet(
  pageW: number, pageH: number,
  commands: { code: string; meaning: string }[],
  places: [string, string][],
  armSeconds: number,
): SheetItem[][] {
  const pages: SheetItem[][] = [[]];
  let page = pages[0];
  const left = 0.6 * PT;
  const top = pageH - 0.6 * PT;
  const quietBar = 0.016 * PT;
  const text = (x: number, y: number, size: number, t: string, o: { bold?: boolean; grey?: boolean } = {}) =>
    page.push({ kind: "text", x, y, size, text: t, ...o });
  const heading = (y: number, t: string, sub: string) => {
    text(left, y, 15, t, { bold: true });
    text(left, y - 13, 9, sub, { grey: true });
    return y - 30;
  };
  text(left, top, 20, "Station command sheet", { bold: true });
  text(left, top - 15, 9.5, "Scan with the station's barcode scanner. Commands last until CMD-DONE "
    + "(check-out and return also end after 5 idle minutes).", { grey: true });
  let y = heading(top - 48, "Commands", "Scan one, then the items it applies to.");
  for (const { code, meaning } of commands) {
    const quiet = Math.max(0.25 * PT, quietBar * 10);
    const w = modulesOf(code) * quietBar + quiet * 2;
    page.push({ kind: "bars", x: left + quiet, y: y - 0.5 * PT, module: quietBar, height: 0.5 * PT, code });
    text(left, y - 0.5 * PT - 13, 11, code, { bold: true });
    const tx = left + Math.max(w, 3.1 * PT) + 0.25 * PT;
    let line = "";
    let ly = y - 0.12 * PT;
    for (const word of meaning.split(/\s+/)) {
      if ((line + " " + word).length * 10 * ADVANCE > pageW - tx - left) {
        text(tx, ly, 10, line);
        line = word;
        ly -= 13;
      } else {
        line = (line + " " + word).trim();
      }
    }
    text(tx, ly, 10, line);
    page.push({ kind: "line", x1: left, x2: pageW - left, y: y - 0.5 * PT - 22 });
    y -= 0.5 * PT + 34;
  }
  y = heading(y - 4, "Places", `Scan a place, then items within ${armSeconds} seconds, to put them there. `
    + "Shelves have their own labels.");
  const colW = (pageW - 2 * left) / 2;
  places.forEach(([code, name], i) => {
    if (y < 1 * PT) {
      page = [];
      pages.push(page);
      y = top;
    }
    const x = left + (i % 2) * colW;
    const qb = 0.014 * PT;
    const quiet = Math.max(0.25 * PT, qb * 10);
    page.push({ kind: "bars", x: x + quiet, y: y - 0.42 * PT, module: qb, height: 0.42 * PT, code });
    text(x, y - 0.42 * PT - 12, 9.5, name, { bold: true });
    text(x, y - 0.42 * PT - 22, 8, code, { grey: true });
    if (i % 2 === 1) y -= 0.42 * PT + 38;
  });
  return pages;
}

export function CommandSheetPage({ items, pageW, pageH, index }: {
  items: SheetItem[]; pageW: number; pageH: number; index: number;
}) {
  return (
    <svg viewBox={`0 0 ${pageW} ${pageH}`} width={`${pageW / PT}in`} height={`${pageH / PT}in`}
         style={{ display: "block", background: "#fff" }} role="img"
         aria-label={`station command sheet, page ${index + 1}`} data-command-page={index + 1}>
      {items.map((it, i) => {
        if (it.kind === "text") {
          return (
            <text key={i} x={it.x} y={pageH - it.y} fontFamily={HELV} fontSize={it.size}
                  fontWeight={it.bold ? 700 : 400} fill={it.grey ? GREY45 : "#000"}>
              {it.text}
            </text>
          );
        }
        if (it.kind === "line") {
          return <line key={i} x1={it.x1} x2={it.x2} y1={pageH - it.y} y2={pageH - it.y} stroke="rgb(204,204,204)" strokeWidth={1} />;
        }
        return <g key={i} data-code={it.code}><Bars text={it.code} x={it.x} y={pageH - it.y - it.height} module={it.module} height={it.height} /></g>;
      })}
    </svg>
  );
}

export const POINTS_PER_INCH = PT;
