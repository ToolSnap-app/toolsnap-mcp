// pdf_ocr's memory peak, measured (orchestrator condition 2, review M2).
// Skipped unless TOOLSNAP_OCR_E2E=1 and the engine is installed in
// TOOLSNAP_OCR_DIR (ocr-e2e.ts installs it first in the CI).
//
// Runs pdf_ocr in this process, worker included, and reads the process's
// peak resident memory (process.resourceUsage().maxRSS) after two cases:
//   1. ten scanned pages with output_path: the most one call reads;
//   2. a PDF of about 45 MB (one scanned page, the rest large images) with
//      output_path: pdf-lib loads and saves all of it, close to the 50 MB cap;
//   3. a small PDF made to inflate to 24 GB in pdf-lib (second review, N2):
//      the text comes back, the copy is refused, and the memory stays put;
//   4. pictures of three pages of noise, the ones that compress worst.
// Each case runs in its own child so the peaks do not add up.
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { PDFiumLibrary } from "@hyzyla/pdfium";
import { pathToFileURL } from "node:url";
import { BUNDLE, check, done, tmpDir } from "./_support.js";
import { engineDir, engineStatus } from "../ocr/engine.js";
import { runPagePictures, runPdfOcr, type OcrCallDeps } from "../ocr/tool.js";
import { addInflationBomb, noisePng, png } from "./_ocr-fixtures.js";

/** Peak resident memory a case may reach, in MB. */
const LIMIT_MB = 1_200;

const [mode, file, outDir, pages] = process.argv.slice(2);
if (mode === "case" || mode === "pictures") {
  // Child: one pdf_ocr call, then print the peak.
  const deps: OcrCallDeps = {
    // The worker runs from the built bundle, as in the package (and tsx's hooks do not reach workers on Node 20).
    workerUrl: pathToFileURL(BUNDLE).href,
    reader: {
      // As the companion's reader: refuses past maxBytes.
      read: async (p, { maxBytes }) => {
        const b = await readFile(p);
        if (b.byteLength > maxBytes) throw new Error(`${p} is too large (${b.byteLength} bytes, limit ${maxBytes}).`);
        return new Uint8Array(b);
      },
    },
    writePdf: async (target, data) => {
      await writeFile(path.join(outDir, target), data);
      return JSON.stringify({ path: target, bytes: data.byteLength });
    },
  };
  if (mode === "pictures") {
    const content = await runPagePictures({ path: file, pages }, deps);
    console.log(JSON.stringify({ pictures: content.filter((x) => x.type === "image").length, chars: JSON.stringify(content).length, peak_mb: Math.round(process.resourceUsage().maxRSS / 1024) }));
    process.exit(0);
  }
  const result = JSON.parse(await runPdfOcr({ path: file, output_path: "copy.pdf", pages, include_text: false }, deps));
  console.log(JSON.stringify({ summary: result.summary, copy: result.searchable_pdf?.bytes ?? null, copy_error: result.searchable_pdf_error ?? null, peak_mb: Math.round(process.resourceUsage().maxRSS / 1024) }));
  process.exit(0);
}

if (process.env.TOOLSNAP_OCR_E2E !== "1" || !(await engineStatus()).installed) {
  console.log("skipped: set TOOLSNAP_OCR_E2E=1 with the engine installed in TOOLSNAP_OCR_DIR to measure pdf_ocr's memory");
  process.exit(0);
}

// A scanned page: text rendered by PDFium at 200 dpi.
const text = await PDFDocument.create();
const font = await text.embedFont(StandardFonts.Helvetica);
const tp = text.addPage([612, 792]);
for (let i = 0; i < 40; i++) tp.drawText(`Line ${i + 1} of the memory test: the monthly fee is 4,250 dollars.`, { x: 50, y: 750 - i * 17, size: 11, font });
const lib = await PDFiumLibrary.init({ wasmBinary: await readFile(path.join(engineDir(), "pdfium.wasm")) });
const d = await lib.loadDocument(await text.save());
const r = await d.getPage(0).render({ scale: 200 / 72, colorSpace: "Gray", render: async (o) => o.data });
d.destroy();
lib.destroy();
const scanPng = png(r.width, r.height, new Uint8Array(r.data));

