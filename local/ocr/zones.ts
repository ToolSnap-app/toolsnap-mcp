// pdf_ocr: areas of a page that were not read, or were read badly, while the
// page as a whole reads well. The mean confidence cannot show either: words
// Tesseract never saw count for nothing in it, and a dozen bad ones are lost
// among hundreds of good ones. Figures, measured with known text before the
// dot screens were cleaned (clean() in image.ts): with half of a page missing
// its confidence was 94 or 95, and every such page is caught here; none of the
// 24 clean pages is.

import type { Gray } from "./image.js";

export interface ReadWord {
  text: string;
  confidence: number;
  bbox: { x0: number; y0: number; x1: number; y1: number };
}

/** An area of the page as it is read, upright: percentages of its width and height. */
export interface Zone {
  kind: "unread" | "doubtful";
  x: [number, number];
  y: [number, number];
}

/** Side of the cells the page is looked at in: 2 mm at 300 dpi, a letter of body text. */
const CELL = 24;
/** Strokes that start in a cell of print: fewer is paper, a rule or the inside of a picture, more is grain. */
const MIN_STROKES = 8;
const MAX_STROKES = 90;
/** Words under this confidence do not count as having read their place. */
const READ_CONFIDENCE = 30;
/** Unread cells this far apart belong to the same area: the space between two lines of a double-spaced page. */
const JOIN = 3;
/**
 * An area counts from this many cells of print on (three or four lines of
 * text), this many across (2 cm: the fold of a book or the edge of a photocopy
 * is narrower) and down, and this share of its box (a drawing or a frame fills less).
 */
const MIN_CELLS = 300;
const MIN_ACROSS = 10;
const MIN_DOWN = 5;
const MIN_FILL = 0.35;
/** An area of this many cells a side is doubtful when it holds this many words and at least half of them are under this confidence. */
const WINDOW = 20;
const MIN_WORDS = 10;
const DOUBTFUL_SHARE = 0.5;
const DOUBTFUL_CONFIDENCE = 60;

/** The largest area with print and no word on it, and the one with the largest share of badly read words, if any. */
export function weakZones(g: Gray, words: ReadWord[]): Zone[] {
  const { width: w, height: h, px } = g;
  const cols = Math.ceil(w / CELL), rows = Math.ceil(h / CELL);
  const strokes = new Uint16Array(cols * rows), covered = new Uint8Array(cols * rows);
  for (let y = 0; y < h; y++)
    for (let x = 1, i = y * w + 1, r = Math.floor(y / CELL) * cols; x < w; x++, i++) if (px[i] < 128 && px[i - 1] >= 128) strokes[r + Math.floor(x / CELL)]++;
  const real = words.filter((v) => /[\p{L}\p{N}]/u.test(v.text)), pad = CELL / 2;
  for (const { confidence, bbox: b } of real) {
    if (confidence < READ_CONFIDENCE) continue;
    const x0 = Math.max(0, Math.floor((b.x0 - pad) / CELL)), x1 = Math.min(cols - 1, Math.floor((b.x1 + pad) / CELL));
    for (let r = Math.max(0, Math.floor((b.y0 - pad) / CELL)); r <= Math.min(rows - 1, Math.floor((b.y1 + pad) / CELL)); r++) covered.fill(1, r * cols + x0, r * cols + x1 + 1);
  }
  const percent = (from: number, to: number, of: number): [number, number] => [Math.round((100 * from) / of), Math.min(100, Math.round((100 * to) / of))];
  const zones: Zone[] = [];

  // What is left in `open` is print with no word on it; areas are taken out of it one by one.
  const open = strokes.map((n, i) => (n >= MIN_STROKES && n <= MAX_STROKES && !covered[i] ? 1 : 0));
  let largest = 0, unread: Zone | null = null;
  for (let i = 0; i < open.length; i++) {
    if (!open[i]) continue;
    const queue = [i];
    open[i] = 0;
    let x0 = cols, x1 = 0, y0 = rows, y1 = 0;
    for (let k = 0; k < queue.length; k++) {
      const c = queue[k] % cols, r = (queue[k] - c) / cols;
      [x0, x1, y0, y1] = [Math.min(x0, c), Math.max(x1, c + 1), Math.min(y0, r), Math.max(y1, r + 1)];
      for (let y = Math.max(0, r - JOIN); y <= Math.min(rows - 1, r + JOIN); y++)
        for (let j = y * cols + Math.max(0, c - JOIN), end = y * cols + Math.min(cols - 1, c + JOIN); j <= end; j++)
          if (open[j]) {
            open[j] = 0;
            queue.push(j);
          }
    }
    const n = queue.length;
    if (n < MIN_CELLS || n <= largest || x1 - x0 < MIN_ACROSS || y1 - y0 < MIN_DOWN || n < MIN_FILL * (x1 - x0) * (y1 - y0)) continue;
    largest = n;
    unread = { kind: "unread", x: percent(x0, x1, cols), y: percent(y0, y1, rows) };
  }
  if (unread) zones.push(unread);

  let worst = DOUBTFUL_SHARE, doubtful: Zone | null = null;
  for (let r = 0; r < rows; r += WINDOW / 4)
    for (let c = 0; c < cols; c += WINDOW / 4) {
      const here = real.filter(({ bbox: b }) => {
        const x = (b.x0 + b.x1) / 2 / CELL - c, y = (b.y0 + b.y1) / 2 / CELL - r;
        return x >= 0 && x < WINDOW && y >= 0 && y < WINDOW;
      });
      const share = here.filter((v) => v.confidence < DOUBTFUL_CONFIDENCE).length / here.length;
      if (here.length < MIN_WORDS || share < worst || (doubtful && share === worst)) continue;
      worst = share;
      doubtful = { kind: "doubtful", x: percent(c, c + WINDOW, cols), y: percent(r, r + WINDOW, rows) };
    }
  if (doubtful) zones.push(doubtful);
  return zones;
}

/** The areas in words, for the page's note. */
export function zoneNotes(zones: Zone[]): string[] {
  return zones.map(({ kind, x, y }) => {
    const where = `(${x[0]}-${x[1]} % across, ${y[0]}-${y[1]} % down)`;
    return kind === "unread" ? `no word was read in an area with print ${where}: a picture, or text that is missing here` : `many words read badly in one area ${where}: check it against the page`;
  });
}
