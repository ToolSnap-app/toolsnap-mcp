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
import { degrees, PDFDocument, StandardFonts, type PDFPage } from "pdf-lib";
import { PDFiumLibrary } from "@hyzyla/pdfium";
import { BUNDLE, check, done, initialized, startClient, tmpDir } from "./_support.js";
import { engineDir, engineStatus, loadEngine } from "../ocr/engine.js";
import { startTesseract } from "../ocr/ocr.js";
import { rotate, skewAngle } from "../ocr/image.js";
import { addXrefBomb, greyScan, noisePng, photocopy, png, unpng } from "./_ocr-fixtures.js";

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
/** How far apart the print of two pictures is, by squares of 16 pixels: 0 for the same words in the same places. */
const printApart = (...two: ReturnType<typeof unpng>[]) => {
  const [a, b] = two.map((s) => {
    const ink = new Float64Array(98 * 60);
    s.px.forEach((v, i) => void (v < 128 && ink[Math.floor(i / s.width / 16) * 98 + Math.floor((i % s.width) / 16)]++));
    return ink;
  });
  return a.reduce((sum, v, i) => sum + Math.abs(v - b[i]), 0) / a.reduce((x, y) => x + y, 0);
};
/** pdf_ocr with page_images: the answer, the strips of each page and the size of the whole result. */
const pictures = async (args: Record<string, unknown>) => {
  const { result } = await c.call("tools/call", { name: "pdf_ocr", arguments: { page_images: true, ...args } });
  const of = new Map<number, ReturnType<typeof unpng>[]>();
  let at = 0;
  for (const x of result.content.slice(1) as { type: string; text?: string; data?: string; mimeType?: string }[]) {
    if (x.type === "text") of.set((at = Number(/^Page (\d+):$/.exec(x.text!)![1])), []);
    else if (x.type === "image" && x.mimeType === "image/png") of.get(at)!.push(unpng(Buffer.from(x.data!, "base64")));
  }
  return { answer: JSON.parse(result.content[0].text), of, bytes: JSON.stringify(result).length };
};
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

