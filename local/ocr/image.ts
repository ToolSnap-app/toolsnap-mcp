// pdf_ocr: greyscale page images and the clean-up measured in the OCR phase
// (HALLAZGOS, «Fase OCR»): a 3×3 median against speckle, a contrast stretch
// so a grey photocopy background turns white, and deskew by projection
// profile (Tesseract's own layout analysis loses a page tilted 3°).

export interface Gray {
  width: number;
  height: number;
  px: Uint8Array;
}

/** RGBA (or BGRA: the weights barely differ) to 8-bit grey. */
export function toGray(rgba: Uint8Array, width: number, height: number): Gray {
  const px = new Uint8Array(width * height);
  for (let i = 0, j = 0; i < px.length; i++, j += 4) px[i] = (rgba[j] * 77 + rgba[j + 1] * 150 + rgba[j + 2] * 29) >> 8;
  return { width, height, px };
}

/** Not one pixel darker than white. */
export function isWhite(g: Gray): boolean {
  return g.px.every((v) => v === 255);
}

/** Share of dark pixels (sampled). */
export function inkRatio(g: Gray): number {
  let ink = 0, n = 0;
  for (let i = 0; i < g.px.length; i += 7, n++) if (g.px[i] < 128) ink++;
  return n ? ink / n : 0;
}

/** Side of the cells the paper level is measured in: a letter of body text at 300 dpi. */
const CELL = 24;

/** Calls `each` for every cell with its histogram and its paper level: the 90th percentile of its pixels. */
function eachCell(g: Gray, each: (x0: number, y0: number, x1: number, y1: number, paper: number, hist: Uint16Array) => void): void {
  const { width: w, height: h, px } = g;
  const hist = new Uint16Array(256);
  for (let y0 = 0; y0 < h; y0 += CELL)
    for (let x0 = 0; x0 < w; x0 += CELL) {
      const y1 = Math.min(h, y0 + CELL), x1 = Math.min(w, x0 + CELL);
      hist.fill(0);
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) hist[px[y * w + x]]++;
      let paper = 255;
      for (let acc = hist[255], tenth = (y1 - y0) * (x1 - x0) * 0.1; acc < tenth && paper > 0; ) acc += hist[--paper];
      each(x0, y0, x1, y1, paper, hist);
    }
}

/**
 * Share of pixels at least `contrast` levels darker than the paper around
 * them. Print stands out from its paper; a shadow, a light that falls off
 * across the glass, the grain of a grey scan or the other side showing
 * through do not, whatever their level.
 */
export function printRatio(g: Gray, contrast: number): number {
  let marks = 0;
  eachCell(g, (_x0, _y0, _x1, _y1, paper, hist) => {
    for (let v = 0; v <= paper - contrast; v++) marks += hist[v];
  });
  return g.px.length ? marks / g.px.length : 0;
}

/** Marks up to this much darker than their paper are taken as paper by flatten. */
const PAPER_NOISE = 24;

/**
 * The paper around each mark to white, what stands out from it to black, in
 * place. A cell's paper is the lightest of it and its eight neighbours, so a
 * cell that falls inside the stroke of a large title is not taken for paper.
 */
function flatten(g: Gray): void {
  const { width: w, height: h, px } = g;
  const cols = Math.ceil(w / CELL), rows = Math.ceil(h / CELL), own: number[] = [];
  eachCell(g, (_x0, _y0, _x1, _y1, paper) => void own.push(paper));
  for (let r = 0; r < rows; r++)
    for (let c = 0; c < cols; c++) {
      let paper = 0;
      for (let y = Math.max(0, r - 1); y <= Math.min(rows - 1, r + 1); y++) for (let x = Math.max(0, c - 1); x <= Math.min(cols - 1, c + 1); x++) paper = Math.max(paper, own[y * cols + x]);
      for (let y = r * CELL; y < Math.min(h, (r + 1) * CELL); y++)
        for (let i = y * w + c * CELL; i < y * w + Math.min(w, (c + 1) * CELL); i++) px[i] = 255 - Math.max(0, Math.min(255, Math.round(((paper - px[i] - PAPER_NOISE) * 255) / 56)));
    }
}

