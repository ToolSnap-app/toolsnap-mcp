// pdf_ocr end to end with the real engine. Skipped unless TOOLSNAP_OCR_E2E=1
// (the CI sets it on one Node version per system): it downloads the engine
// with `toolsnap ocr install` (about 47 MB of npm tarballs) into a temp
// folder, unless TOOLSNAP_OCR_DIR already holds one.
//
// The scanned PDF is made here, so no binary lives in the repo: text pages
// written with pdf-lib, rendered to grey pixels by PDFium (from the installed
// engine), tilted 2 degrees, and put back as images in a new PDF. Page 2 is
// the same image with /Rotate 90 (a page scanned sideways); page 3 is blank.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { degrees, PDFDocument, StandardFonts } from "pdf-lib";
import { PDFiumLibrary } from "@hyzyla/pdfium";
import { BUNDLE, check, done, initialized, startClient, tmpDir } from "./_support.js";
import { engineDir, engineStatus, loadEngine } from "../ocr/engine.js";
import { startTesseract } from "../ocr/ocr.js";
import { rotate } from "../ocr/image.js";
import { noisePng, png } from "./_ocr-fixtures.js";

if (process.env.TOOLSNAP_OCR_E2E !== "1") {
  console.log("skipped: set TOOLSNAP_OCR_E2E=1 to run pdf_ocr with its real engine");
  process.exit(0);
}

const engine = process.env.TOOLSNAP_OCR_DIR ? path.resolve(process.env.TOOLSNAP_OCR_DIR) : path.join(await tmpDir(), "ocr-engine");
const env = { ...process.env, TOOLSNAP_OCR_DIR: engine };
if (!(await engineStatus(engineDir(env))).installed) {
  const r = spawnSync(process.execPath, [BUNDLE, "ocr", "install"], { env, encoding: "utf8" });
  console.log(r.stdout.trim());
  check(r.status === 0, `toolsnap ocr install exits 0 (${r.stderr.trim()})`);
}
const st = await engineStatus(engineDir(env));
check(st.installed && st.langs.join() === "eng,spa", "the engine is installed and verified");

// --- What runs is the bytes that were checked (review M1): a core JS swapped on disk after loadEngine is never executed.
{
  const copy = path.join(await tmpDir(), "engine-copy");
  await cp(engineDir(env), copy, { recursive: true });
  const loaded = await loadEngine(["eng"], copy);
  await writeFile(path.join(copy, "tesseract-core-simd-lstm.js"), 'throw new Error("tampered core ran");');
  let ran = "";
  try {
    const t = await startTesseract(loaded, ["eng"]);
    t.api.End();
    ran = "the checked core";
  } catch (e) {
    ran = String(e);
  }
  check(ran === "the checked core", `a core swapped after the check is not run (${ran})`);
  let refused = false;
  await loadEngine(["eng"], copy).catch(() => (refused = true));
  check(refused, "and the next call refuses the swapped file");
}

// --- the scanned fixture
const LINES = [
  "Scanned contract between Alpha Industries and Beta Logistics.",
  "The monthly fee is 4,250 dollars, payable on the first business day.",
  "Either party may terminate this agreement with ninety days notice.",
  "La cláusula séptima regula la protección de datos personales.",
  "El arrendatario pagará la fianza antes del quince de enero.",
];
const textDoc = await PDFDocument.create();
const font = await textDoc.embedFont(StandardFonts.Helvetica);
const page = textDoc.addPage([612, 792]);
LINES.forEach((l, i) => page.drawText(l, { x: 60, y: 700 - i * 34, size: 15, font }));
const textPdf = await textDoc.save();

const lib = await PDFiumLibrary.init({ wasmBinary: await readFile(path.join(engineDir(env), "pdfium.wasm")) });
const doc = await lib.loadDocument(textPdf);
const r = await doc.getPage(0).render({ scale: 200 / 72, colorSpace: "Gray", render: async (o) => o.data });
doc.destroy();
lib.destroy();
const tiltedImg = rotate({ width: r.width, height: r.height, px: new Uint8Array(r.data) }, 2);

const scan = await PDFDocument.create();
const img = await scan.embedPng(png(tiltedImg.width, tiltedImg.height, tiltedImg.px));
for (let i = 0; i < 2; i++) {
  const p = scan.addPage([612, 792]);
  p.drawImage(img, { x: 0, y: 0, width: 612, height: 792 });
  if (i === 1) p.setRotation(degrees(90));
}
scan.addPage([612, 792]);
const root = await tmpDir();
const scanPath = path.join(root, "scan.pdf");
await writeFile(scanPath, await scan.save());
const sha = async (p: string) => createHash("sha256").update(await readFile(p)).digest("hex");
const before = await sha(scanPath);

// --- pdf_ocr through the built companion
const c = startClient(["--offline", "--root", root], { env });
await initialized(c);
const t0 = Date.now();
const res = await c.tool("pdf_ocr", { path: "scan.pdf", output_path: "scans/scan-ocr.pdf" });
console.log(`pdf_ocr took ${((Date.now() - t0) / 1000).toFixed(1)} s`);
check(!res.isError, `pdf_ocr answers (${res.isError ? res.text : "ok"})`);
const out = JSON.parse(res.text);
check(out.pages.map((p: { status: string }) => p.status).join() === "ocr,ocr,blank", `statuses ocr, ocr (sideways), blank: ${out.pages.map((p: { status: string }) => p.status).join()}`);
const t1 = String(out.pages[0].text ?? "");
for (const w of ["Alpha Industries", "4,250", "ninety days", "cláusula séptima", "fianza"]) check(t1.includes(w), `page 1 reads "${w}"`);
check(out.pages[0].confidence >= 80, `page 1 confidence ${out.pages[0].confidence}`);
check(Math.abs(Math.abs(out.pages[0].skew_degrees ?? 0) - 2) <= 0.3, `the 2 degree tilt was removed (${out.pages[0].skew_degrees})`);
check(String(out.pages[1].text ?? "").includes("Beta Logistics"), "the sideways page reads too");
check(out.untrusted_content === true && out.next_pages === null, "marked untrusted; nothing left to read");
const written = out.searchable_pdf?.path as string;
check(!!written && written.startsWith(path.join(root, "toolsnap-out")), "the searchable copy is in toolsnap-out/");
check((await sha(scanPath)) === before, "the original is untouched");