// The same pages as pictures: straight and the right way up, for an assistant that sees images.
check(out.pages_to_check === undefined && out.check_note === undefined, `pages that read well are not listed to be checked (${out.pages_to_check})`);
{
  const four = await PDFDocument.create();
  for (const p of await four.copyPages(scan, [0, 0, 0, 0])) four.addPage(p);
  await writeFile(path.join(root, "four.pdf"), await four.save());
  const most = await pictures({ path: "four.pdf", pages: "1-4" });
  check(most.answer.pages.length === 3 && most.of.size === 3 && most.answer.next_pages === "4", `at most three pages a call, the rest in next_pages (${most.answer.pages.length}; ${most.answer.next_pages})`);
  const { answer, of } = await pictures({ path: "scan.pdf", pages: "1-3" });
  const [p1, p2] = [of.get(1)!, of.get(2)!], shape = (p: typeof p1) => p.map((s) => `${s.width}x${s.height}`).join();
  check(answer.pages.map((p: { status: string }) => p.status).join() === "picture,picture,blank" && of.size === 2 && answer.next_pages === null && answer.untrusted_content === true, `two pictures and a blank page (${JSON.stringify(answer.pages)})`);
  check(p1.length === 4 && p1.every((s) => s.width === 1568), `a page is four strips (${shape(p1)})`);
  check(Math.abs(skewAngle(p1[0])) <= 0.3, `the tilt of the scan is gone (${skewAngle(p1[0])})`);
  // The same print scanned sideways: turned, its first strip has the same lines in the same place.
  const apart = printApart(p1[0], p2[0]);
  check(p2.length === 4 && apart < 0.2, `the sideways page comes the right way up (${shape(p2)}; ${(apart * 100).toFixed(0)} % apart)`);
}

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
for (const bad of ["contrato año.pdf", "/tmp/x.pdf", "../x.pdf", "scans/scan-ocr.pdf"]) {
  const t = Date.now();
  const refused = await c.tool("pdf_ocr", { path: "scan.pdf", output_path: bad });
  check(refused.isError && Date.now() - t < 1000, `output_path "${bad}" is refused before any page is read (${Date.now() - t} ms)`);
}
const noCopy = JSON.parse((await c.tool("pdf_ocr", { path: "scan.pdf", pages: "3", output_path: "scans/blank.pdf" })).text);
check(noCopy.searchable_pdf === null && /no page was read/.test(noCopy.searchable_pdf_error), "with no page read there is no copy, and it says so");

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
// The same fax as a gateway stores it, in strips of 64 rows, and inside a form (second review, N3).
{
  const strips = await PDFDocument.create();
  const sf = await strips.embedFont(StandardFonts.Helvetica);
  const sp = strips.addPage([612, 792]);
  const { width: iw, height: ih, px } = tiltedImg;
  for (let y = 0; y < ih; y += 64) {
    const rows = Math.min(64, ih - y);
    sp.drawImage(await strips.embedPng(png(iw, rows, px.subarray(y * iw, (y + rows) * iw))), { x: 0, y: 792 * (1 - (y + rows) / ih), width: 612, height: (792 * rows) / ih });
  }
  const header = "FAX FROM +34 900 000 000  21/12/2026 09:14  PAGE 1/1";
  sp.drawText(header, { x: 40, y: 770, size: 9, font: sf });
  const fpage = strips.addPage([612, 792]);
  const [form] = await strips.embedPdf(await scan.save(), [0]);
  fpage.drawPage(form);
  fpage.drawText(header, { x: 40, y: 770, size: 9, font: sf });
  await writeFile(path.join(root, "strips.pdf"), await strips.save());
  const s = JSON.parse((await c.tool("pdf_ocr", { path: "strips.pdf" })).text);
  check(s.pages.every((p: { status: string; text?: string }) => p.status === "ocr" && String(p.text).includes("Alpha Industries")), `a fax stored in strips or inside a form is read too (${s.pages.map((p: { status: string }) => p.status).join()})`);
}

// A page whose only print is one line is not blank, and a page with a few specks is (second review, N7).
{
  const one = await PDFDocument.create();
  const of = await one.embedFont(StandardFonts.Helvetica);
  one.addPage([612, 792]).drawText("Total amount due on signature: 45,000 euros. Madrid, 14 March 2026", { x: 60, y: 400, size: 12, font: of });
  const white = new Uint8Array(1700 * 2200).fill(255);
  const specks = white.slice();
  for (let k = 0; k < 400; k++) specks[Math.floor((k * 7_919_993) % specks.length)] = 0;
  for (const px of [specks, white]) one.addPage([612, 792]).drawImage(await one.embedPng(png(1700, 2200, px)), { x: 0, y: 0, width: 612, height: 792 });
  await writeFile(path.join(root, "one.pdf"), await one.save());
  const s = JSON.parse((await c.tool("pdf_ocr", { path: "one.pdf", force_ocr: true })).text);
  const s2 = JSON.parse((await c.tool("pdf_ocr", { path: "one.pdf", pages: "2-3" })).text);
  check(s.pages[0].status === "ocr" && /45,000 euros/.test(s.pages[0].text), `a single printed line is read (${s.pages[0].status}: ${s.pages[0].text})`);
  check([...s.pages.slice(1), ...s2.pages].every((p: { status: string }) => p.status === "blank"), `specks and white pages are blank, with force_ocr or without (${[...s.pages.slice(1), ...s2.pages].map((p: { status: string }) => p.status).join()})`);
  check(/white, or it could not be decoded/.test(s2.pages[1].note ?? "") && !s2.pages[0].note, "a picture that shows nothing at all is pointed out");
}

