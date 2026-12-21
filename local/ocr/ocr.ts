// pdf_ocr: recognises the pages of a PDF, one at a time, in this process.
// PDFium (WebAssembly) renders a page in grey, the clean-up of image.ts runs,
// Tesseract (WebAssembly, LSTM, automatic layout) reads it, and the page's
// image is dropped before the next one. Both WebAssembly instances live only
// for the call: their memory cannot shrink, so a fresh instance per call is
// what gives it back. Everything Tesseract prints goes to stderr, never to
// stdout, which carries the MCP protocol.

import { createRequire } from "node:module";
import { PDFiumLibrary } from "@hyzyla/pdfium";
import type { LoadedEngine, Lang } from "./engine.js";
import { inkRatio, prepare, quarterTurn, toGray, toPgm, type Gray } from "./image.js";
import type { OcrPageLayer, OcrWord } from "./pdf.js";

/** Pages are rendered at this resolution, unless the long side would pass MAX_SIDE_PX. */
export const RENDER_DPI = 300;
export const MAX_SIDE_PX = 4_200;
/** A page whose mean word confidence is below this is returned as illegible, with no text (FASE-OCR, tabla 2). */
export const MIN_PAGE_CONFIDENCE = 50;
/** Under this share of dark pixels the page is blank and not read. */
export const BLANK_INK = 0.002;
/** A page with at least this much text of its own already has a text layer and is not read. */
export const HAS_TEXT_CHARS = 25;

export type PageStatus = "ocr" | "illegible" | "blank" | "has_text";

export interface PageResult {
  page: number;
  status: PageStatus;
  /** Mean word confidence 0-100 (Tesseract), for ocr and illegible pages. */
  confidence?: number;
  /** Degrees of tilt removed before reading. */
  skew?: number;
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

async function startTesseract(engine: LoadedEngine, langs: Lang[]): Promise<{ api: TessApi; mod: TessModule }> {
  const factory = createRequire(engine.coreJsPath)(engine.coreJsPath) as (o: Record<string, unknown>) => Promise<TessModule>;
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
function readImage(tess: { api: TessApi; mod: TessModule }, image: Gray, n: number): Reading {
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

export interface OcrRunOptions {
  pdf: Uint8Array;
  pages: number[];
  langs: Lang[];
  engine: LoadedEngine;
}

/** The document's page count, with PDFium, without reading any page. */
export async function pageCount(engine: LoadedEngine, pdf: Uint8Array): Promise<number> {
  const lib = await PDFiumLibrary.init({ wasmBinary: engine.pdfiumWasm });
  try {
    const doc = await lib.loadDocument(pdf);
    try {
      return doc.getPageCount();
    } finally {
      doc.destroy();
    }
  } finally {
    lib.destroy();
  }
}

export async function recognisePages(opts: OcrRunOptions): Promise<PageResult[]> {
  const lib = await PDFiumLibrary.init({ wasmBinary: opts.engine.pdfiumWasm });
  let tess: { api: TessApi; mod: TessModule } | null = null;
  const results: PageResult[] = [];
  try {
    const doc = await lib.loadDocument(opts.pdf).catch((e: unknown) => {
      throw new Error(`PDFium could not open this PDF (${e instanceof Error ? e.message : String(e)}). Encrypted PDFs are not supported.`);
    });
    try {
      for (const n of opts.pages) {
        const t0 = performance.now();
        const page = doc.getPage(n - 1);
        let gray;
        let scale;
        try {
          if (page.getText().replace(/\s+/g, "").length >= HAS_TEXT_CHARS) {
            results.push({ page: n, status: "has_text", text: "", seconds: 0 });
            continue;
          }
          const { originalWidth, originalHeight } = page.getOriginalSize();
          scale = Math.min(RENDER_DPI / 72, MAX_SIDE_PX / Math.max(originalWidth, originalHeight, 1));
          const r = await page.render({ scale, colorSpace: "Gray", render: async (o) => o.data });
          gray = { width: r.width, height: r.height, px: new Uint8Array(r.data) };
          if (gray.px.length === r.width * r.height * 4) gray = toGray(gray.px, r.width, r.height);
        } finally {
          page.close();
        }
        if (inkRatio(gray) < BLANK_INK) {
          results.push({ page: n, status: "blank", text: "", seconds: (performance.now() - t0) / 1000 });
          continue;
        }
        const { image, skew } = prepare(gray);
        gray = null as never;
        tess ??= await startTesseract(opts.engine, opts.langs);
        // Read once; a page that reads badly may be sideways or upside down: try the other three quarter turns.
        let best = readImage(tess, image, n);
        let quarter = 0;
        if (best.confidence < ORIENTATION_RETRY_BELOW) {
          let turned: Gray = image;
          for (let k = 1; k <= 3; k++) {
            turned = quarterTurn(turned);
            const r = readImage(tess, turned, n);
            if (r.confidence > best.confidence + 10 && r.words.length >= Math.min(10, best.words.length)) {
              best = r;
              quarter = k;
            }
          }
        }
        const { text, words, confidence } = best;
        const seconds = (performance.now() - t0) / 1000;
        if (!words.length || confidence < MIN_PAGE_CONFIDENCE) {
          results.push({ page: n, status: "illegible", confidence, skew, text: "", seconds });
          continue;
        }
        const ocrWords: OcrWord[] = words.filter((w) => w.text.trim()).map((w) => ({ text: w.text, x0: w.bbox.x0, y0: w.bbox.y0, x1: w.bbox.x1, y1: w.bbox.y1 }));
        results.push({
          page: n,
          status: "ocr",
          confidence,
          skew,
          text: text.replace(/\n{3,}/g, "\n\n").trim(),
          layer: { page: n, words: ocrWords, scale: scale!, width: image.width, height: image.height, skew, quarter },
          seconds,
        });
        // Let the event loop breathe between pages (pings, other messages).
        await new Promise((r) => setImmediate(r));
      }
    } finally {
      doc.destroy();
    }
  } finally {
    try {
      tess?.api.End();
    } catch {
      /* already gone */
    }
    tess = null;
    lib.destroy();
  }
  return results;
}