// The written copy has a text layer where the words are.
const lib2 = await PDFiumLibrary.init({ wasmBinary: await readFile(path.join(engineDir(env), "pdfium.wasm")) });
const d2 = await lib2.loadDocument(await readFile(written));
const layer1 = d2.getPage(0).getText(), layer2 = d2.getPage(1).getText(), layer3 = d2.getPage(2).getText();
d2.destroy();
lib2.destroy();
check(/Alpha\s+Industries/.test(layer1) && /fianza/.test(layer1), "page 1 of the copy has the OCR text");
check(/Beta\s+Logistics/.test(layer2), "page 2 (rotated) of the copy has it too");
check(layer3.trim() === "", "the blank page gets no text");

// Called again on the copy: every page now has text or is blank, nothing is read twice.
const again = JSON.parse((await c.tool("pdf_ocr", { path: "toolsnap-out/scans/scan-ocr.pdf" })).text);
check(again.pages.map((p: { status: string }) => p.status).join() === "has_text,has_text,blank", `a second pass skips the pages that already have text (coverage ${again.pages.map((p: { existing_text_coverage?: number }) => p.existing_text_coverage).join(", ")})`);
const clash = await c.tool("pdf_ocr", { path: "scan.pdf", output_path: "scans/scan-ocr.pdf" });
check(clash.isError && /already exists/.test(clash.text), "it never overwrites without overwrite: true");

// --- A scan that carries a line of real text (a fax header) is still read (review M3).
const fax = await PDFDocument.create();
const faxFont = await fax.embedFont(StandardFonts.Helvetica);
const faxImg = await fax.embedPng(png(tiltedImg.width, tiltedImg.height, tiltedImg.px));
const fp = fax.addPage([612, 792]);
fp.drawImage(faxImg, { x: 0, y: 0, width: 612, height: 792 });
fp.drawText("FAX FROM +34 900 000 000  21/12/2026 09:14  PAGE 1/1", { x: 40, y: 770, size: 9, font: faxFont });
await writeFile(path.join(root, "fax.pdf"), await fax.save());
const faxOut = JSON.parse((await c.tool("pdf_ocr", { path: "fax.pdf" })).text);
check(faxOut.pages[0].status === "ocr" && String(faxOut.pages[0].text).includes("Alpha Industries"), `a scan with a fax header is read, not skipped (${faxOut.pages[0].status}, coverage ${faxOut.pages[0].existing_text_coverage})`);
check(faxOut.pages[0].existing_text_chars >= 25, `the header's own text is reported (${faxOut.pages[0].existing_text_chars} chars)`);
// force_ocr reads a page that has its own full text layer.
const forced = JSON.parse((await c.tool("pdf_ocr", { path: "toolsnap-out/scans/scan-ocr.pdf", pages: "1", force_ocr: true })).text);
check(forced.pages[0].status === "ocr" && String(forced.pages[0].text).includes("Alpha Industries"), `force_ocr reads a page that already has text (${forced.pages[0].status})`);
await c.close();

// --- Time limits (review A1): a page of noise is stopped, the call hands the rest back, and other tools are not held.
const W = 1700, H = 2200;
const noise = await PDFDocument.create();
for (let i = 0; i < 4; i++) noise.addPage([612, 792]).drawImage(await noise.embedPng(noisePng(W, H)), { x: 0, y: 0, width: 612, height: 792 });
await writeFile(path.join(root, "noise.pdf"), await noise.save());
const c2 = startClient(["--offline", "--root", root], { env: { ...env, TOOLSNAP_OCR_PAGE_SECONDS: "5", TOOLSNAP_OCR_CALL_SECONDS: "12" } });
await initialized(c2);
const tn = Date.now();
const noisy = c2.tool("pdf_ocr", { path: "noise.pdf" });
const other = c2.tool("pdf_text_extract", { path: "scan.pdf" }).then((r) => ({ r, at: Date.now() - tn }));
const nres = await noisy;
const nsec = (Date.now() - tn) / 1000;
check(!nres.isError, `the noise call answers (${nres.isError ? nres.text : "ok"})`);
const nout = JSON.parse(nres.text);
const nst = nout.pages.map((p: { status: string }) => p.status).join();
console.log(`noise: ${nst} in ${nsec.toFixed(1)} s; next_pages ${nout.next_pages}`);
check(nout.pages[0].status === "timeout" && !nout.pages[0].text, "a noise page is stopped at the page limit, with no text");
check(nout.pages.some((p: { status: string }) => p.status === "not_processed") && /^\d/.test(String(nout.next_pages)), "the pages the call had no time for are not_processed and in next_pages");
check(nout.pages.every((p: { status: string; text?: string }) => !p.text), "no text is invented for any of them");
check(nsec < 20, `the call ends near its 12 s budget (${nsec.toFixed(1)} s), not after minutes`);
const o = await other;
check(!o.r.isError && o.at < 25_000, `another local tool sent meanwhile answers right after (${(o.at / 1000).toFixed(1)} s)`);
await c2.close();
done();