// A duplex scan in grey: the blank back of a sheet is blank at once, even with the front showing through; one
// line on the same grey paper is read. Taking the paper for print cost 30 s a page (third pass, R1).
{
  const { width: gw, height: gh } = r, front = new Uint8Array(r.data);
  const mirror = (i: number) => 255 - front[i - (i % gw) + gw - 1 - (i % gw)];
  const band = (i: number) => (Math.floor(i / gw) < gh * 0.13 ? 255 - front[i] : 0); // only the first printed line
  const grey = await PDFDocument.create();
  const amber = (i: number) => (front[i] - 255) * 0.25; // white print on a coloured ground (fourth pass, S1)
  for (const [ink, o] of [[() => 0], [(i: number) => mirror(i) * 0.08], [(i: number) => band(i) * 0.75], [amber, { paper: 190, fall: 0 }]] as [(i: number) => number, object?][]) {
    grey.addPage([612, 792]).drawImage(await grey.embedPng(png(gw, gh, greyScan(gw, gh, ink, o))), { x: 0, y: 0, width: 612, height: 792 });
  }
  await writeFile(path.join(root, "grey.pdf"), await grey.save());
  const s = JSON.parse((await c.tool("pdf_ocr", { path: "grey.pdf" })).text);
  console.log(`grey pages: ${s.pages.map((p: { status: string; seconds: number }) => `${p.status} ${p.seconds} s`).join(", ")}`);
  check(s.pages[0].status === "blank" && s.pages[1].status === "blank", `the blank back of a grey scan is blank, also with the front showing through (${s.pages[0].status}, ${s.pages[1].status})`);
  check(s.pages[2].status === "ocr" && /Alpha Industries/.test(s.pages[2].text ?? ""), `one line on grey paper is read (${s.pages[2].status}: ${s.pages[2].text ?? ""})`);
  check(s.pages[3].status === "ocr" && /Beta Logistics/.test(s.pages[3].text ?? ""), `white print on a coloured ground is read (${s.pages[3].status})`);
}

// A cross-reference stream that claims two thousand million entries used to end the whole companion (third pass, R3).
{
  const x = await PDFDocument.load(await scan.save());
  addXrefBomb(x);
  await writeFile(path.join(root, "xref.pdf"), await x.save({ useObjectStreams: false }));
  const r = await c.tool("pdf_ocr", { path: "xref.pdf", pages: "1", output_path: "scans/xref.pdf" });
  check(!r.isError && !!JSON.parse(r.text).searchable_pdf, `a PDF with a cross-reference table that lies about its size gets its copy (${r.isError ? r.text : JSON.parse(r.text).searchable_pdf_error ?? "ok"})`);
}

// force_ocr reads a page that has its own full text layer.
const forced = JSON.parse((await c.tool("pdf_ocr", { path: "toolsnap-out/scans/scan-ocr.pdf", pages: "1", force_ocr: true })).text);
check(forced.pages[0].status === "ocr" && String(forced.pages[0].text).includes("Alpha Industries"), `force_ocr reads a page that already has text (${forced.pages[0].status})`);

