// pdf_ocr: greyscale page images and the clean-up measured in the OCR phase
// (HALLAZGOS, «Fase OCR»): a 3×3 median against speckle, the dots of a screen
// (the shade of a photocopy or a fax) taken out from under the text, even
// grounds under the text (a grey box, the rows of a table) made white, a
// contrast stretch so a grey photocopy background turns white, and deskew by
// projection profile (Tesseract's own layout analysis loses a page tilted 3°).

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

/**
 * A dot screen: how fax machines, photocopiers and printers draw grey with
 * black dots. Tesseract takes a screened box for a picture and drops its text,
 * or misreads the words the dots touch, and the page's confidence does not
 * show it: 95 with half of the page missing. Looked for in tiles of 4 mm (at 300 dpi).
 */
const TILE = 48;
/** A dot is a darkest point with pixels this much lighter within this many pixels up, down, left and right: a stroke goes on in some direction. */
const DOT_CONTRAST = 40;
const DOT_REACH = 4;
/**
 * Dots per tile, averaged over the tiles up to AROUND away, from which they
 * are a screen. Measured: dots of i, points and accents give 22 at most from
 * 8-point print up and 38 on a page of 6-point; screens of 100 to 300 dpi, 65
 * to 960. A printed tint of 120 lines per inch or finer reaches a scanner as an
 * even grey, gives 13 and needs nothing.
 */
export const SCREEN_DOTS = 40;
const AROUND = 2;
/** Blur that melts the dots into an even grey: this share of the distance between them, within these bounds in pixels. */
const BLUR_PITCH = 0.35;
const BLUR_MIN = 1.3;
const BLUR_MAX = 2.1;
/**
 * Once blurred, ink begins half way from the grey to the darkest print around
 * it: lower and the strokes grow fat, higher and thin ones break. As a share
 * of the grey, within these bounds, and with a ramp this wide.
 */
const EDGE_MIN = 0.35;
const EDGE_MAX = 0.5;
const EDGE_WIDTH = 0.3;
/** A screen darker than this may carry light print, which once blurred is at least this much lighter: the grain of the screen itself is not. */
const DARK_SCREEN = 140;
const LIGHT_PRINT = 40;

/** Dots per tile, averaged over the tiles around it. Exported for tests. */
export function dotDensity(g: Gray): { cols: number; rows: number; dots: Uint16Array; mean: Float32Array } {
  const { width: w, height: h, px } = g;
  const cols = Math.ceil(w / TILE), rows = Math.ceil(h / TILE), dots = new Uint16Array(cols * rows), mean = new Float32Array(cols * rows);
  const lighter = (i: number, step: number, bar: number) => {
    for (let k = 1; k <= DOT_REACH; k++) if (px[i + k * step] >= bar) return true;
    return false;
  };
  for (let y = DOT_REACH; y < h - DOT_REACH; y++)
    for (let x = DOT_REACH, i = y * w + x; x < w - DOT_REACH; x++, i++) {
      const v = px[i], bar = v + DOT_CONTRAST;
      if (bar > 255 || px[i - 1] <= v || px[i - w] <= v || px[i + 1] < v || px[i + w] < v) continue;
      if (lighter(i, -1, bar) && lighter(i, 1, bar) && lighter(i, -w, bar) && lighter(i, w, bar)) dots[Math.floor(y / TILE) * cols + Math.floor(x / TILE)]++;
    }
  for (let r = 0; r < rows; r++)
    for (let c = 0; c < cols; c++) {
      let sum = 0, n = 0;
      for (let y = Math.max(0, r - AROUND); y <= Math.min(rows - 1, r + AROUND); y++) for (let x = Math.max(0, c - AROUND); x <= Math.min(cols - 1, c + AROUND); x++, n++) sum += dots[y * cols + x];
      mean[r * cols + c] = sum / n;
    }
  return { cols, rows, dots, mean };
}

