// Fase OCR, brazo A: writes a searchable PDF from a scanned PDF and the word
// boxes Tesseract returned (out/<engine>/<id>.words.json, PDF points, origin
// top-left). Each word is set in Helvetica, text render mode 3 (invisible),
// font size from the box height and horizontal scaling so it spans the box.
// Usage: node make-searchable.mjs <in.pdf> <words.json> <out.pdf>
import { readFileSync, writeFileSync } from "node:fs";
import { PDFDocument, StandardFonts, pushGraphicsState, popGraphicsState, beginText, endText, setFontAndSize, setTextRenderingMode, TextRenderingMode, moveText, showText, PDFOperator, PDFNumber } from "pdf-lib";

const [inPdf, wordsJson, outPdf] = process.argv.slice(2);
const doc = await PDFDocument.load(readFileSync(inPdf));
const font = await doc.embedFont(StandardFonts.Helvetica);
const words = JSON.parse(readFileSync(wordsJson, "utf8"));
const byPage = new Map();
for (const w of words) (byPage.get(w.page) ?? byPage.set(w.page, []).get(w.page)).push(w);

const fontKey = "FOcr";
for (const [n, ws] of byPage) {
  const page = doc.getPage(n - 1);
  const { x: mx, y: my, height } = page.getMediaBox();
  const fontName = page.node.newFontDictionary(fontKey, font.ref);
  const ops = [pushGraphicsState(), beginText(), setTextRenderingMode(TextRenderingMode.Invisible)];
  for (const w of ws) {
    const text = w.text.replace(/[^\x20-\x7E\u00A0-\u00FF]/g, "?");
    if (!text.trim()) continue;
    const h = w.y1 - w.y0, wd = w.x1 - w.x0;
    if (h <= 0 || wd <= 0) continue;
    const size = Math.max(1, h * 0.95);
    const natural = font.widthOfTextAtSize(text, size);
    const scale = natural > 0 ? (100 * wd) / natural : 100;
    ops.push(
      setFontAndSize(fontName, size),
      PDFOperator.of("Tz", [PDFNumber.of(+scale.toFixed(2))]),
      PDFOperator.of("Tm", [1, 0, 0, 1, mx + w.x0, my + height - w.y1 + h * 0.2].map((v) => PDFNumber.of(+(+v).toFixed(2)))),
      showText(font.encodeText(text)),
    );
  }
  ops.push(endText(), popGraphicsState());
  page.pushOperators(...ops);
}
writeFileSync(outPdf, await doc.save());
console.error(`wrote ${outPdf}: ${words.length} words on ${byPage.size} pages`);