// --- Text on the shade of a photocopy, on an even grey and on a picture, and a book opened on the glass. Without the
// clean-up, the shaded lines vanish with a confidence of 95 on the page; with one tilt for both pages of the book, lines lose their start.
{
  const shaded = await PDFDocument.create();
  const sf = await shaded.embedFont(StandardFonts.TimesRoman);
  // Every line has words of its own and a number, so a lost or changed line is noticed.
  const WORDS = "the tenant shall keep every room in good repair and give notice before any work begins while owners may visit once each season to check pipes roof windows and heating costs are shared by both sides unless a judge decides otherwise after hearing witnesses called from nearby towns".split(" ");
  const line = (i: number) => {
    const w = Array.from({ length: 13 }, (_, k) => WORDS[(i * 7 + k) % WORDS.length]);
    w.splice(3 + (i % 6), 0, String(417 + i * 53));
    return w.join(" ");
  };
  const text = (p: PDFPage, from: number, x: number, size: number) => {
    for (let i = 0; i < 36; i++) p.drawText(line(from + i), { x, y: p.getHeight() - 60 - i * 18, size, font: sf });
  };
  text(shaded.addPage([612, 792]), 0, 60, 11);
  for (const from of [0, 36]) text(shaded.addPage([540, 760]), from, 50, 10.5);
  const lib4 = await PDFiumLibrary.init({ wasmBinary: await readFile(path.join(engineDir(env), "pdfium.wasm")) });
  const d4 = await lib4.loadDocument(await shaded.save());
  const shots = [];
  for (const i of [0, 1, 2]) {
    const r = await d4.getPage(i).render({ scale: 200 / 72, colorSpace: "Gray", render: async (o) => o.data });
    shots.push({ width: r.width, height: r.height, px: new Uint8Array(r.data) });
  }
  d4.destroy();
  const book = await PDFDocument.create();
  const add = async (g: { width: number; height: number; px: Uint8Array }, w: number, h: number) => void book.addPage([w, h]).drawImage(await book.embedPng(png(g.width, g.height, g.px)), { x: 0, y: 0, width: w, height: h });
  const [one, left, right] = shots, box = (y: number) => y > one.height * 0.2 && y < one.height * 0.6;
  await add({ ...one, px: photocopy(one.width, one.height, one.px, (_x, y) => (box(y) ? 0.25 : 0)) }, 612, 792);
  // The same shade as an even grey, which Tesseract alone takes for a picture.
  await add({ ...one, px: one.px.map((v, i) => (box(Math.floor(i / one.width)) ? v * 0.75 : v)) }, 612, 792);
  // On the texture of a picture the lines are still lost, and the page has to say so.
  const texture = (x: number, y: number) => 0.65 + 0.2 * Math.sin(x / 11 + 3 * Math.sin(y / 17));
  await add({ ...one, px: one.px.map((v, i) => (box(Math.floor(i / one.width)) ? v * texture(i % one.width, Math.floor(i / one.width)) : v)) }, 612, 792);
  const l = rotate(left, 1.5), r = rotate(right, -0.4), W2 = l.width + r.width, open = new Uint8Array(W2 * l.height);
  for (let y = 0; y < l.height; y++) (open.set(l.px.subarray(y * l.width, (y + 1) * l.width), y * W2), open.set(r.px.subarray(y * r.width, (y + 1) * r.width), y * W2 + l.width));
  // The shade of the fold, between the two pages.
  await add({ width: W2, height: l.height, px: photocopy(W2, l.height, open, (x) => 0.6 * Math.exp(-Math.abs(x / W2 - 0.5) / 0.03) + 0.02) }, 1080, 760);
  await writeFile(path.join(root, "shaded.pdf"), await book.save());
  const s = JSON.parse((await c.tool("pdf_ocr", { path: "shaded.pdf", output_path: "scans/shaded.pdf" })).text);
  console.log(`shaded pages: ${s.pages.map((p: { status: string; seconds: number; confidence: number }) => `${p.status} ${p.confidence} ${p.seconds} s`).join(", ")}`);
  const lost = (t: string, from: number, n: number) => Array.from({ length: n }, (_, i) => line(from + i)).filter((x) => !t.replace(/\s+/g, " ").includes(x));
  const [dots, even, picture, spread] = s.pages;
  check(dots.status === "ocr" && lost(dots.text, 0, 36).length === 0 && !dots.note, `every line on a shade of dots is read (lost ${lost(dots.text ?? "", 0, 36).length} of 36; ${dots.note ?? "no note"})`);
  check(even.status === "ocr" && lost(even.text, 0, 36).length === 0 && !even.note, `every line on an even grey is read (lost ${lost(even.text ?? "", 0, 36).length} of 36; ${even.note ?? "no note"})`);
  check(lost(picture.text ?? "", 0, 36).length > 10 && picture.confidence > 85 && /no word was read in an area with print/.test(picture.note ?? ""), `an area that was not read is pointed out, whatever the confidence (${picture.confidence}; ${picture.note})`);
  check(lost(spread.text ?? "", 0, 72).length <= 1 && /^two pages on one sheet[^;]*$/.test(spread.note ?? ""), `both pages of an open book are read, each with its own tilt (lost ${lost(spread.text ?? "", 0, 72).length} of 72; ${spread.note})`);
  const d5 = await lib4.loadDocument(await readFile(s.searchable_pdf.path));
  const copyText = d5.getPage(3).getText().replace(/\s+/g, " ");
  d5.destroy();
  lib4.destroy();
  check([1, 70].every((i) => copyText.includes(line(i))), "the searchable copy of the open book has the text of both pages");
  const toCheck = String(s.pages_to_check ?? "");
  check(toCheck.startsWith("3") && s.check_note.includes(`pages: "${toCheck}"`) && /ask the user first/.test(s.check_note), `the page with an area that was not read is listed, with how to look at it (${toCheck})`);
  // Heavy pages do not all fit in one answer: next_pages leads through them. An open book comes one page after the other.
  const seen = new Map<number, ReturnType<typeof unpng>[]>(), sizes: number[] = [];
  let next: string | null = "1-4", last = null;
  for (let calls = 0; next && calls < 4; calls++) {
    const look = await pictures({ path: "shaded.pdf", pages: next });
    for (const [n, strips] of look.of) seen.set(n, strips);
    sizes.push(look.bytes);
    next = look.answer.next_pages;
    last = look.answer.pages.at(-1);
  }
  check(next === null && [1, 2, 3].every((n) => seen.get(n)?.length === 4), `following next_pages shows every page (${[...seen].map(([n, s]) => `${n}: ${s.length}`).join(", ")}; ${sizes.length} calls)`);
  check(seen.get(4)!.length >= 8 && /two pages on one sheet/.test(last.note), `an open book is shown one page after the other (${seen.get(4)!.length} strips)`);
  // The same book scanned upside down: the same strips, in the same order.
  const over = await PDFDocument.create();
  const [flipped] = await over.copyPages(book, [3]);
  over.addPage(flipped).setRotation(degrees(180));
  await writeFile(path.join(root, "over.pdf"), await over.save());
  const [up, down] = [seen.get(4)!, (await pictures({ path: "over.pdf", pages: "1" })).of.get(1)!];
  const far = up.map((x, i) => (down[i] ? printApart(x, down[i]) : 1)), other = printApart(up[0], up[Math.ceil(up.length / 2)]);
  check(up.length === down.length && far.every((x) => x < other / 2), `an open book scanned upside down is shown in the same order (${far.map((x) => x.toFixed(2)).join(", ")} apart; its two pages, ${other.toFixed(2)})`);
  check(sizes.every((n) => n < 1_048_576), `answers stay under 1 MiB (${sizes.join(", ")})`);
}

