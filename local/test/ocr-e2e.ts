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
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { degrees, PDFDocument, StandardFonts } from "pdf-lib";
import { PDFiumLibrary } from "@hyzyla/pdfium";
import { BUNDLE, check, done, initialized, startClient, tmpDir } from "./_support.js";
import { engineDir, engineStatus } from "../ocr/engine.js";
import { rotate } from "../ocr/image.js";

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

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (b: Uint8Array) => {
  let c = 0xffffffff;
  for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
function png(w: number, h: number, px: Uint8Array): Uint8Array {
  const chunk = (type: string, data: Uint8Array) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, "ascii");
    Buffer.from(data).copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // greyscale
  const raw = Buffer.alloc((w + 1) * h);
  for (let y = 0; y < h; y++) Buffer.from(px.subarray(y * w, (y + 1) * w)).copy(raw, y * (w + 1) + 1);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", new Uint8Array())]);
}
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
check(again.pages.map((p: { status: string }) => p.status).join() === "has_text,has_text,blank", "a second pass skips the pages that already have text");
const clash = await c.tool("pdf_ocr", { path: "scan.pdf", output_path: "scans/scan-ocr.pdf" });
check(clash.isError && /already exists/.test(clash.text), "it never overwrites without overwrite: true");
await c.close();
done();
