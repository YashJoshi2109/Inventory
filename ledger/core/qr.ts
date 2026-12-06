/**
 * QR Code symbol encoder (ISO/IEC 18004), model 2, error correction level M.
 *
 * Pure and dependency-free, for the same reason as code128.ts: the offline
 * program draws its own labels and may not fetch a library to do it. The
 * structure follows Project Nayuki's reference QR generator (MIT licence),
 * cut down to what a lab label needs: alphanumeric and byte modes, versions
 * 1 to 10 (up to 213 bytes at level M, far beyond a place code or a GS1
 * Digital Link), level M as the cloud app's label service uses
 * (qrcode.constants.ERROR_CORRECT_M).
 *
 * Every symbol this produces is decoded again by ZXing in
 * core/__tests__/codes.roundtrip.test.ts, so a slip in a table below fails a
 * test rather than a scan at the shelf.
 */

export interface QrSymbol {
  text: string;
  version: number;
  /** Modules per side, quiet zone excluded. */
  size: number;
  /** modules[y][x], true = dark. */
  modules: boolean[][];
  mask: number;
}

/** Level M, versions 1..10: ECC codewords per block, and the number of blocks. */
const ECC_PER_BLOCK_M = [-1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26];
const BLOCKS_M = [-1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5];
const MAX_VERSION = 10;
/** Format-information bits for level M. */
const ECL_FORMAT_BITS_M = 0;

const ALNUM = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:";

/** The quiet zone each side, in modules (ISO/IEC 18004: 4). */
export const QR_QUIET_MODULES = 4;

function rawDataModules(ver: number): number {
  let result = (16 * ver + 128) * ver + 64;
  if (ver >= 2) {
    const numAlign = Math.floor(ver / 7) + 2;
    result -= (25 * numAlign - 10) * numAlign - 55;
    if (ver >= 7) result -= 36;
  }
  return result;
}

function dataCodewords(ver: number): number {
  return Math.floor(rawDataModules(ver) / 8) - ECC_PER_BLOCK_M[ver] * BLOCKS_M[ver];
}

// -- segment encoding --------------------------------------------------------

type Bits = number[];

function appendBits(bits: Bits, value: number, len: number): void {
  for (let i = len - 1; i >= 0; i--) bits.push((value >>> i) & 1);
}

function utf8(text: string): number[] {
  return Array.from(new TextEncoder().encode(text));
}

interface Segment { mode: "alnum" | "byte"; count: number; bits: Bits }

function makeSegment(text: string): Segment {
  if ([...text].every((c) => ALNUM.includes(c))) {
    const bits: Bits = [];
    let i = 0;
    for (; i + 2 <= text.length; i += 2) {
      appendBits(bits, ALNUM.indexOf(text[i]) * 45 + ALNUM.indexOf(text[i + 1]), 11);
    }
    if (i < text.length) appendBits(bits, ALNUM.indexOf(text[i]), 6);
    return { mode: "alnum", count: text.length, bits };
  }
  const bytes = utf8(text);
  const bits: Bits = [];
  for (const b of bytes) appendBits(bits, b, 8);
  return { mode: "byte", count: bytes.length, bits };
}

function countBits(mode: Segment["mode"], ver: number): number {
  // Versions 1-9 and 10-26 (the only two bands this encoder reaches).
  if (mode === "alnum") return ver <= 9 ? 9 : 11;
  return ver <= 9 ? 8 : 16;
}

// -- Reed-Solomon over GF(256), polynomial 0x11D ------------------------------

function gfMultiply(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z & 0xff;
}

function rsDivisor(degree: number): number[] {
  const result = new Array<number>(degree).fill(0);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < result.length; j++) {
      result[j] = gfMultiply(result[j], root);
      if (j + 1 < result.length) result[j] ^= result[j + 1];
    }
    root = gfMultiply(root, 0x02);
  }
  return result;
}

function rsRemainder(data: readonly number[], divisor: readonly number[]): number[] {
  const result = divisor.map(() => 0);
  for (const b of data) {
    const factor = b ^ (result.shift() as number);
    result.push(0);
    divisor.forEach((coef, i) => { result[i] ^= gfMultiply(coef, factor); });
  }
  return result;
}

function addEccAndInterleave(data: number[], ver: number): number[] {
  const numBlocks = BLOCKS_M[ver];
  const blockEccLen = ECC_PER_BLOCK_M[ver];
  const rawCodewords = Math.floor(rawDataModules(ver) / 8);
  const numShortBlocks = numBlocks - (rawCodewords % numBlocks);
  const shortBlockLen = Math.floor(rawCodewords / numBlocks);
  const divisor = rsDivisor(blockEccLen);
  const blocks: number[][] = [];
  for (let i = 0, k = 0; i < numBlocks; i++) {
    const dat = data.slice(k, k + shortBlockLen - blockEccLen + (i < numShortBlocks ? 0 : 1));
    k += dat.length;
    const ecc = rsRemainder(dat, divisor);
    if (i < numShortBlocks) dat.push(0);
    blocks.push(dat.concat(ecc));
  }
  const result: number[] = [];
  for (let i = 0; i < blocks[0].length; i++) {
    blocks.forEach((block, j) => {
      if (i !== shortBlockLen - blockEccLen || j >= numShortBlocks) result.push(block[i]);
    });
  }
  return result;
}