// --- A dense page scanned upside down, or sideways, is read within the page's limit (second review, N6).
{
  const dense = await PDFDocument.create();
  const df = await dense.embedFont(StandardFonts.TimesRoman);
  const dp = dense.addPage([612, 792]);
  for (let i = 0; i < 58; i++) dp.drawText(`${i + 1}. The monthly fee is payable on the first business day, and either party may end it with notice.`, { x: 50, y: 750 - i * 12.5, size: 10.5, font: df });
  const lib3 = await PDFiumLibrary.init({ wasmBinary: await readFile(path.join(engineDir(env), "pdfium.wasm")) });
  const d3 = await lib3.loadDocument(await dense.save());
  const r3 = await d3.getPage(0).render({ scale: 200 / 72, colorSpace: "Gray", render: async (o) => o.data });
  const turned = await PDFDocument.create();
  const ti = await turned.embedPng(png(r3.width, r3.height, new Uint8Array(r3.data)));
  d3.destroy();
  lib3.destroy();
  for (const a of [180, 270]) {
    const p = turned.addPage([612, 792]);
    p.drawImage(ti, { x: 0, y: 0, width: 612, height: 792 });
    p.setRotation(degrees(a));
  }
  await writeFile(path.join(root, "turned.pdf"), await turned.save());
  const s = JSON.parse((await c.tool("pdf_ocr", { path: "turned.pdf" })).text);
  console.log(`turned pages: ${s.pages.map((p: { status: string; seconds: number }) => `${p.status} ${p.seconds} s`).join(", ")}`);
  check(s.pages.every((p: { status: string; text?: string }) => p.status === "ocr" && /first business day/.test(p.text ?? "")), "dense pages upside down and sideways are read");
}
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
const queued = c2.tool("pdf_ocr", { path: "noise.pdf", pages: "2" }).then((r) => ({ r, at: Date.now() - tn }));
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
// Time spent waiting counts (third pass, R2): the second call does not start another 12 s, and says what to do.
const late = await queued;
check(late.r.isError && /one pdf_ocr call at a time/.test(late.r.text) && late.at < nsec * 1000 + 1500, `a second pdf_ocr sent at the same time answers right after the first (${(late.at / 1000).toFixed(1)} s: ${late.r.text.slice(0, 60)}…)`);
const o = await other;
check(!o.r.isError && o.at < 25_000, `another local tool sent meanwhile answers right after (${(o.at / 1000).toFixed(1)} s)`);
await c2.close();

