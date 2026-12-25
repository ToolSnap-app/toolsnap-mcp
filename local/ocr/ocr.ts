// pdf_ocr: recognises one page of a PDF at a time. This module runs inside
// the OCR worker (worker.ts), never on the companion's main thread: the worker
// can be terminated mid-page when a page takes too long (review A1), and its
// memory (two WebAssembly instances, pdf-lib) goes away with it.
// PDFium renders a page in grey, the clean-up of image.ts runs, Tesseract
// (LSTM, automatic layout) reads it, and the page's image is dropped before
// the next one. Everything Tesseract prints goes to stderr, never to stdout,
// which carries the MCP protocol.

import { createRequire } from "node:module";
import vm from "node:vm";
import path from "node:path";
import type { PDFiumDocument } from "@hyzyla/pdfium";
import type { LoadedEngine, Lang } from "./engine.js";
import { busiestWindow, clean, columns, findSpread, inkRatio, isWhite, MIN_SKEW, prepare, PRINT_CONTRAST, printRatio, quarterTurn, rotate, skewAngle, straightenSpread, toGray, toPgm, type Gray } from "./image.js";
import type { OcrPageLayer, OcrWord } from "./pdf.js";
import { stripsOf } from "./picture.js";
import { weakZones, zoneNotes, type ReadWord as TessWord } from "./zones.js";

/** Pages are rendered at this resolution, unless the long side would pass MAX_SIDE_PX. */
export const RENDER_DPI = 300;
export const MAX_SIDE_PX = 4_200;
/** A page whose mean word confidence is below this is returned as illegible, with no text (FASE-OCR, tabla 2). */
export const MIN_PAGE_CONFIDENCE = 50;
/** Words under this confidence are counted per page (low_confidence_words). */
export const LOW_WORD_CONFIDENCE = 30;
/**
 * Print is what stands out from the paper around it by PRINT_CONTRAST levels,
 * once the clean-up has taken the specks and the dots of a screen out: light grey print on white is 50 or
 * more, the other side of the sheet showing through about 20. Under this share
 * of print the page is blank and not read. One printed line
 * of 60 characters is near 0.0018 of a letter page, so the bar is ten times
 * lower (second review, N7). A page between this and FAINT_INK where nothing
 * is read is blank too.
 */
export const BLANK_INK = 0.0002;
export const FAINT_INK = 0.002;
/** A blank page with this much fainter marking says so: it may be the other side, or very faint print. */
const TRACE_CONTRAST = 12;
const TRACE_INK = 0.0005;
/** Under this many characters of its own a page counts as having no text layer. */
export const HAS_TEXT_CHARS = 25;
/**
 * A page whose images add up to this many pixels per square point (one pixel
 * per point is a 72 dpi page-sized picture) is a candidate scan, even if it
 * carries some text: a fax header, a scanner stamp, a Bates number. They are
 * added up because fax gateways store a page as strips; and a page that draws
 * a form (a group PDFium does not look into, where the scan may be) is a
 * candidate too (second review, N3). Its ink then decides.
 */
export const SCAN_IMAGE_PX_PER_PT2 = 1;
/**
 * Dark pixels per character of printed text at RENDER_DPI. Measured on
 * Helvetica, Times and Courier from 9 to 24 points: 107 to 1,082, growing
 * with the square of the size; 250 is about 12-point Helvetica. Used only to
 * estimate how much of a page's ink its own text accounts for.
 */
export const INK_PX_PER_CHAR = 250;
/**
 * If a scan's own text explains less than this share of its ink, the page is
 * read with OCR (review M3). A fax header over a full page of text comes out
 * near 0.01-0.03, and 0.09 over the five short lines of the e2e fixture; a
 * page that carries its own full OCR layer, about 0.6 (the same fixture once
 * read). Erring low would skip a page nobody read; erring high only reads a
 * page twice, so the line sits nearer the second.
 */
export const MIN_TEXT_COVERAGE = 0.25;
/** An embedded image larger than this is not decoded (review M2): the page is returned as too_large. */
export const MAX_IMAGE_PIXELS = 150_000_000;

