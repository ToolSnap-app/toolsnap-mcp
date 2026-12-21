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
import { inkRatio, prepare, quarterTurn, toGray, toPgm, type Gray } from "./image.js";
import type { OcrPageLayer, OcrWord } from "./pdf.js";

/** Pages are rendered at this resolution, unless the long side would pass MAX_SIDE_PX. */
export const RENDER_DPI = 300;
export const MAX_SIDE_PX = 4_200;
/** A page whose mean word confidence is below this is returned as illegible, with no text (FASE-OCR, tabla 2). */
export const MIN_PAGE_CONFIDENCE = 50;
/** Words under this confidence are counted per page (low_confidence_words). */
export const LOW_WORD_CONFIDENCE = 30;
/** Under this share of dark pixels the page is blank and not read. */
export const BLANK_INK = 0.002;
/** Under this many characters of its own a page counts as having no text layer. */
export const HAS_TEXT_CHARS = 25;
/**
 * A page with an image of at least this many pixels per square point (one
 * pixel per point is a 72 dpi page-sized picture) is a candidate scan, even
 * if it carries some text: a fax header, a scanner stamp, a Bates number.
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

interface TessWord {
  text: string;
  confidence: number;
  bbox: { x0: number; y0: number; x1: number; y1: number };
}

function wordsOf(json: string): TessWord[] {
  const out: TessWord[] = [];
  const blocks = (JSON.parse(json) as { blocks?: unknown[] }).blocks ?? [];
  for (const b of blocks as { paragraphs?: { lines?: { words?: TessWord[] }[] }[] }[])
    for (const p of b.paragraphs ?? []) for (const l of p.lines ?? []) for (const w of l.words ?? []) out.push(w);
  return out;
}

/** Below this mean confidence the page is also read turned by 90, 180 and 270 degrees. */
export const ORIENTATION_RETRY_BELOW = 75;

interface Reading {
  text: string;
  words: TessWord[];
  confidence: number;
}

/** One Tesseract pass on an image: automatic layout, then one block if that found next to nothing. */
function readImage(tess: Tess, image: Gray, n: number): Reading {
  const { api, mod } = tess;
  mod.FS.writeFile("/input", toPgm(image));
  try {
    if (api.SetImageFile(1, 0) === 1) throw new Error(`Tesseract could not read the image of page ${n}.`);
    api.Recognize(null);
    let text = api.GetUTF8Text();
    let words = wordsOf(api.GetJSONText());
    if (text.trim().length < 200) {
      api.SetVariable("tessedit_pageseg_mode", "6");
      api.Recognize(null);
      const t2 = api.GetUTF8Text();
      if (t2.trim().length > text.trim().length) {
        text = t2;
        words = wordsOf(api.GetJSONText());
      }
      api.SetVariable("tessedit_pageseg_mode", "3");
    }
    api.Clear();
    words = words.filter((w) => w.text.trim());
    const confidence = words.length ? Math.round(words.reduce((s, w) => s + w.confidence, 0) / words.length) : 0;
    return { text, words, confidence };
  } finally {
    mod.FS.unlink("/input");
  }
}

/** Pixel sizes of the page's images, without decoding them. Exported for tests. */
export async function imageSizes(page: ReturnType<PDFiumDocument["getPage"]>): Promise<{ width: number; height: number }[]> {
  const out: { width: number; height: number }[] = [];
  for (const o of page.objects()) {
    if (o.type !== "image") continue;
    try {
      // getImageDataRaw copies the still-compressed stream and reads the pixel size; nothing is decoded.
      const raw = await o.getImageDataRaw();
      out.push({ width: raw.width, height: raw.height });
    } catch {
      /* an image PDFium cannot describe is left to the renderer */
    }
  }
  return out;
}

export interface PageOptions {
  /** Read the page with OCR even if it has a text layer of its own. */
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
  let scanLike = false;
  try {
    const { originalWidth, originalHeight } = page.getOriginalSize();
    const sizes = await imageSizes(page);
    const biggest = sizes.reduce((m, s) => Math.max(m, s.width * s.height), 0);
    if (biggest > MAX_IMAGE_PIXELS) {
      return { page: n, status: "too_large", error: `an embedded image of ${(biggest / 1e6).toFixed(0)} megapixels is over the ${MAX_IMAGE_PIXELS / 1e6} megapixel limit`, text: "", seconds: secs() };
    }
    existingChars = page.getText().replace(/\s+/g, "").length;
    scanLike = biggest >= SCAN_IMAGE_PX_PER_PT2 * originalWidth * originalHeight;
    // A page with text of its own and no page-sized picture is a born-digital page: nothing to read.
    if (!opts.force && existingChars >= HAS_TEXT_CHARS && !scanLike) return { page: n, status: "has_text", existingChars, text: "", seconds: 0 };
    scale = Math.min(RENDER_DPI / 72, MAX_SIDE_PX / Math.max(originalWidth, originalHeight, 1));
    const r = await page.render({ scale, colorSpace: "Gray", render: async (o) => o.data });
    gray = { width: r.width, height: r.height, px: new Uint8Array(r.data) };
    if (gray.px.length === r.width * r.height * 4) gray = toGray(gray.px, r.width, r.height);
  } finally {
    page.close();
  }
  const ink = inkRatio(gray);
  if (ink < BLANK_INK) {
    return existingChars >= HAS_TEXT_CHARS ? { page: n, status: "has_text", existingChars, text: "", seconds: secs() } : { page: n, status: "blank", text: "", seconds: secs() };
  }
  let textCoverage: number | undefined;
  if (!opts.force && existingChars >= HAS_TEXT_CHARS) {
    // A scan that carries some text: does that text account for the ink on the page?
    const inkPx = ink * gray.width * gray.height * (RENDER_DPI / 72 / scale) ** 2;
    textCoverage = Math.round(Math.min(1, (existingChars * INK_PX_PER_CHAR) / inkPx) * 100) / 100;
    if (textCoverage >= MIN_TEXT_COVERAGE) return { page: n, status: "has_text", existingChars, textCoverage, text: "", seconds: secs() };
  }
  const { image, skew } = prepare(gray);
  gray = null as never;
  tess.current ??= await startTesseract(engine, langs);
  // Read once; a page that reads badly may be sideways or upside down: try the other three quarter turns.
  let best = readImage(tess.current, image, n);
  let quarter = 0;
  if (best.confidence < ORIENTATION_RETRY_BELOW) {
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
  if (!words.length || confidence < MIN_PAGE_CONFIDENCE) {
    // The page's own text is still there: say so rather than call the page illegible.
    if (existingChars >= HAS_TEXT_CHARS) return { page: n, status: "has_text", ...extra, confidence, skew, text: "", seconds: secs() };
    return { page: n, status: "illegible", confidence, skew, text: "", seconds: secs() };
  }
  const ocrWords: OcrWord[] = words.map((w) => ({ text: w.text, x0: w.bbox.x0, y0: w.bbox.y0, x1: w.bbox.x1, y1: w.bbox.y1 }));
  return {
    page: n,
    status: "ocr",
    confidence,
    skew,
    ...extra,
    lowConfidenceWords: words.filter((w) => w.confidence < LOW_WORD_CONFIDENCE).length,
    text: text.replace(/\n{3,}/g, "\n\n").trim(),
    layer: { page: n, words: ocrWords, scale: scale!, width: image.width, height: image.height, skew, quarter },
    seconds: secs(),
  };
}