// The page's limit no shorter than the call's: the first page still gets an answer, so next_pages moves on (second review, N5).
const c3 = startClient(["--offline", "--root", root], { env: { ...env, TOOLSNAP_OCR_PAGE_SECONDS: "30", TOOLSNAP_OCR_CALL_SECONDS: "5" } });
await initialized(c3);
const stuck = JSON.parse((await c3.tool("pdf_ocr", { path: "noise.pdf", pages: "1-2" })).text);
check(stuck.pages[0].status === "timeout" && stuck.next_pages === "2", `a page that fills the whole call is given up, not offered again (${stuck.pages[0].status}, next_pages ${stuck.next_pages})`);

// --- The client cancels (second review, N1): the page is stopped, the queue moves on, and no answer is sent.
{
  const send = (m: object) => void c3.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
  const ocr = (id: string) => send({ id, method: "tools/call", params: { name: "pdf_ocr", arguments: { path: "noise.pdf", output_path: "scans/noise.pdf" } } });
  ocr("cancel-1");
  ocr("cancel-2");
  await new Promise((r) => setTimeout(r, 1500));
  const t = Date.now();
  for (const requestId of ["cancel-1", "cancel-2"]) send({ method: "notifications/cancelled", params: { requestId, reason: "timeout" } });
  const after = await c3.tool("pdf_text_extract", { path: "scan.pdf" });
  const waited = Date.now() - t;
  check(!after.isError && waited < 2000, `after a cancel the next local tool runs at once (${waited} ms)`);
  check(!c3.stdout.some((l) => /"cancel-[12]"/.test(l)), "the cancelled calls get no answer");
  send({ id: "cancel-3", method: "tools/call", params: { name: "pdf_ocr", arguments: { path: "noise.pdf", pages: "1-3", page_images: true } } });
  await new Promise((r) => setTimeout(r, 700));
  send({ method: "notifications/cancelled", params: { requestId: "cancel-3" } });
  const t3 = Date.now();
  await c3.tool("pdf_text_extract", { path: "scan.pdf" });
  check(Date.now() - t3 < 2000 && !c3.stdout.some((l) => l.includes('"cancel-3"')), `asking for pictures can be cancelled too (${Date.now() - t3} ms)`);
  const ok = JSON.parse((await c3.tool("pdf_ocr", { path: "scan.pdf", pages: "3" })).text);
  check(ok.pages[0].status === "blank", "and pdf_ocr works again after it");
}
await c3.close();
done();