/** 3×3 median, in place. */
export function median3(g: Gray): void {
  const { width: w, height: h, px } = g;
  const src = px.slice();
  const win = new Uint8Array(9);
  for (let y = 1; y < h - 1; y++)
    for (let x = 1; x < w - 1; x++) {
      let k = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) win[k++] = src[(y + dy) * w + x + dx];
      win.sort();
      px[y * w + x] = win[4];
    }
}

/** What counts as print: pixels this much darker than the paper around them (see ocr.ts). */
export const PRINT_CONTRAST = 32;
/** With less than this between the 1st and the 99th percentile, and less than this share of print, both percentiles are paper. */
const MIN_SPAN = 80;
const SPARSE_PRINT = 0.01;

/**
 * 1st percentile to black, 99th to white, in place. Skipped on a nearly flat
 * page. When both percentiles are paper, that would turn its grain and shade
 * black and Tesseract would spend its 30 s on them: the paper is flattened
 * instead (third pass, R1). Only then: on a page with a low contrast all over,
 * such as white print on amber, it would lose the text (fourth pass, S1).
 */
export function stretch(g: Gray): void {
  const { px } = g;
  const hist = new Uint32Array(256);
  for (const v of px) hist[v]++;
  const n = px.length;
  let lo = 0, hi = 255, acc = 0;
  for (; lo < 255 && (acc += hist[lo]) < n * 0.01; lo++);
  acc = 0;
  for (; hi > 0 && (acc += hist[hi]) < n * 0.01; hi--);
  if (hi - lo < 16) return;
  if (hi - lo < MIN_SPAN && printRatio(g, PRINT_CONTRAST) < SPARSE_PRINT) return flatten(g);
  const lut = new Uint8Array(256);
  for (let v = 0; v < 256; v++) lut[v] = Math.max(0, Math.min(255, Math.round(((v - lo) * 255) / (hi - lo))));
  for (let i = 0; i < n; i++) px[i] = lut[px[i]];
}

/** Skew in degrees within ±6 (0.1° steps): the angle whose horizontal projection of dark pixels varies most. */
export function skewAngle(g: Gray): number {
  const { width: w, height: h, px } = g;
  const f = 4, sw = Math.floor(w / f), sh = Math.floor(h / f);
  const pts: number[] = [];
  for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) if (px[y * f * w + x * f] < 128) pts.push(x, y);
  if (pts.length < 200) return 0;
  const bins = new Float64Array(sh * 2 + sw * 2);
  const score = (deg: number) => {
    const t = (deg * Math.PI) / 180, s = Math.sin(t), c = Math.cos(t);
    bins.fill(0);
    for (let i = 0; i < pts.length; i += 2) bins[Math.round(pts[i + 1] * c - pts[i] * s + sw)]++;
    let sum = 0, sq = 0;
    for (const v of bins) {
      sum += v;
      sq += v * v;
    }
    return sq - (sum * sum) / bins.length;
  };
  let best = 0, bestS = -1;
  for (let d = -6; d <= 6; d += 0.5) {
    const v = score(d);
    if (v > bestS) [bestS, best] = [v, d];
  }
  for (let d = best - 0.5; d <= best + 0.5; d += 0.1) {
    const v = score(d);
    if (v > bestS) [bestS, best] = [v, d];
  }
  return Math.round(best * 10) / 10;
}