/** Gaussian blur of the rows of tiles `wanted` asks for; the others stay 0. */
function blurRows(g: Gray, sigma: number, wanted: (tileRow: number) => boolean): Uint8Array {
  const { width: w, height: h, px } = g;
  const reach = Math.ceil(sigma * 2.6), size = 2 * reach + 1, kernel = Float32Array.from({ length: size }, (_, i) => Math.exp(-((i - reach) ** 2) / (2 * sigma * sigma)));
  const total = kernel.reduce((s, v) => s + v, 0);
  const out = new Uint8Array(w * h), sum = new Float32Array(w);
  // The last rows blurred sideways: the ones a row needs above and below it.
  const across = Array.from({ length: size }, () => ({ y: -1, v: new Float32Array(w) }));
  const row = (y: number): Float32Array => {
    const slot = across[y % size];
    if (slot.y === y) return slot.v;
    slot.y = y;
    for (let x = 0; x < w; x++) {
      let v = 0;
      if (x >= reach && x < w - reach) for (let k = 0, i = y * w + x - reach; k < size; k++, i++) v += kernel[k] * px[i];
      else for (let k = 0; k < size; k++) v += kernel[k] * px[y * w + Math.max(0, Math.min(w - 1, x + k - reach))];
      slot.v[x] = v;
    }
    return slot.v;
  };
  for (let y = 0; y < h; y++) {
    if (!wanted(Math.floor(y / TILE))) continue;
    sum.fill(0);
    for (let k = 0; k < size; k++) {
      const from = row(Math.max(0, Math.min(h - 1, y + k - reach))), f = kernel[k];
      for (let x = 0; x < w; x++) sum[x] += f * from[x];
    }
    for (let x = 0; x < w; x++) out[y * w + x] = sum[x] / (total * total);
  }
  return out;
}

/**
 * The median, and where the page has a dot screen, its text without the dots:
 * blurred until they are an even grey, then that grey to white and what stands
 * out from it to black. The rest of the page is as the median leaves it, to
 * the pixel. In place; returns the share of the page that had a screen.
 */
export function clean(g: Gray): number {
  const { cols, rows, dots, mean } = dotDensity(g);
  const near = new Uint8Array(cols * rows);
  let screens = 0, sum = 0, tiles = 0;
  for (let r = 0; r < rows; r++)
    for (let c = 0; c < cols; c++) {
      if (mean[r * cols + c] < SCREEN_DOTS) continue;
      screens++;
      sum += dots[r * cols + c];
      for (let y = Math.max(0, r - AROUND); y <= Math.min(rows - 1, r + AROUND); y++) near.fill(1, y * cols + Math.max(0, c - AROUND), y * cols + Math.min(cols, c + AROUND + 1));
    }
  if (!screens) {
    median3(g);
    return 0;
  }
  const { width: w, height: h, px } = g;
  const pitch = TILE / Math.sqrt(Math.max(1, sum / screens));
  const rowHas = (r: number) => r >= 0 && r < rows && near.subarray(r * cols, (r + 1) * cols).includes(1);
  const soft = blurRows(g, Math.max(BLUR_MIN, Math.min(BLUR_MAX, BLUR_PITCH * pitch)), (r) => rowHas(r - 1) || rowHas(r) || rowHas(r + 1));
  median3(g);
  // The grey of each tile and where its ink begins, from the tile and its eight neighbours: text covers less than a third of them.
  const grey = new Float32Array(cols * rows), edge = new Float32Array(cols * rows), hist = new Uint32Array(256);
  for (let r = 0; r < rows; r++)
    for (let c = 0; c < cols; c++) {
      if (!near[r * cols + c]) continue;
      hist.fill(0);
      const x0 = Math.max(0, c - 1) * TILE, x1 = Math.min(w, (c + 2) * TILE), y0 = Math.max(0, r - 1) * TILE, y1 = Math.min(h, (r + 2) * TILE);
      for (let y = y0; y < y1; y++) for (let i = y * w + x0; i < y * w + x1; i++) hist[soft[i]]++;
      const level = (share: number) => {
        let v = 0;
        for (let acc = 0; v < 255 && (acc += hist[v]) < (y1 - y0) * (x1 - x0) * share; v++);
        return v;
      };
      const middle = level(0.5);
      // Light print on a dark screen: not this case, Tesseract reads it better as it is.
      if (middle < DARK_SCREEN && level(0.97) - middle > Math.max(LIGHT_PRINT, middle - level(0.03))) near[r * cols + c] = 2;
      const paper = Math.max(60, level(0.7));
      grey[r * cols + c] = paper;
      edge[r * cols + c] = Math.max(EDGE_MIN, Math.min(EDGE_MAX, (0.5 * (paper - level(0.02))) / paper));
    }
  for (let r = 0; r < rows; r++)
    for (let c = 0; c < cols; c++) {
      if (near[r * cols + c] !== 1) continue;
      tiles++;
      // Between the centres of the tiles, so that a shadow that grows across them has no steps.
      const at = (of: Float32Array, y: number, x: number) => of[Math.max(0, Math.min(rows - 1, y)) * cols + Math.max(0, Math.min(cols - 1, x))] || of[r * cols + c];
      for (let y = r * TILE; y < Math.min(h, (r + 1) * TILE); y++) {
        const fy = (y + 0.5) / TILE - 0.5, r0 = Math.floor(fy), ty = fy - r0;
        const column = (of: Float32Array, x: number) => at(of, r0, x) * (1 - ty) + at(of, r0 + 1, x) * ty;
        for (const c0 of [c - 1, c]) {
          const g0 = column(grey, c0), g1 = column(grey, c0 + 1), e0 = column(edge, c0), e1 = column(edge, c0 + 1);
          for (let x = Math.max(c, c0 + 0.5) * TILE, end = Math.min(w, Math.min(c + 1, c0 + 1.5) * TILE); x < end; x++) {
            const tx = (x + 0.5) / TILE - 0.5 - c0, paper = g0 + (g1 - g0) * tx, ink = (paper - soft[y * w + x]) / paper;
            px[y * w + x] = Math.max(0, Math.min(255, Math.round(255 * (0.5 - (ink - e0 - (e1 - e0) * tx) / EDGE_WIDTH))));
          }
        }
      }
    }
  return tiles / (cols * rows);
}

