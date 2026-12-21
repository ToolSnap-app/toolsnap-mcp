// Fase OCR, brazo B: CPU the Worker would spend preparing one Haiku call:
// base64 of the PDF, and splitting pages out with pdf-lib. Node on the M4 as a proxy.
import { readFileSync } from "node:fs";
import { PDFDocument } from "pdf-lib";
const buf = readFileSync(process.argv[2]);
const t = (f) => { const s = process.cpuUsage(); const r = f(); const e = process.cpuUsage(s); return [(e.user + e.system) / 1000, r]; };
for (let i = 0; i < 3; i++) {
  const [ms] = t(() => buf.toString("base64"));
  const [ms2] = t(() => { let s = ""; const b = new Uint8Array(buf); for (let j = 0; j < b.length; j += 0x8000) s += String.fromCharCode(...b.subarray(j, j + 0x8000)); return btoa(s); });
  console.log(`base64 ${(buf.length / 1e6).toFixed(1)} MB: Buffer ${ms.toFixed(1)} ms, btoa ${ms2.toFixed(1)} ms`);
}
const s0 = process.cpuUsage();
const src = await PDFDocument.load(buf);
const out = await PDFDocument.create();
const pages = await out.copyPages(src, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
pages.forEach((p) => out.addPage(p));
const bytes = await out.save();
const e = process.cpuUsage(s0);
console.log(`pdf-lib load + copy 10 pages + save: ${((e.user + e.system) / 1000).toFixed(0)} ms CPU, ${(bytes.length / 1e6).toFixed(1)} MB`);