/** Rotated by `deg` about the centre (bilinear), same size, white outside. */
export function rotate(g: Gray, deg: number): Gray {
  const { width: w, height: h, px } = g;
  const t = (deg * Math.PI) / 180, s = Math.sin(t), c = Math.cos(t), cx = w / 2, cy = h / 2;
  const out = new Uint8Array(w * h).fill(255);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const dx = x - cx, dy = y - cy;
      const sx = c * dx + s * dy + cx, sy = -s * dx + c * dy + cy;
      const x0 = Math.floor(sx), y0 = Math.floor(sy);
      if (x0 < 0 || y0 < 0 || x0 >= w - 1 || y0 >= h - 1) continue;
      const fx = sx - x0, fy = sy - y0, i = y0 * w + x0;
      out[y * w + x] = (px[i] * (1 - fx) + px[i + 1] * fx) * (1 - fy) + (px[i + w] * (1 - fx) + px[i + w + 1] * fx) * fy;
    }
  return { width: w, height: h, px: out };
}

/** Turned a quarter clockwise: a (w×h) image becomes (h×w). */
export function quarterTurn(g: Gray): Gray {
  const { width: w, height: h, px } = g;
  const out = new Uint8Array(w * h);
  // out(x', y') = in(x = y', y = h - 1 - x'), out is h wide.
  for (let y2 = 0; y2 < w; y2++) for (let x2 = 0; x2 < h; x2++) out[y2 * h + x2] = px[(h - 1 - x2) * w + y2];
  return { width: h, height: w, px: out };
}

/** A darker cell than this is a photograph or a black border, not print: it counts against the window. */
const MAX_PRINT_INK = 0.4;

/** The part of the page with the most print, at most `side` pixels each way: a sample of its text. */
export function busiestWindow(g: Gray, side: number): Gray {
  const { width: w, height: h, px } = g;
  const cell = 50, cols = Math.floor(w / cell), rows = Math.floor(h / cell);
  const cw = Math.min(cols, Math.floor(side / cell)), ch = Math.min(rows, Math.floor(side / cell));
  if (cw < 1 || ch < 1) return g;
  // Summed-area table of dark pixels per cell (one pixel in four).
  const sat = new Int32Array((cols + 1) * (rows + 1));
  const full = (cell / 2) ** 2;
  for (let r = 0; r < rows; r++) {
    let line = 0;
    for (let c = 0; c < cols; c++) {
      let dark = 0;
      for (let y = r * cell; y < (r + 1) * cell; y += 2) for (let x = c * cell; x < (c + 1) * cell; x += 2) if (px[y * w + x] < 128) dark++;
      line += dark > MAX_PRINT_INK * full ? -dark : dark;
      sat[(r + 1) * (cols + 1) + c + 1] = sat[r * (cols + 1) + c + 1] + line;
    }
  }
  let best = -Infinity, bx = 0, by = 0;
  for (let r = 0; r + ch <= rows; r++)
    for (let c = 0; c + cw <= cols; c++) {
      const v = sat[(r + ch) * (cols + 1) + c + cw] - sat[r * (cols + 1) + c + cw] - sat[(r + ch) * (cols + 1) + c] + sat[r * (cols + 1) + c];
      if (v > best) [best, bx, by] = [v, c * cell, r * cell];
    }
  const width = cw * cell, height = ch * cell;
  const out = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) out.set(px.subarray((by + y) * w + bx, (by + y) * w + bx + width), y * width);
  return { width, height, px: out };
}

/** Binary PGM, which Tesseract's Leptonica reads directly. */
export function toPgm(g: Gray): Uint8Array {
  const head = new TextEncoder().encode(`P5\n${g.width} ${g.height}\n255\n`);
  const out = new Uint8Array(head.length + g.px.length);
  out.set(head);
  out.set(g.px, head.length);
  return out;
}

/** The clean-up of the measured configuration, on a page median3 has already cleaned; returns the skew it removed. */
export function prepare(g: Gray): { image: Gray; skew: number } {
  stretch(g);
  const skew = skewAngle(g);
  // rotate(g, -skew) undoes the measured tilt (checked in local/test/ocr.ts); pdf.ts maps the word boxes back.
  return { image: Math.abs(skew) >= 0.3 ? rotate(g, -skew) : g, skew };
}