/**
 * An even ground under the text: a box printed in a flat grey, or in a colour
 * that is grey here, the shaded rows of a table, the shade a scanner leaves
 * along the spine. Tesseract tells ink from paper at one level for the whole
 * page (Otsu's), and with little ink on the page that level falls between the
 * ground and the white: the whole box turns black and its text is dropped,
 * with a confidence of 96 on the page. Looked for in the same cells as the paper.
 *
 * A ground is this much darker than the page's paper, and not so dark that
 * black print would not stand out on it.
 */
const GROUND_BELOW = 0.9;
const GROUND_DARKEST = 60;
/** From one cell to the next it changes by at most this many levels: a shade may grow across the page, a box ends at once. */
const GROUND_STEP = 10;
/**
 * It is even: in a quarter of its cells, those with little or no print, this
 * share of the pixels that are not print is within 2 levels of the commonest
 * one. Measured: printed boxes and the shades of a scanner 0.64 to 1, old
 * yellowed paper 0.46 to 0.61, photographs and large letters 0.1 to 0.5.
 */
const GROUND_EVEN = 0.62;
const EVEN_SPAN = 2;
/** And there is dark print on it, in some cells but not in all of them: with none it is a bar, a letter or the lid of the scanner; in all, a dot screen. */
const GROUND_CELLS = 12;
const PRINT_CELLS = 6;
const MAX_PRINT_CELLS = 0.97;
/** Print on a ground is this much darker than it; light print, such as the white title of a box, this much lighter. */
const DARK_PRINT = 50;
const PALE_PRINT = 40;
/** Levels this share below the ground are its grain, and turn white with it. */
const GROUND_GRAIN = 0.06;
/**
 * White cells next to a ground are paper, such as the field of a form, or the
 * strokes of a large light title. Paper is clean, with less than this share of
 * its pixels as grey as a ground, in a quarter of its cells, and it has print
 * on it, or a place three cells wide and high, or the shape of a field: a full
 * rectangle no higher than wide.
 */