// -- the matrix -------------------------------------------------------------

class Matrix {
  readonly modules: boolean[][];
  readonly isFunction: boolean[][];
  constructor(readonly size: number) {
    this.modules = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
    this.isFunction = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  }
  setFunction(x: number, y: number, dark: boolean): void {
    this.modules[y][x] = dark;
    this.isFunction[y][x] = true;
  }
}

function alignmentPositions(ver: number): number[] {
  if (ver === 1) return [];
  const numAlign = Math.floor(ver / 7) + 2;
  const step = Math.ceil((ver * 4 + 4) / (numAlign * 2 - 2)) * 2;
  const result = [6];
  for (let pos = ver * 4 + 17 - 7; result.length < numAlign; pos -= step) result.splice(1, 0, pos);
  return result;
}

function drawFinder(m: Matrix, x: number, y: number): void {
  for (let dy = -4; dy <= 4; dy++) {
    for (let dx = -4; dx <= 4; dx++) {
      const dist = Math.max(Math.abs(dx), Math.abs(dy));
      const xx = x + dx, yy = y + dy;
      if (xx >= 0 && xx < m.size && yy >= 0 && yy < m.size) m.setFunction(xx, yy, dist !== 2 && dist !== 4);
    }
  }
}

function drawAlignment(m: Matrix, x: number, y: number): void {
  for (let dy = -2; dy <= 2; dy++) {
    for (let dx = -2; dx <= 2; dx++) m.setFunction(x + dx, y + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
  }
}

function bit(x: number, i: number): boolean {
  return ((x >>> i) & 1) !== 0;
}

function drawFormatBits(m: Matrix, mask: number): void {
  const data = (ECL_FORMAT_BITS_M << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  const bits = ((data << 10) | rem) ^ 0x5412;
  for (let i = 0; i <= 5; i++) m.setFunction(8, i, bit(bits, i));
  m.setFunction(8, 7, bit(bits, 6));
  m.setFunction(8, 8, bit(bits, 7));
  m.setFunction(7, 8, bit(bits, 8));
  for (let i = 9; i < 15; i++) m.setFunction(14 - i, 8, bit(bits, i));
  for (let i = 0; i < 8; i++) m.setFunction(m.size - 1 - i, 8, bit(bits, i));
  for (let i = 8; i < 15; i++) m.setFunction(8, m.size - 15 + i, bit(bits, i));
  m.setFunction(8, m.size - 8, true);   // the dark module
}

function drawVersion(m: Matrix, ver: number): void {
  if (ver < 7) return;
  let rem = ver;
  for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
  const bits = (ver << 12) | rem;
  for (let i = 0; i < 18; i++) {
    const b = bit(bits, i);
    const a = m.size - 11 + (i % 3);
    const c = Math.floor(i / 3);
    m.setFunction(a, c, b);
    m.setFunction(c, a, b);
  }
}

function drawFunctionPatterns(m: Matrix, ver: number): void {
  for (let i = 0; i < m.size; i++) {
    m.setFunction(6, i, i % 2 === 0);
    m.setFunction(i, 6, i % 2 === 0);
  }
  drawFinder(m, 3, 3);
  drawFinder(m, m.size - 4, 3);
  drawFinder(m, 3, m.size - 4);
  const pos = alignmentPositions(ver);
  const n = pos.length;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === n - 1) || (i === n - 1 && j === 0)) continue;
      drawAlignment(m, pos[i], pos[j]);
    }
  }
  drawFormatBits(m, 0);
  drawVersion(m, ver);
}

function drawCodewords(m: Matrix, data: number[]): void {
  let i = 0;
  for (let right = m.size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < m.size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? m.size - 1 - vert : vert;
        if (!m.isFunction[y][x] && i < data.length * 8) {
          m.modules[y][x] = bit(data[i >>> 3], 7 - (i & 7));
          i++;
        }
      }
    }
  }
}

function maskBit(mask: number, x: number, y: number): boolean {
  switch (mask) {
    case 0: return (x + y) % 2 === 0;
    case 1: return y % 2 === 0;
    case 2: return x % 3 === 0;
    case 3: return (x + y) % 3 === 0;
    case 4: return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
    case 5: return ((x * y) % 2) + ((x * y) % 3) === 0;
    case 6: return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
    default: return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
  }
}

function applyMask(m: Matrix, mask: number): void {
  for (let y = 0; y < m.size; y++) {
    for (let x = 0; x < m.size; x++) {
      if (!m.isFunction[y][x] && maskBit(mask, x, y)) m.modules[y][x] = !m.modules[y][x];
    }
  }
}

