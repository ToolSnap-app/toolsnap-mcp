// The OCR worker: a worker thread that holds the engine (Tesseract and PDFium
// in WebAssembly) and pdf-lib for one pdf_ocr call. The companion's main
// thread sends it one request at a time and gives each a deadline; when a
// page takes too long the main thread terminates the worker, which stops the
// WebAssembly mid-page and frees all its memory (review A1). A crash or an out
// of memory here (a hostile PDF, a decompression bomb in pdf-lib: review M2)
// ends the worker, never the companion.
//
// In the bundle this file is part of toolsnap.mjs: the worker runs that same
// file, and main.ts starts the MCP server only on the main thread.

import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { PDFiumLibrary, type PDFiumDocument } from "@hyzyla/pdfium";
import { loadEngine, type Lang, type LoadedEngine } from "./engine.js";
import { pictureOfPage, recognisePage, type PagePicture, type PageResult, type Tess } from "./ocr.js";
import { addTextLayers, type OcrPageLayer } from "./pdf.js";

/** This module's own URL: the worker's entry (the bundle, or this file under tsx). */
export const WORKER_URL = import.meta.url;

export interface WorkerInit {
  toolsnapOcrWorker: 1;
  dir: string;
  langs: Lang[];
  pdf: Uint8Array;
}

export type WorkerRequest = { id: number; cmd: "open" } | { id: number; cmd: "page"; n: number; force: boolean } | { id: number; cmd: "picture"; n: number; maxBytes: number } | { id: number; cmd: "layers"; layers: OcrPageLayer[]; total: number };
export type WorkerReply = { id: number; ok: true; result: unknown } | { id: number; ok: false; error: string };

/**
 * Old-generation heap cap of the worker (pdf-lib lives there). It does not
 * count array buffers: WebAssembly memory is capped by wasm32, and what
 * pdf-lib inflates by MAX_INFLATED_BYTES (pdf.ts).
 */
export const WORKER_HEAP_MB = 1536;

async function serve(init: WorkerInit): Promise<void> {
  const port = parentPort!;
  let engine: LoadedEngine | null = null;
  let lib: Awaited<ReturnType<typeof PDFiumLibrary.init>> | null = null;
  let doc: PDFiumDocument | null = null;
  const tess: { current: Tess | null } = { current: null };
  const handle = async (req: WorkerRequest): Promise<unknown> => {
    if (req.cmd === "open") {
      engine = await loadEngine(init.langs, init.dir);
      lib = await PDFiumLibrary.init({ wasmBinary: engine.pdfiumWasm });
      doc = await lib.loadDocument(init.pdf).catch((e: unknown) => {
        const why = e instanceof Error ? e.message : String(e);
        throw new Error(`PDFium could not open this PDF (${why}).${/password|encrypt|security/i.test(why) ? " A PDF that asks for a password to open is not supported." : ""}`);
      });
      return { total: doc.getPageCount() };
    }
    if (req.cmd === "page") {
      if (!engine || !doc) throw new Error("The OCR worker was not opened.");
      return (await recognisePage(doc, req.n, engine, init.langs, tess, { force: req.force })) satisfies PageResult;
    }
    if (req.cmd === "picture") {
      if (!engine || !doc) throw new Error("The OCR worker was not opened.");
      return (await pictureOfPage(doc, req.n, engine, init.langs, tess, req.maxBytes)) satisfies PagePicture;
    }
    // layers: pdf-lib works on the PDF's bytes, so it needs no engine; one that is loaded is released first.
    tess.current?.api.End();
    tess.current = null;
    doc?.destroy();
    doc = null;
    lib?.destroy();
    lib = null;
    return addTextLayers(init.pdf, req.layers, req.total);
  };
  port.on("message", (req: WorkerRequest) => {
    handle(req).then(
      (result) => port.postMessage({ id: req.id, ok: true, result } satisfies WorkerReply, result instanceof Uint8Array ? [result.buffer as ArrayBuffer] : []),
      (e: unknown) => port.postMessage({ id: req.id, ok: false, error: e instanceof Error ? e.message : String(e) } satisfies WorkerReply),
    );
  });
}

if (!isMainThread && (workerData as WorkerInit | undefined)?.toolsnapOcrWorker === 1) void serve(workerData as WorkerInit);

export class TimeoutError extends Error {}

/** The main thread's handle on one worker. */
export class OcrWorker {
  private next = 1;
  private pending = new Map<number, { resolve(v: unknown): void; reject(e: Error): void }>();
  private dead: Error | null = null;
  private constructor(private readonly w: Worker) {
    const fail = (e: Error) => {
      this.dead ??= e;
      for (const p of this.pending.values()) p.reject(e);
      this.pending.clear();
    };
    w.on("message", (m: WorkerReply) => {
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      if (m.ok) p.resolve(m.result);
      else p.reject(new Error(m.error));
    });
    w.on("error", (e) => fail(new Error((e as NodeJS.ErrnoException).code === "ERR_WORKER_OUT_OF_MEMORY" ? "the OCR worker ran out of memory" : `the OCR worker failed: ${e.message}`)));
    w.on("exit", (code) => fail(new Error(`the OCR worker stopped (exit ${code})`)));
  }

  /** entry: the worker's script; default this module (tests running the sources point it at the bundle). */
  static start(init: Omit<WorkerInit, "toolsnapOcrWorker">, entry: string = WORKER_URL): OcrWorker {
    const w = new Worker(new URL(entry), {
      workerData: { ...init, toolsnapOcrWorker: 1 } satisfies WorkerInit,
      resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_MB },
      // It parses files of any origin and needs nothing from the environment, which may hold the user's keys.
      env: {},
      // The worker's stdout would join the companion's, which carries MCP: send it to stderr instead.
      stdout: true,
    });
    w.stdout.pipe(process.stderr);
    return new OcrWorker(w);
  }

  /** Sends a request; past timeoutMs the worker is terminated and TimeoutError thrown. */
  request<T>(body: WorkerRequest extends infer R ? (R extends WorkerRequest ? Omit<R, "id"> : never) : never, timeoutMs: number): Promise<T> {
    if (this.dead) return Promise.reject(this.dead);
    const id = this.next++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        void this.terminate();
        reject(new TimeoutError(`no answer in ${Math.round(timeoutMs / 1000)} s`));
      }, Math.max(1, timeoutMs));
      this.pending.set(id, {
        resolve: (v) => (clearTimeout(timer), resolve(v as T)),
        reject: (e) => (clearTimeout(timer), reject(e)),
      });
      this.w.postMessage({ ...body, id } as WorkerRequest);
    });
  }

  async terminate(): Promise<void> {
    this.dead ??= new Error("the OCR worker was stopped");
    await this.w.terminate().catch(() => {});
  }
}