const PAPER_GREY = 0.15;
const FIELD_FILL = 0.8;
/** A quarter of a ground at Tesseract's level, or up to this many levels above it, puts the page at risk: its grain would fall below. */
const LEVEL_MARGIN = 10;

/** Levels of the 1st and the 99th percentile, and the histogram. */
function ends({ px }: Gray): { lo: number; hi: number; hist: Uint32Array } {
  const hist = new Uint32Array(256);
  for (const v of px) hist[v]++;
  let lo = 0, hi = 255;
  for (let acc = 0; lo < 255 && (acc += hist[lo]) < px.length * 0.01; lo++);
  for (let acc = 0; hi > 0 && (acc += hist[hi]) < px.length * 0.01; hi--);
  return { lo, hi, hist };
}

/** The level at which Tesseract will tell ink from paper once `stretch` has cut the page at its two ends (Otsu's method). */
function inkLevel(g: Gray): number {
  const { lo, hi, hist } = ends(g), n = g.px.length;
  let sum = 0;
  hist.forEach((c, v) => (sum += c * Math.max(lo, Math.min(hi, v))));
  let level = lo, best = 0;
  for (let v = 0, below = 0, dark = 0; v < hi; v++) {
    below += hist[v];
    dark += hist[v] * Math.max(lo, v);
    if (v < lo || !below || below === n) continue;
    const between = below * (n - below) * (dark / below - (sum - dark) / (n - below)) ** 2;
    if (between > best) [best, level] = [between, v];
  }
  return level;
}

/**
 * Even grounds with dark print on them to the white of the page, in place, if
 * Tesseract would take them for ink; any other page is left as it is, to the
 * pixel. Light print on such a ground turns dark. A box with only light print
 * is no case for this: Tesseract reads it well as it is. Returns the share of
 * the page that was lightened.
 */