export type PageStatus = "ocr" | "illegible" | "blank" | "has_text" | "too_large" | "timeout" | "failed" | "not_processed";

export interface PageResult {
  page: number;
  status: PageStatus;
  /** Mean word confidence 0-100 (Tesseract), for ocr and illegible pages. */
  confidence?: number;
  /** Degrees of tilt removed before reading. */
  skew?: number;
  /** Characters of text the page already had, when it had some. */
  existingChars?: number;
  /** Share of the page's ink its own text accounts for (estimate), when the page carries a scan and some text. */
  textCoverage?: number;
  lowConfidenceWords?: number;
  error?: string;
  /** Something the reader of the result should know: why a page was not read, or which part of it to check. */
  note?: string;
  /** An area of the page with print was not read, or was read badly (the note says where). */
  weak?: boolean;
  text: string;
  layer?: OcrPageLayer;
  seconds: number;
}

interface TessApi {
  Init(datapath: null, langs: string, oem: number): number;
  SetVariable(name: string, value: string): boolean;
  SetImageFile(exif: number, angle: number): number;
  Recognize(monitor: null): number;
  GetUTF8Text(): string;
  GetJSONText(): string;
  MeanTextConf(): number;
  Clear(): void;
  End(): void;
}
interface TessModule {
  TessBaseAPI: new () => TessApi;
  FS: { writeFile(p: string, d: Uint8Array): void; unlink(p: string): void };
}

/**
 * Compiles the core JS from the bytes loadEngine hashed (review M1): the file
 * on disk is never read again, so replacing it after the check changes
 * nothing that runs. Its require() resolves next to its own path, as before.
 */
function coreFactory(engine: LoadedEngine): (o: Record<string, unknown>) => Promise<TessModule> {
  const code = new TextDecoder().decode(engine.coreJs);
  const fn = vm.compileFunction(code, ["exports", "require", "module", "__filename", "__dirname"], { filename: engine.coreJsPath });
  const module = { exports: {} as unknown };
  fn.call(module.exports, module.exports, createRequire(engine.coreJsPath), module, engine.coreJsPath, path.dirname(engine.coreJsPath));
  const f = module.exports as unknown;
  if (typeof f !== "function") throw new Error("The OCR engine's core did not load (unexpected module shape).");
  return f as (o: Record<string, unknown>) => Promise<TessModule>;
}

export type Tess = { api: TessApi; mod: TessModule };

export async function startTesseract(engine: LoadedEngine, langs: Lang[]): Promise<Tess> {
  const factory = coreFactory(engine);
  const toErr = (...a: unknown[]) => void process.stderr.write(`[toolsnap ocr] ${a.join(" ")}\n`);
  const mod = await factory({ wasmBinary: engine.coreWasm, print: () => {}, printErr: (s: string) => (/Estimating resolution|Line cannot|too small to scale|Detected [0-9]+ diacritics/.test(s) ? undefined : toErr(s)) });
  for (const l of langs) mod.FS.writeFile(`${l}.traineddata`, engine.traineddata.get(l)!);
  const api = new mod.TessBaseAPI();
  if (api.Init(null, langs.join("+"), 1 /* OEM_LSTM_ONLY */) !== 0) throw new Error(`Tesseract could not load the ${langs.join("+")} language data.`);
  for (const l of langs) mod.FS.unlink(`${l}.traineddata`);
  api.SetVariable("tessedit_pageseg_mode", "3");
  api.SetVariable("user_defined_dpi", String(RENDER_DPI));
  return { api, mod };
}

function wordsOf(json: string): TessWord[] {
  const out: TessWord[] = [];
  const blocks = (JSON.parse(json) as { blocks?: unknown[] }).blocks ?? [];
  for (const b of blocks as { paragraphs?: { lines?: { words?: TessWord[] }[] }[] }[])
    for (const p of b.paragraphs ?? []) for (const l of p.lines ?? []) for (const w of l.words ?? []) if (w.text.trim()) out.push(w);
  return out;
}