const root = await tmpDir();
async function makePdf(name: string, scans: number, bigImages: number, bomb = false): Promise<string> {
  const doc = await PDFDocument.create();
  const img = await doc.embedPng(scanPng);
  for (let i = 0; i < scans; i++) doc.addPage([612, 792]).drawImage(img, { x: 0, y: 0, width: 612, height: 792 });
  for (let i = 0; i < bigImages; i++) doc.addPage([612, 792]).drawImage(await doc.embedPng(noisePng(1700, 2200)), { x: 0, y: 0, width: 612, height: 792 });
  if (bomb) addInflationBomb(doc);
  const file = path.join(root, name);
  await writeFile(file, await doc.save({ useObjectStreams: !bomb }));
  return file;
}

const cases = [
  { name: "10 scanned pages, output_path", file: await makePdf("ten.pdf", 10, 0), pages: "1-10" },
  // Only page 1 is read: the point is pdf-lib holding the whole file.
  { name: "about 45 MB PDF, output_path", file: await makePdf("big.pdf", 1, 8), pages: "1" },
  { name: "a PDF that inflates to 24 GB, output_path", file: await makePdf("bomb.pdf", 1, 0, true), pages: "1", refused: /256 MB once inflated/ },
];
const child = (kind: "case" | "pictures", file: string, pages: string) => spawnSync(process.execPath, [...process.execArgv, new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"), kind, file, root, pages], { encoding: "utf8", env: process.env });
for (const c of cases) {
  const bytes = (await readFile(c.file)).byteLength;
  check(bytes <= 50_000_000, `${c.name}: the fixture is within the output_path cap (${(bytes / 1e6).toFixed(1)} MB)`);
  const run = child("case", c.file, c.pages);
  const line = run.stdout.trim().split("\n").pop() ?? "";
  let out: { summary?: Record<string, number>; copy?: number | null; copy_error?: string | null; peak_mb?: number } = {};
  try {
    out = JSON.parse(line);
  } catch {
    /* reported below */
  }
  console.log(`${c.name} (${(bytes / 1e6).toFixed(1)} MB): peak ${out.peak_mb} MB; ${JSON.stringify(out.summary)}; copy ${out.copy ?? out.copy_error}`);
  check(run.status === 0 && typeof out.peak_mb === "number", `${c.name}: the call completes (${run.stderr.trim().split("\n").slice(-2).join(" | ")})`);
  check((out.peak_mb ?? Infinity) < LIMIT_MB, `${c.name}: peak ${out.peak_mb} MB is under ${LIMIT_MB} MB`);
  if (c.refused) check(!out.copy && c.refused.test(out.copy_error ?? "") && out.summary?.ocr === 1, `${c.name}: the page is read and the copy refused (${out.copy_error})`);
  else check(!!out.copy, `${c.name}: the searchable copy is written`);
}
{
  const run = child("pictures", await makePdf("noise.pdf", 0, 3), "1-3");
  const out = JSON.parse(run.stdout.trim().split("\n").pop() || "{}") as { pictures?: number; chars?: number; peak_mb?: number };
  console.log(`pictures of three pages of noise: peak ${out.peak_mb} MB; ${out.pictures} pictures, ${out.chars} characters`);
  check(run.status === 0 && (out.pictures ?? 0) >= 4 && (out.chars ?? Infinity) < 1_048_576, `pictures: the answer has at least one page and stays under 1 MiB (${run.stderr.trim().split("\n").slice(-2).join(" | ")})`);
  check((out.peak_mb ?? Infinity) < LIMIT_MB, `pictures: peak ${out.peak_mb} MB is under ${LIMIT_MB} MB`);
}
done();