export function lighten(g: Gray): number {
  const { width: w, height: h, px } = g;
  const cols = Math.ceil(w / CELL), rows = Math.ceil(h / CELL), n = cols * rows;
  const level = new Uint8Array(n), even = new Float32Array(n), grey = new Float32Array(n), dark = new Uint8Array(n), black = new Uint8Array(n), pale = new Uint8Array(n);
  let k = 0;
  eachCell(g, (x0, y0, x1, y1, _paper, hist) => {
    const size = (x1 - x0) * (y1 - y0);
    // The commonest level, with those next to it.
    let most = 0, at = 0;
    for (let v = -EVEN_SPAN, run = 0; v < 256; v++) {
      run += (hist[v + EVEN_SPAN] ?? 0) - (hist[v - EVEN_SPAN - 1] ?? 0);
      if (v >= GROUND_DARKEST && run >= most) [most, at] = [run, v];
    }
    const count = (from: number, to: number) => {
      let c = 0;
      for (let v = from; v < to; v++) c += hist[v];
      return c / size;
    };
    const ink = count(0, at - DARK_PRINT);
    level[k] = most > 0.1 * size ? at : 0;
    even[k] = most / size / (1 - ink);
    dark[k] = ink > 0.03 ? 1 : 0;
    black[k] = count(0, GROUND_DARKEST) > 0.03 ? 1 : 0;
    grey[k] = count(GROUND_DARKEST, Math.floor(GROUND_BELOW * at));
    pale[k++] = count(at + PALE_PRINT, 256) > 0.06 ? 1 : 0;
  });
  // The page's paper: the lightest level that a twentieth of its cells reach.
  const white = level.slice().sort()[Math.floor(n * 0.95)], top = GROUND_BELOW * white;
  // A cell and those that touch it: nine, or fewer at the edge of the page.
  const around = (i: number) => {
    const c = i % cols, r = (i - c) / cols, near: number[] = [];
    for (let y = Math.max(0, r - 1); y <= Math.min(rows - 1, r + 1); y++) for (let x = Math.max(0, c - 1); x <= Math.min(cols - 1, c + 1); x++) near.push(y * cols + x);
    return near;
  };
  const isClean = (i: number) => level[i] >= top && grey[i] < PAPER_GREY;
  const span = (of: number[]) => of.reduce((m, v) => Math.max(m, v), 0) - of.reduce((m, v) => Math.min(m, v), n) + 1;
  const seen = new Uint8Array(n), ground = new Uint8Array(n), paper = new Uint8Array(n);
  const limit = inkLevel(g) + LEVEL_MARGIN;
  let cells = 0, atRisk = false;
  for (let i = 0; i < n; i++) {
    if (seen[i] || !level[i]) continue;
    const isPaper = level[i] >= top, group = [i];
    seen[i] = 1;
    for (const a of group)
      for (const b of around(a)) {
        if (seen[b] || !level[b] || level[b] >= top !== isPaper || (!isPaper && Math.abs(level[a] - level[b]) > GROUND_STEP)) continue;
        seen[b] = 1;
        group.push(b);
      }
    if (isPaper) {
      const blank = group.filter(isClean), xs = group.map((a) => a % cols), ys = group.map((a) => Math.floor(a / cols));
      const wide = span(xs), high = span(ys);
      const field = wide >= high && group.length >= FIELD_FILL * wide * high;
      if (blank.length * 4 >= group.length && (field || blank.some((a) => black[a] || around(a).filter(isClean).length === 9))) for (const a of group) paper[a] = 1;
      continue;
    }
    const print = group.reduce((s, a) => s + dark[a], 0);
    if (group.length < GROUND_CELLS || print < PRINT_CELLS || print > MAX_PRINT_CELLS * group.length) continue;
    if (group.filter((a) => even[a] >= GROUND_EVEN).length * 4 < group.length) continue;
    cells += group.length;
    atRisk ||= group.filter((a) => level[a] <= limit).length * 4 >= group.length;
    for (const a of group) ground[a] = 1;
  }
  if (!atRisk) return 0;
  const lut = new Uint8Array(256);
  for (let i = 0; i < n; i++) {
    // The cells next to a ground hold its edge.
    let from = ground[i] ? level[i] : 0, nearPaper = false, nearPale = pale[i] === 1 || level[i] >= top;
    for (const j of around(i)) {
      if (paper[j]) nearPaper = true;
      if (!ground[j]) continue;
      if (!ground[i]) from = Math.max(from, level[j]);
      if (pale[j]) nearPale = true;
    }
    if (!from) continue;
    // Up to the ground, print and its edges keep their share of the light. What is lighter is paper past the edge or light print, which turns dark.
    const lightPrint = nearPale && !nearPaper;
    for (let v = 0; v < 256; v++) {
      if (v <= from) lut[v] = Math.min(white, Math.round((v * white) / (from * (1 - GROUND_GRAIN))));
      else lut[v] = lightPrint ? Math.max(0, Math.round((white * (white - v)) / (white - from))) : Math.max(v, white);
    }
    const c = i % cols, r = (i - c) / cols;
    for (let y = r * CELL; y < Math.min(h, (r + 1) * CELL); y++) for (let p = y * w + c * CELL, end = y * w + Math.min(w, (c + 1) * CELL); p < end; p++) px[p] = lut[px[p]];
  }
  return cells / n;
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
  const { px } = g, { lo, hi } = ends(g);
  if (hi - lo < 16) return;
  if (hi - lo < MIN_SPAN && printRatio(g, PRINT_CONTRAST) < SPARSE_PRINT) return flatten(g);
  const lut = new Uint8Array(256);
  for (let v = 0; v < 256; v++) lut[v] = Math.max(0, Math.min(255, Math.round(((v - lo) * 255) / (hi - lo))));
  for (let i = 0; i < px.length; i++) px[i] = lut[px[i]];
}

/** Skew in degrees within ±6 (0.1° steps): the angle whose horizontal projection of dark pixels varies most. */
export function skewAngle(g: Gray): number {
  return tilt(g).skew;
}