/** Below this mean confidence the page is also read turned by 90, 180 and 270 degrees, unless the sample settled how it runs. */
export const ORIENTATION_RETRY_BELOW = 75;
/**
 * How a page runs is settled on a sample of this many pixels a side, before
 * the whole page is read: reading a dense page upside down takes 25 s or more
 * (second review, N6), the sample 0.1 to 0.7 s. On the 28 measured pages the
 * right way up beats upside down by 22 points or more wherever there is text.
 */
export const SAMPLE_PX = 500;
const SAMPLE_MIN_WORDS = 5;
const SAMPLE_MIN_CONFIDENCE = 50;
const SAMPLE_MIN_LEAD = 15;

interface Reading {
  text: string;
  words: TessWord[];
  confidence: number;
}

/** A page with fewer characters than this is read in the other layouts too: one block, and text scattered over the page. */
const SPARSE_CHARS = 200;
const SPARSE_MODES = ["6", "11"];
/** Words above this confidence count for a reading, words below it count against it. */
const GOOD_WORD_CONFIDENCE = 60;
/** A letter or digit on its own counts for a reading from this confidence on: grain reads as loose letters too, but few of them this clear. */
const CLEAR_CHAR_CONFIDENCE = 80;
/** This many clear loose characters, and at least half of the reading, are a grid of figures and not grain. */
const GRID_CHARS = 6;

const lettersOf = (text: string): number => text.match(/[\p{L}\p{N}]/gu)?.length ?? 0;

/**
 * How good a reading of a page is: what it reads well minus what it reads
 * badly, by letters. The longest text is not the best one: on scanned title
 * pages the longer reading was often the noisier, without the title.
 * Exported for tests.
 */
export function readingScore(words: Pick<TessWord, "text" | "confidence">[]): number {
  return words.reduce((sum, w) => {
    const letters = lettersOf(w.text);
    const points = letters * (w.confidence - GOOD_WORD_CONFIDENCE);
    return sum + (letters > 1 || w.confidence >= CLEAR_CHAR_CONFIDENCE ? points : Math.min(0, points));
  }, 0);
}

/**
 * False when a reading holds no word at all, only loose letters, punctuation
 * and guesses: grain, a smudge or a shadow. A grid of single figures read
 * clearly (marks, a sudoku) does count. Exported for tests.
 */
export function hasWords(words: Pick<TessWord, "text" | "confidence">[]): boolean {
  const clear = words.filter((w) => w.confidence >= CLEAR_CHAR_CONFIDENCE && lettersOf(w.text) === 1).length;
  if (clear >= GRID_CHARS && clear * 2 >= words.length) return true;
  return words.some((w) => w.confidence >= MIN_PAGE_CONFIDENCE && /[\p{L}\p{N}]{2}/u.test(w.text));
}

/** One Tesseract pass on an image: automatic layout, then (with retry) the other layouts if that found little text. */
function readImage(tess: Tess, image: Gray, n: number, retry = true): Reading {
  const { api, mod } = tess;
  mod.FS.writeFile("/input", toPgm(image));
  try {
    if (api.SetImageFile(1, 0) === 1) throw new Error(`Tesseract could not read the image of page ${n}.`);
    api.Recognize(null);
    let text = api.GetUTF8Text();
    let words = wordsOf(api.GetJSONText());
    if (retry && text.trim().length < SPARSE_CHARS) {
      for (const mode of SPARSE_MODES) {
        api.SetVariable("tessedit_pageseg_mode", mode);
        api.Recognize(null);
        const other = wordsOf(api.GetJSONText());
        if (readingScore(other) > readingScore(words)) {
          text = api.GetUTF8Text();
          words = other;
        }
      }
      api.SetVariable("tessedit_pageseg_mode", "3");
    }
    api.Clear();
    const confidence = words.length ? Math.round(words.reduce((s, w) => s + w.confidence, 0) / words.length) : 0;
    return { text, words, confidence };
  } finally {
    mod.FS.unlink("/input");
  }
}

