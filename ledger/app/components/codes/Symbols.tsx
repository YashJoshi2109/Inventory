import type { LabelFace, LinearCode, MatrixCode } from "../../../service/codes.ts";
import { CODE128_QUIET_MODULES, QR_QUIET_MODULES, code128Path, qrPath } from "../../../service/codes.ts";

/**
 * Barcodes as SVG. One module is one user unit, so the symbol scales to any
 * size without resampling, and `crispEdges` keeps a printed bar a whole number
 * of printer dots. Always black on white: a scanner reads contrast, not a
 * theme, so these stay paper-coloured in dark mode too.
 */

export function Code128Svg({
  code, height = 40, className, style,
}: { code: LinearCode; height?: number; className?: string; style?: React.CSSProperties }) {
  const q = CODE128_QUIET_MODULES;
  const w = code.symbol.modules + q * 2;
  return (
    <svg
      role="img"
      aria-label={`${code.symbology === "gs1-128" ? "GS1-128" : "Code 128"} barcode ${code.human}`}
      viewBox={`0 0 ${w} ${height}`}
      preserveAspectRatio="none"
      shapeRendering="crispEdges"
      className={className}
      style={{ display: "block", background: "#fff", ...style }}
    >
      <path d={code128Path(code.symbol, height, q)} fill="#000" />
    </svg>
  );
}

export function QrSvg({
  code, className, style, quiet = QR_QUIET_MODULES, label,
}: { code: MatrixCode; className?: string; style?: React.CSSProperties; quiet?: number; label?: string }) {
  const n = code.symbol.size + quiet * 2;
  return (
    <svg
      role="img"
      aria-label={label ?? `QR code ${code.payload}`}
      viewBox={`0 0 ${n} ${n}`}
      shapeRendering="crispEdges"
      className={className}
      style={{ display: "block", background: "#fff", ...style }}
    >
      <path d={qrPath(code.symbol, quiet)} fill="#000" />
    </svg>
  );
}

/**
 * A label as it comes off the printer: white stock, its title, a QR at the
 * top right, and the linear barcode across the bottom with its text under it.
 * Sized in millimetres so the same drawing is the screen preview and the
 * printed sheet. The proportions follow the reference station's 2.625 x 1 in
 * place labels and grow with the stock.
 */
export function LabelArt({
  face, width, height, showQr = true,
}: { face: LabelFace; width: number; height: number; showQr?: boolean }) {
  const pad = Math.max(1.4, height * 0.06);
  const band = height * 0.5;                      // title + QR band
  const qrSize = showQr && face.qr ? band : 0;
  const textW = width - pad * 2 - (qrSize ? qrSize + pad : 0);
  const shortTitle = face.title.length <= 6;
  let titleSize = shortTitle ? band * 0.62 : band * 0.3;
  titleSize = Math.min(titleSize, textW / (Math.max(face.title.length, 1) * 0.58));
  titleSize = Math.max(titleSize, height * 0.085);
  const subSize = Math.max(height * 0.08, 1.9);
  const humanSize = Math.max(height * 0.075, 1.8);
  const barTop = pad + band + height * 0.04;
  const barH = height - barTop - pad - humanSize * 1.25;
  const fitText = (text: string, size: number, room: number) => {
    const est = text.length * size * 0.56;
    return est > room ? { textLength: room, lengthAdjust: "spacingAndGlyphs" as const } : {};
  };
  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      width={`${width}mm`}
      height={`${height}mm`}
      style={{ display: "block", background: "#fff", color: "#000" }}
      role="img"
      aria-label={`${face.title} label, ${face.code}`}
      data-label={face.code}
    >
      <text
        x={pad}
        y={pad + titleSize * 0.82}
        fontFamily="Outfit, Helvetica, Arial, sans-serif"
        fontWeight={700}
        fontSize={titleSize}
        fill="#000"
        {...fitText(face.title, titleSize, textW)}
      >
        {face.title}
      </text>
      {face.subtitle && (
        <text
          x={pad}
          y={pad + titleSize * 0.82 + subSize * 1.35}
          fontFamily="Outfit, Helvetica, Arial, sans-serif"
          fontSize={subSize}
          fill="#333"
          {...fitText(face.subtitle, subSize, textW)}
        >
          {face.subtitle}
        </text>
      )}
      {qrSize > 0 && face.qr && (
        <svg x={width - pad - qrSize} y={pad} width={qrSize} height={qrSize}
             viewBox={`0 0 ${face.qr.symbol.size + 4} ${face.qr.symbol.size + 4}`} shapeRendering="crispEdges">
          <path d={qrPath(face.qr.symbol, 2)} fill="#000" />
        </svg>
      )}
      {face.linear && barH > 2 && (() => {
        const q = CODE128_QUIET_MODULES;
        const modules = face.linear.symbol.modules + q * 2;
        const room = width - pad * 2;
        const module = Math.min(room / modules, 0.5);
        const w = module * modules;
        return (
          <svg x={(width - w) / 2} y={barTop} width={w} height={barH}
               viewBox={`0 0 ${modules} 10`} preserveAspectRatio="none" shapeRendering="crispEdges">
            <path d={code128Path(face.linear.symbol, 10, q)} fill="#000" />
          </svg>
        );
      })()}
      {face.linear && (
        <text
          x={width / 2}
          y={height - pad}
          textAnchor="middle"
          fontFamily="'JetBrains Mono', Menlo, Consolas, monospace"
          fontSize={humanSize}
          fill="#000"
          {...fitText(face.linear.human, humanSize, width - pad * 2)}
        >
          {face.linear.human}
        </text>
      )}
    </svg>
  );
}
