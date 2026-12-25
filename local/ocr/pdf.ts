// pdf_ocr: the searchable PDF. The original pages stay exactly as they are;
// on each recognised page every word is written in Helvetica with text render
// mode 3 (invisible), sized and stretched to cover the printed word, so
// search and selection land on it (49 of 50 words in the OCR phase test).
//
// Word boxes come in the pixels of the cleaned-up image (deskewed by
// `skew` degrees, `scale` pixels per point). They are mapped back through the
// inverse rotation, then from the page as displayed to PDF user space, which
// handles /Rotate and a CropBox that does not start at 0,0.

import { ParseSpeeds, PDFDocument, PDFNumber, PDFOperator, StandardFonts, beginText, endText, popGraphicsState, pushGraphicsState, setFontAndSize, setTextRenderingMode, showText, TextRenderingMode, type PDFFont } from "pdf-lib";
import DecodeStream from "pdf-lib/cjs/core/streams/DecodeStream.js";
import XRefStreamParser from "pdf-lib/cjs/core/parser/PDFXRefStreamParser.js";
import type { Spread } from "./image.js";

/**
 * Most bytes pdf-lib may inflate from one document. It inflates every object
 * stream when it loads a PDF, into buffers that V8's heap limit does not
 * count: without this a crafted PDF of 40 KB took over 5 GB (second review,
 * N2). Object streams hold a document's structure, not its pictures; real
 * ones stay far below. Page contents and images are never inflated here.
 */
export const MAX_INFLATED_BYTES = 256_000_000;

let inflated = 0;
let overflowed = false;
const TOO_MUCH = `its compressed structure takes more than ${MAX_INFLATED_BYTES / 1e6} MB once inflated`;
{
  // pdf-lib has no setting for it. All its decoders grow their buffer here (same module instance: package main is cjs).
  const proto = ((DecodeStream as unknown as { default?: typeof DecodeStream }).default ?? DecodeStream).prototype as unknown as {
    buffer: Uint8Array;
    ensureBuffer(requested: number): Uint8Array;
  };
  const grow = proto.ensureBuffer;
  proto.ensureBuffer = function (requested) {
    const had = this.buffer.byteLength;
    if (requested > had && inflated + requested - had > MAX_INFLATED_BYTES) {
      overflowed = true;
      throw new Error(TOO_MUCH);
    }
    const out = grow.call(this, requested);
    inflated += out.byteLength - had;
    return out;
  };
  // pdf-lib builds the entries of a cross-reference stream and never uses them. As many as the file
  // claims: two thousand million of them, in a PDF of 20 KB, took the whole process down (third pass, R3).
  const xref = ((XRefStreamParser as unknown as { default?: typeof XRefStreamParser }).default ?? XRefStreamParser).prototype as unknown as { parseEntries(): unknown[] };
  xref.parseEntries = () => [];
}