/** True when Tesseract's boxes are taller than wide: it reads lines that run up or down the image on its own. */
function runsVertically(words: TessWord[]): boolean {
  const long = words.filter((w) => w.text.length >= 4);
  return long.length > 0 && long.filter((w) => w.bbox.y1 - w.bbox.y0 > w.bbox.x1 - w.bbox.x0).length * 2 > long.length;
}

/** Quarter turns clockwise that put the page the right way up, judged on a sample of its text; null when the sample does not settle it. */
function sampleQuarter(tess: Tess, image: Gray, n: number): number | null {
  const sample = busiestWindow(image, SAMPLE_PX);
  const upright = (k: number, r: Reading) => (runsVertically(r.words) ? (k + 3) % 4 : k);
  const a = readImage(tess, sample, n, false);
  if (a.confidence >= ORIENTATION_RETRY_BELOW && a.words.length >= SAMPLE_MIN_WORDS) return upright(0, a);
  const b = readImage(tess, quarterTurn(quarterTurn(sample)), n, false);
  const [k, best, other] = b.confidence > a.confidence ? [2, b, a] : [0, a, b];
  if (best.words.length < SAMPLE_MIN_WORDS || best.confidence < SAMPLE_MIN_CONFIDENCE || best.confidence - other.confidence < SAMPLE_MIN_LEAD) return null;
  return upright(k, best);
}

/** Pixel sizes of the page's images, without decoding them, and whether it draws forms (which PDFium does not open here). Exported for tests. */
export async function imageSizes(page: ReturnType<PDFiumDocument["getPage"]>): Promise<{ images: { width: number; height: number }[]; forms: boolean }> {
  const out: { width: number; height: number }[] = [];
  let forms = false;
  for (const o of page.objects()) {
    if (o.type === "form") forms = true;
    if (o.type !== "image") continue;
    try {
      // getImageDataRaw copies the still-compressed stream and reads the pixel size; nothing is decoded.
      const raw = await o.getImageDataRaw();
      out.push({ width: raw.width, height: raw.height });
    } catch {
      /* an image PDFium cannot describe is left to the renderer */
    }
  }
  return { images: out, forms };
}

const tooManyPixels = (px: number): string => `an embedded image of ${(px / 1e6).toFixed(0)} megapixels is over the ${MAX_IMAGE_PIXELS / 1e6} megapixel limit`;

/** The page in grey at RENDER_DPI, and the pixels per point it came out at. */
async function render(page: ReturnType<PDFiumDocument["getPage"]>): Promise<{ gray: Gray; scale: number }> {
  const { originalWidth, originalHeight } = page.getOriginalSize();
  const scale = Math.min(RENDER_DPI / 72, MAX_SIDE_PX / Math.max(originalWidth, originalHeight, 1));
  const r = await page.render({ scale, colorSpace: "Gray", render: async (o) => o.data });
  const px = new Uint8Array(r.data);
  return { gray: px.length === r.width * r.height * 4 ? toGray(px, r.width, r.height) : { width: r.width, height: r.height, px }, scale };
}

export interface PageOptions {
  /** Read the page with OCR even if it has a text layer of its own or next to no ink. */
  force: boolean;
}

/**
 * Reads page n (1-based). Tesseract is started on the first page that needs it
 * and kept in *tess for the next ones.
 */
