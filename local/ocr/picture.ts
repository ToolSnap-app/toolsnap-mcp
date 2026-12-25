// Pictures of a scanned page for the assistant that called pdf_ocr: some
// pages come out of OCR with words missing or misread, and a model that sees
// the page reads most of them. Nothing here reads text. The page as scanned,
// straightened and the right way up, is cut into strips across it, each small
// enough for a model to see its print at full size.

import { deflateSync } from "node:zlib";
import type { Gray } from "./image.js";

/** Pixels across a strip, and about how many down: the size measured (a quarter of a letter page). */
export const STRIP_WIDTH = 1568;
export const STRIP_HEIGHT = 510;
/** A cut moves up to this share of a strip to fall between two lines. */
const CUT_SHIFT = 0.25;
/** Tried in this order until the page's pictures fit: grey levels go first, size last. */
const SIZES: { width: number; bits: 4 | 2 }[] = [
  { width: STRIP_WIDTH, bits: 4 },
  { width: STRIP_WIDTH, bits: 2 },
  { width: 1120, bits: 2 },
];

const CRC = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});

function chunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.alloc(data.length + 12);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "latin1");
  out.set(data, 8);
  let c = 0xffffffff;
  for (let i = 4; i < data.length + 8; i++) c = CRC[(c ^ out[i]) & 255] ^ (c >>> 8);
  out.writeUInt32BE((c ^ 0xffffffff) >>> 0, data.length + 8);
  return out;
}

/** A grey PNG with 16 or 4 levels. Exported for tests. */
export function toPng(g: Gray, bits: 4 | 2): Uint8Array {
  const top = (1 << bits) - 1, perByte = 8 / bits, row = Math.ceil(g.width / perByte) + 1;
  const raw = new Uint8Array(row * g.height);
  for (let y = 0; y < g.height; y++)
    for (let x = 0; x < g.width; x++) raw[y * row + 1 + Math.floor(x / perByte)] |= Math.round((g.px[y * g.width + x] * top) / 255) << (8 - bits * ((x % perByte) + 1));
  const head = new Uint8Array(13);
  const view = new DataView(head.buffer);
  view.setUint32(0, g.width);
  view.setUint32(4, g.height);
  head[8] = bits;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", deflateSync(raw, { level: 9 })), chunk("IEND", new Uint8Array())]);
}

/** Made `width` pixels wide, each pixel the mean of the ones it covers. Never larger than it was. */
export function shrink(g: Gray, width: number): Gray {
  if (g.width <= width) return g;
  const k = g.width / width, height = Math.max(1, Math.round(g.height / k));
  const px = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const y0 = Math.floor(y * k), y1 = Math.min(g.height, Math.max(y0 + 1, Math.floor((y + 1) * k)));
    for (let x = 0; x < width; x++) {
      const x0 = Math.floor(x * k), x1 = Math.min(g.width, Math.max(x0 + 1, Math.floor((x + 1) * k)));
      let sum = 0;
      for (let v = y0; v < y1; v++) for (let u = x0; u < x1; u++) sum += g.px[v * g.width + u];
      px[y * width + x] = sum / Math.max(1, (y1 - y0) * (x1 - x0));
    }
  }
  return { width, height, px };
}

/**
 * Rows where an image is cut into strips, both ends included: near equal
 * parts, each cut moved to the row with the least print on it, so that no line
 * of text is cut in two. `guide` is the page once cleaned: on the page as
 * scanned, the grain of a shade is on every row. Exported for tests.
 */
export function cutRows(guide: Gray): number[] {
  const { width: w, height: h, px } = guide;
  const n = Math.max(1, Math.round((h * STRIP_WIDTH) / w / STRIP_HEIGHT));
  const print = new Uint32Array(h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (px[y * w + x] < 128) print[y]++;
  const cuts = [0];
  for (let i = 1; i < n; i++) {
    const at = Math.round((h * i) / n);
    let best = at;
    for (let d = 1; d <= (h / n) * CUT_SHIFT; d++) for (const y of [at - d, at + d]) if (print[y] < print[best]) best = y;
    cuts.push(best);
  }
  return [...cuts, h];
}

/** Rows y0 to y1 of an image. */
const rows = (g: Gray, y0: number, y1: number): Gray => ({ width: g.width, height: y1 - y0, px: g.px.subarray(y0 * g.width, y1 * g.width) });

/**
 * The strips of a page as PNG, from top to bottom, at most `maxBytes` in all;
 * null when they do not fit at any size. Each part is one page of the sheet
 * (an open book has two), with the same part once cleaned.
 */
export function stripsOf(parts: { page: Gray; guide: Gray }[], maxBytes: number): Uint8Array[] | null {
  const cut = parts.flatMap(({ page, guide }) => cutRows(guide).flatMap((y, i, all) => (i ? [rows(page, all[i - 1], y)] : [])));
  for (const { width, bits } of SIZES) {
    const out: Uint8Array[] = [];
    let total = 0;
    for (const strip of cut) {
      out.push(toPng(shrink(strip, width), bits));
      total += out[out.length - 1].length;
      if (total > maxBytes) break;
    }
    if (total <= maxBytes) return out;
  }
  return null;
}
