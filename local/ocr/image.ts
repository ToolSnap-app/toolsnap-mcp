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

/** 1st percentile to black, 99th to white, in place. Skipped on a nearly flat page. */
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

/** The clean-up of the measured configuration; returns the skew it removed. */
export function prepare(g: Gray): { image: Gray; skew: number } {
  median3(g);
  stretch(g);
  const skew = skewAngle(g);
  // rotate(g, -skew) undoes the measured tilt (checked in local/test/ocr.ts); pdf.ts maps the word boxes back.
  return { image: Math.abs(skew) >= 0.3 ? rotate(g, -skew) : g, skew };
}