export async function recognisePage(doc: PDFiumDocument, n: number, engine: LoadedEngine, langs: Lang[], tess: { current: Tess | null }, opts: PageOptions): Promise<PageResult> {
  const t0 = performance.now();
  const secs = () => (performance.now() - t0) / 1000;
  const page = doc.getPage(n - 1);
  let gray: Gray;
  let scale: number;
  let existingChars = 0;
  let pictures = false;
  try {
    const { originalWidth, originalHeight } = page.getOriginalSize();
    const { images, forms } = await imageSizes(page);
    const biggest = images.reduce((m, s) => Math.max(m, s.width * s.height), 0);
    if (biggest > MAX_IMAGE_PIXELS) {
      return { page: n, status: "too_large", error: tooManyPixels(biggest), text: "", seconds: secs() };
    }
    existingChars = page.getText().replace(/\s+/g, "").length;
    pictures = images.length > 0 || forms;
    const scanLike = forms || images.reduce((sum, s) => sum + s.width * s.height, 0) >= SCAN_IMAGE_PX_PER_PT2 * originalWidth * originalHeight;
    // A page with text of its own and no page-sized picture is a born-digital page: nothing to read.
    if (!opts.force && existingChars >= HAS_TEXT_CHARS && !scanLike) return { page: n, status: "has_text", existingChars, text: "", seconds: 0 };
    ({ gray, scale } = await render(page));
  } finally {
    page.close();
  }
  const blank = (): PageResult =>
    existingChars >= HAS_TEXT_CHARS ? { page: n, status: "has_text", existingChars, text: "", seconds: secs() } : { page: n, status: "blank", text: "", seconds: secs() };
  if (isWhite(gray)) {
    // Not one grey pixel, though the page has a picture: a clean white scan, or a picture PDFium could not decode (N10).
    return { ...blank(), ...(pictures ? { note: "this page holds a picture that shows nothing: it is white, or it could not be decoded" } : {}) };
  }
  const ink = inkRatio(gray);
  let textCoverage: number | undefined;
  if (!opts.force && existingChars >= HAS_TEXT_CHARS) {
    // A scan that carries some text: does that text account for the ink on the page?
    const inkPx = ink * gray.width * gray.height * (RENDER_DPI / 72 / scale) ** 2;
    textCoverage = Math.round(Math.min(1, (existingChars * INK_PX_PER_CHAR) / inkPx) * 100) / 100;
    if (textCoverage >= MIN_TEXT_COVERAGE) return { page: n, status: "has_text", existingChars, textCoverage, text: "", seconds: secs() };
  }
  clean(gray);
  const print = printRatio(gray, PRINT_CONTRAST);
  if (!opts.force && print < BLANK_INK) {
    const trace = printRatio(gray, TRACE_CONTRAST) >= TRACE_INK;
    return { ...blank(), ...(trace ? { note: "only marks much fainter than print: usually paper grain or the other side of the sheet showing through; force_ocr reads the page anyway" } : {}) };
  }
  let { image, skew } = prepare(gray);
  tess.current ??= await startTesseract(engine, langs);
  // Which way up, on a sample; then the whole page once. If the sample does not settle it, a page
  // that reads badly may still be sideways or upside down: try the other three quarter turns.
  const sampled = sampleQuarter(tess.current, image, n);
  let quarter = sampled ?? 0;
  // Two book pages on one sheet seldom lie at the same angle: with its lines level or upside down, each is straightened on its own.
  const spread = sampled !== null && quarter % 2 === 0 ? findSpread(gray) : null;
  if (spread) [image, skew] = [straightenSpread(gray, spread), 0];
  gray = null as never;
  let upright = image;
  for (let k = 0; k < quarter; k++) upright = quarterTurn(upright);
  let best = readImage(tess.current, upright, n);
  if (sampled === null && best.confidence < ORIENTATION_RETRY_BELOW) {
    let turned: Gray = image;
    for (let k = 1; k <= 3; k++) {
      turned = quarterTurn(turned);
      const r = readImage(tess.current, turned, n);
      if (r.confidence > best.confidence + 10 && r.words.length >= Math.min(10, best.words.length)) {
        best = r;
        quarter = k;
      }
    }
  }
  const { text, words, confidence } = best;
  const extra = { ...(existingChars ? { existingChars } : {}), ...(textCoverage !== undefined ? { textCoverage } : {}) };
  // Next to no ink and not one word in it: specks or a smudge on a blank page.
  const read = hasWords(words);
  if (print < FAINT_INK && !read) return blank();
  if (!read || confidence < MIN_PAGE_CONFIDENCE) {
    // The page's own text is still there: say so rather than call the page illegible.
    if (existingChars >= HAS_TEXT_CHARS) return { page: n, status: "has_text", ...extra, confidence, skew, text: "", seconds: secs() };
    return { page: n, status: "illegible", confidence, skew, text: "", seconds: secs() };
  }
  // `upright` lies as the first reading saw it; a page read again in another position is turned as far.
  for (let k = sampled ?? 0; k < quarter; k++) upright = quarterTurn(upright);
  const weak = zoneNotes(weakZones(upright, words));
  const notes = [...(spread ? [`two pages on one sheet, straightened by ${-spread.skews[0]} and ${-spread.skews[1]} degrees`] : []), ...weak];
  const ocrWords: OcrWord[] = words.map((w) => ({ text: w.text, x0: w.bbox.x0, y0: w.bbox.y0, x1: w.bbox.x1, y1: w.bbox.y1 }));
  return {
    page: n,
    status: "ocr",
    confidence,
    skew,
    ...extra,
    ...(notes.length ? { note: notes.join("; ") } : {}),
    ...(weak.length ? { weak: true } : {}),
    lowConfidenceWords: words.filter((w) => w.confidence < LOW_WORD_CONFIDENCE).length,
    text: text.replace(/\n{3,}/g, "\n\n").trim(),
    layer: { page: n, words: ocrWords, scale: scale!, width: image.width, height: image.height, skew, quarter, ...(spread ? { spread } : {}) },
    seconds: secs(),
  };
}