/**
 * The standard's penalty score (N1 runs, N2 blocks, N3 finder look-alikes, N4
 * balance). Any mask decodes; the lowest score just reads most reliably.
 */
function penalty(m: Matrix): number {
  const n = m.size;
  let score = 0;
  // A finder look-alike (dark 1:1:3:1:1 with four light modules beside it)
  // counted from a history of run lengths, with the quiet zone counted as
  // light, as the reference generator does.
  const addHistory = (run: number, h: number[]) => {
    if (h[0] === 0) run += n;
    h.pop();
    h.unshift(run);
  };
  const countFinders = (h: number[]) => {
    const r = h[1];
    const core = r > 0 && h[2] === r && h[3] === r * 3 && h[4] === r && h[5] === r;
    return (core && h[0] >= r * 4 && h[6] >= r ? 1 : 0) + (core && h[6] >= r * 4 && h[0] >= r ? 1 : 0);
  };
  const line = (get: (i: number) => boolean) => {
    let runColor = false;
    let run = 0;
    const h = [0, 0, 0, 0, 0, 0, 0];
    for (let i = 0; i < n; i++) {
      if (get(i) === runColor) {
        run++;
        if (run === 5) score += 3;
        else if (run > 5) score++;
      } else {
        addHistory(run, h);
        if (!runColor) score += countFinders(h) * 40;
        runColor = get(i);
        run = 1;
      }
    }
    if (runColor) { addHistory(run, h); run = 0; }
    run += n;
    addHistory(run, h);
    score += countFinders(h) * 40;
  };
  for (let y = 0; y < n; y++) line((x) => m.modules[y][x]);
  for (let x = 0; x < n; x++) line((y) => m.modules[y][x]);
  let dark = 0;
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const c = m.modules[y][x];
      if (c) dark++;
      if (x < n - 1 && y < n - 1 && c === m.modules[y][x + 1] && c === m.modules[y + 1][x] && c === m.modules[y + 1][x + 1]) {
        score += 3;
      }
    }
  }
  const total = n * n;
  score += Math.max(0, Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1) * 10;
  return score;
}

/** The smallest version (1..10) that holds `text` at level M, or null. */
function fitVersion(seg: Segment): number | null {
  for (let ver = 1; ver <= MAX_VERSION; ver++) {
    const needed = 4 + countBits(seg.mode, ver) + seg.bits.length;
    if (needed <= dataCodewords(ver) * 8) return ver;
  }
  return null;
}

/** True when `text` fits a level-M symbol of version 10 or below. */
export function qrFits(text: string): boolean {
  return text.length > 0 && fitVersion(makeSegment(text)) !== null;
}

/** Encode `text` as a QR Code at level M, in the smallest version that holds it. */
export function encodeQr(text: string): QrSymbol {
  if (!text) throw new Error("a QR code needs some text");
  const seg = makeSegment(text);
  const ver = fitVersion(seg);
  if (ver === null) throw new Error(`too long for a label QR code (${text.length} characters)`);

  const capacity = dataCodewords(ver) * 8;
  const bits: Bits = [];
  appendBits(bits, seg.mode === "alnum" ? 0x2 : 0x4, 4);
  appendBits(bits, seg.count, countBits(seg.mode, ver));
  bits.push(...seg.bits);
  appendBits(bits, 0, Math.min(4, capacity - bits.length));
  appendBits(bits, 0, (8 - (bits.length % 8)) % 8);
  for (let pad = 0xec; bits.length < capacity; pad ^= 0xec ^ 0x11) appendBits(bits, pad, 8);
  const data: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    data.push(b);
  }

  const size = ver * 4 + 17;
  const m = new Matrix(size);
  drawFunctionPatterns(m, ver);
  drawCodewords(m, addEccAndInterleave(data, ver));

  let best = 0;
  let bestScore = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    applyMask(m, mask);
    drawFormatBits(m, mask);
    const s = penalty(m);
    if (s < bestScore) { best = mask; bestScore = s; }
    applyMask(m, mask);     // XOR undoes it
  }
  applyMask(m, best);
  drawFormatBits(m, best);
  return { text, version: ver, size, modules: m.modules.map((row) => row.slice()), mask: best };
}

/** SVG path data for the dark modules, one module = one user unit, offset by `quiet`. */
export function qrPath(symbol: QrSymbol, quiet = QR_QUIET_MODULES): string {
  const parts: string[] = [];
  symbol.modules.forEach((row, y) => {
    let x = 0;
    while (x < row.length) {
      if (!row[x]) { x++; continue; }
      let w = 1;
      while (x + w < row.length && row[x + w]) w++;
      parts.push(`M${x + quiet} ${y + quiet}h${w}v1h-${w}z`);
      x += w;
    }
  });
  return parts.join("");
}