/** The skew, and how much the projection varies at any angle: the sharper the lines of text, the more. */
function tilt(g: Gray): { skew: number; score: (deg: number) => number } {
  const { width: w, height: h, px } = g;
  const f = 4, sw = Math.floor(w / f), sh = Math.floor(h / f);
  const pts: number[] = [];
  for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) if (px[y * f * w + x * f] < 128) pts.push(x, y);
  if (pts.length < 200) return { skew: 0, score: () => 0 };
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
  return { skew: Math.round(best * 10) / 10, score };
}

/** Two book pages on one sheet: the column between them, and the tilt of each. */
export interface Spread {
  split: number;
  skews: [number, number];
}

/** The gap between two book pages is at least this wide, in pixels, and lies in the middle part of the sheet. */
const GUTTER = 40;
const GUTTER_FROM = 0.38;
/** It crosses at most this share of the strokes an average column of the sheet does: white, or the black of the fold, never text. */
const GUTTER_STROKES = 0.2;
/** Two pages this many degrees apart are straightened one by one: Tesseract reads a sheet with one slope for all its lines. */
const SPREAD_TILT = 0.5;
/** And only if their lines get this much sharper than with one angle for both. */
const SPREAD_GAIN = 1.1;

/** Columns x0 to x1 of an image. */
export function columns(g: Gray, x0: number, x1: number): Gray {
  const width = x1 - x0, px = new Uint8Array(width * g.height);
  for (let y = 0; y < g.height; y++) px.set(g.px.subarray(y * g.width + x0, y * g.width + x1), y * width);
  return { width, height: g.height, px };
}

/** A sheet wider than tall that holds two pages with different tilts, as a book opened on the glass gives; null for anything else. */
export function findSpread(g: Gray): Spread | null {
  const { width: w, height: h, px } = g;
  if (w < h * 1.1) return null;
  // How many strokes each column crosses.
  const strokes = new Uint32Array(w);
  for (let y = 1; y < h; y++) for (let x = 0, i = y * w; x < w; x++, i++) if (px[i] < 128 !== px[i - w] < 128) strokes[x]++;
  let split = 0, least = Infinity;
  for (let x = Math.floor(w * GUTTER_FROM); x + GUTTER <= w * (1 - GUTTER_FROM); x++) {
    let n = 0;
    for (let k = 0; k < GUTTER; k++) n += strokes[x + k];
    if (n < least) [least, split] = [n, x + GUTTER / 2];
  }
  if (!split || least / GUTTER > (GUTTER_STROKES * strokes.reduce((a, b) => a + b, 0)) / w) return null;
  const left = tilt(columns(g, 0, split)), right = tilt(columns(g, split, w));
  if (Math.abs(left.skew - right.skew) < SPREAD_TILT) return null;
  const one = tilt(g).skew;
  if (left.score(left.skew) + right.score(right.skew) < SPREAD_GAIN * (left.score(one) + right.score(one))) return null;
  return { split, skews: [left.skew, right.skew] };
}

/** Each page of a spread straightened about its own centre, in an image of the same size. */
export function straightenSpread(g: Gray, { split, skews }: Spread): Gray {
  const px = new Uint8Array(g.width * g.height);
  for (const [k, x0, x1] of [[0, 0, split], [1, split, g.width]]) {
    const half = rotate(columns(g, x0, x1), -skews[k]);
    for (let y = 0; y < g.height; y++) px.set(half.px.subarray(y * half.width, (y + 1) * half.width), y * g.width + x0);
  }
  return { width: g.width, height: g.height, px };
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

/** A tilt under this many degrees is left as it is. */
export const MIN_SKEW = 0.3;

/** The rest of the clean-up of the measured configuration, on a page `clean` has already been through; returns the skew it removed. */
export function prepare(g: Gray): { image: Gray; skew: number } {
  lighten(g);
  stretch(g);
  const skew = skewAngle(g);
  // rotate(g, -skew) undoes the measured tilt (checked in local/test/ocr.ts); pdf.ts maps the word boxes back.
  return { image: Math.abs(skew) >= MIN_SKEW ? rotate(g, -skew) : g, skew };
}