/** What pictureOfPage gives: PNG strips from top to bottom, or why there are none. */
export interface PagePicture {
  page: number;
  status: "picture" | "blank" | "too_large";
  strips: Uint8Array[];
  /** Pages of an open book on the sheet: their strips come one page after the other. */
  parts: number;
  error?: string;
}

/**
 * Pictures of page n (1-based), as scanned, straightened and turned the right
 * way up as recognisePage does. Tesseract only reads the sample that tells
 * which way up the page is; when that does not settle it, the page is left as
 * it was scanned.
 */
export async function pictureOfPage(doc: PDFiumDocument, n: number, engine: LoadedEngine, langs: Lang[], tess: { current: Tess | null }, maxBytes: number): Promise<PagePicture> {
  const none = (status: "blank" | "too_large", error?: string): PagePicture => ({ page: n, status, strips: [], parts: 0, ...(error ? { error } : {}) });
  const page = doc.getPage(n - 1);
  let scanned: Gray;
  try {
    const biggest = (await imageSizes(page)).images.reduce((m, s) => Math.max(m, s.width * s.height), 0);
    if (biggest > MAX_IMAGE_PIXELS) return none("too_large", tooManyPixels(biggest));
    scanned = (await render(page)).gray;
  } finally {
    page.close();
  }
  if (isWhite(scanned)) return none("blank");
  // The same page once cleaned: where its lines are, how it lies and where to cut it.
  let guide: Gray = { ...scanned, px: scanned.px.slice() };
  clean(guide);
  const straight = prepare(guide);
  tess.current ??= await startTesseract(engine, langs);
  const quarter = sampleQuarter(tess.current, straight.image, n);
  // Turned before it is straightened: the tilt of a page that lies on its side cannot be measured.
  for (let k = 0; k < (quarter ?? 0); k++) [scanned, guide] = [quarterTurn(scanned), quarterTurn(guide)];
  const spread = quarter === null ? null : findSpread(guide);
  const skew = quarter ? skewAngle(guide) : straight.skew;
  if (spread) [scanned, guide] = [straightenSpread(scanned, spread), straightenSpread(guide, spread)];
  else if (Math.abs(skew) >= MIN_SKEW) [scanned, guide] = [rotate(scanned, -skew), quarter ? rotate(guide, -skew) : straight.image];
  const split = spread?.split ?? 0;
  const parts = (split ? [[0, split], [split, scanned.width]] : [[0, scanned.width]]).map(([x0, x1]) => ({ page: columns(scanned, x0, x1), guide: columns(guide, x0, x1) }));
  const strips = stripsOf(parts, maxBytes);
  return strips ? { page: n, status: "picture", strips, parts: parts.length } : none("too_large", "its pictures do not fit in one answer");
}