export interface OcrWord {
  text: string;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface OcrPageLayer {
  /** 1-based page number. */
  page: number;
  words: OcrWord[];
  /** Pixels per point of the image the boxes refer to. */
  scale: number;
  /** Size of the deskewed image (before any quarter turn) in pixels: the page as rendered. */
  width: number;
  height: number;
  /** Degrees the image was rotated by before recognition (image = rotate(page image, -skew)). */
  skew: number;
  /** Two book pages on one sheet, each rotated by its own angle about its own centre instead of `skew`. */
  spread?: Spread;
  /** Quarter turns clockwise applied after deskewing, for a page scanned sideways or upside down (0-3). */
  quarter?: number;
}

type Placed = Pick<OcrPageLayer, "width" | "height" | "skew" | "quarter" | "spread">;

/** Undoes the quarter turns: each one made a (W×H) image into (H×W). */
function unturn(layer: Placed, x: number, y: number, translate: boolean): [number, number] {
  let w = (layer.quarter ?? 0) % 2 ? layer.height : layer.width;
  for (let k = 0; k < (layer.quarter ?? 0) % 4; k++) {
    // cur is w wide; prev point = (y, w - x) for points, (y, -x) for directions.
    [x, y] = translate ? [y, w - x] : [y, -x];
    w = w === layer.width ? layer.height : layer.width;
  }
  return [x, y];
}

/**
 * From a point (or, with translate false, a direction) in the image Tesseract read
 * back to the rendered page image: undo the quarter turns, then the deskew. On a
 * spread, `at` is the point that tells which of the two pages it is on.
 * Exported for tests.
 */
export function toPageImage(layer: Placed, x: number, y: number, translate = true, at: [number, number] = [x, y]): [number, number] {
  let { skew } = layer, x0 = 0, x1 = layer.width;
  if (layer.spread) {
    const right = unturn(layer, ...at, true)[0] >= layer.spread.split;
    skew = layer.spread.skews[right ? 1 : 0];
    if (right) x0 = layer.spread.split;
    else x1 = layer.spread.split;
  }
  [x, y] = unturn(layer, x, y, translate);
  const t = (-skew * Math.PI) / 180, c = Math.cos(t), s = Math.sin(t);
  const cx = translate ? (x0 + x1) / 2 : 0, cy = translate ? layer.height / 2 : 0;
  return [c * (x - cx) + s * (y - cy) + cx, -s * (x - cx) + c * (y - cy) + cy];
}

type M = [number, number, number, number, number, number];
const mul = (a: M, b: M): M => [
  a[0] * b[0] + a[2] * b[1],
  a[1] * b[0] + a[3] * b[1],
  a[0] * b[2] + a[2] * b[3],
  a[1] * b[2] + a[3] * b[3],
  a[0] * b[4] + a[2] * b[5] + a[4],
  a[1] * b[4] + a[3] * b[5] + a[5],
];

/** From the page as displayed (points, origin bottom-left) to PDF user space. Exported for tests. */
export function displayToUser(rotation: number, box: { x: number; y: number; width: number; height: number }): M {
  const { x, y, width: w, height: h } = box;
  switch (((rotation % 360) + 360) % 360) {
    case 90:
      return [0, 1, -1, 0, x + w, y];
    case 180:
      return [-1, 0, 0, -1, x + w, y + h];
    case 270:
      return [0, -1, 1, 0, x, y + h];
    default:
      return [1, 0, 0, 1, x, y];
  }
}

/** Characters Helvetica (WinAnsi) can show; anything else becomes "?" so the word keeps its length. */
function encodable(font: PDFFont, text: string): string {
  const ok = new Set(font.getCharacterSet());
  return [...text].map((ch) => (ok.has(ch.codePointAt(0)!) ? ch : "?")).join("");
}

/** Adds the invisible text layers and returns the new PDF. The input bytes are not modified. */
export async function addTextLayers(original: Uint8Array, layers: OcrPageLayer[], expectedPages?: number): Promise<Uint8Array> {
  inflated = 0;
  overflowed = false;
  // Without pauses: this runs in a worker, which can be terminated, and yielding every few objects took ten times longer.
  const doc = await PDFDocument.load(original, { updateMetadata: false, parseSpeed: ParseSpeeds.Fastest });
  // pdf-lib's parser skips an object it cannot read: a copy without it would be broken.
  if (overflowed) throw new Error(TOO_MUCH);
  // PDFium repairs broken files and pdf-lib does not: if they disagree on the pages, a layer could land on the wrong one.
  if (expectedPages !== undefined && doc.getPageCount() !== expectedPages) {
    throw new Error(`PDFium reads ${expectedPages} pages and pdf-lib ${doc.getPageCount()} in this damaged PDF, so the text could land on the wrong page`);
  }
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const layer of layers) {
    if (!layer.words.length) continue;
    const page = doc.getPage(layer.page - 1);
    const rot = page.getRotation().angle;
    const crop = page.getCropBox();
    const toUser = displayToUser(rot, crop);
    // Displayed page height in points, from the rendered image.
    const dispH = layer.height / layer.scale;
    const fontName = page.node.newFontDictionary("FOcr", font.ref);
    const ops: PDFOperator[] = [pushGraphicsState(), beginText(), setTextRenderingMode(TextRenderingMode.Invisible)];
    for (const w of layer.words) {
      const text = encodable(font, w.text.trim());
      const hPx = w.y1 - w.y0, wPx = w.x1 - w.x0;
      if (!text || hPx <= 0 || wPx <= 0) continue;
      // Baseline start and reading direction in the image Tesseract read, back to the page image.
      const start: [number, number] = [w.x0, w.y1 - 0.2 * hPx];
      const [sx, sy] = toPageImage(layer, ...start);
      const [vx, vy] = toPageImage(layer, 1, 0, false, start);
      // To displayed points (origin bottom-left, y up).
      const xd = sx / layer.scale, yd = dispH - sy / layer.scale;
      const c = vx, s = -vy;
      const size = Math.max(1, (hPx / layer.scale) * 0.95);
      const natural = font.widthOfTextAtSize(text, size);
      const hscale = natural > 0 ? (100 * (wPx / layer.scale)) / natural : 100;
      const tm = mul(toUser, [c, s, -s, c, xd, yd]);
      ops.push(
        setFontAndSize(fontName, size),
        PDFOperator.of("Tz" as never, [PDFNumber.of(round(hscale))]),
        PDFOperator.of("Tm" as never, tm.map((v) => PDFNumber.of(round(v)))),
        showText(font.encodeText(text)),
      );
    }
    ops.push(endText(), popGraphicsState());
    page.pushOperators(...ops);
  }
  doc.setProducer(`${doc.getProducer() ?? ""}${doc.getProducer() ? "; " : ""}text layer by ToolSnap pdf_ocr (Tesseract)`);
  return doc.save({ useObjectStreams: false, objectsPerTick: Infinity });
}

const round = (v: number) => Math.round(v * 100) / 100;
