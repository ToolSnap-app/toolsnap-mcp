/**
 * Generates the small PDFs used by test/pdf-text-extract.ts. The output is
 * committed; run this only to change them:
 *
 *   npx tsx test/fixtures/pdf/make-fixtures.ts
 *
 * custom-encoding.pdf reproduces, in 2 KB, the two things that made the old
 * parser return symbols for the Apple contract and the Fed report (fase 1,
 * 20-12-2026):
 *   - fonts whose codes are not the characters (codes 1, 2, 3… through
 *     /Differences), readable only through their /ToUnicode CMap, written with
 *     a 2-byte codespace on a 1-byte font, the way Acrobat Distiller does;
 *   - font dictionaries and the page tree packed inside an /ObjStm, with an
 *     xref stream, so they are invisible to a byte scan;
 *   - a TJ array kerned inside words, and a Type0 (Identity-H) font on page 2.
 * no-text.pdf is one page that only paints a rectangle and an inline image.
 */
import { writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

interface Obj { num: number; body: Buffer }

/** Assemble a PDF 1.5 with an object stream and an xref stream. */
function buildPdf(plain: Obj[], packed: { num: number; text: string }[], rootNum: number): Buffer {
  const parts: Buffer[] = [Buffer.from("%PDF-1.5\n%\xe2\xe3\xcf\xd3\n", "latin1")];
  const offsets = new Map<number, number>();
  let pos = parts[0].length;
  const push = (b: Buffer) => { parts.push(b); pos += b.length; };

  for (const o of plain) {
    offsets.set(o.num, pos);
    push(Buffer.concat([Buffer.from(`${o.num} 0 obj\n`, "latin1"), o.body, Buffer.from("\nendobj\n", "latin1")]));
  }

  const maxNum = Math.max(...plain.map((o) => o.num), ...packed.map((p) => p.num));
  const stmNum = maxNum + 1;
  const xrefNum = maxNum + 2;
  let header = "";
  let body = "";
  for (const p of packed) {
    header += `${p.num} ${body.length} `;
    body += p.text + "\n";
  }
  const stmData = deflateSync(Buffer.from(header + body, "latin1"));
  offsets.set(stmNum, pos);
  push(Buffer.concat([
    Buffer.from(`${stmNum} 0 obj\n<< /Type /ObjStm /N ${packed.length} /First ${header.length} /Filter /FlateDecode /Length ${stmData.length} >>\nstream\n`, "latin1"),
    stmData,
    Buffer.from("\nendstream\nendobj\n", "latin1"),
  ]));

  // Cross-reference stream: W [1 4 2], type 1 = plain, type 2 = in object stream.
  const size = xrefNum + 1;
  const rows = Buffer.alloc(size * 7);
  const packedIdx = new Map(packed.map((p, i) => [p.num, i]));
  offsets.set(xrefNum, pos);
  for (let n = 0; n < size; n++) {
    const r = n * 7;
    if (offsets.has(n)) {
      rows[r] = 1; rows.writeUInt32BE(offsets.get(n)!, r + 1); rows.writeUInt16BE(0, r + 5);
    } else if (packedIdx.has(n)) {
      rows[r] = 2; rows.writeUInt32BE(stmNum, r + 1); rows.writeUInt16BE(packedIdx.get(n)!, r + 5);
    } else {
      rows[r] = 0; rows.writeUInt32BE(0, r + 1); rows.writeUInt16BE(n === 0 ? 65535 : 0, r + 5);
    }
  }
  const xrefStart = pos;
  push(Buffer.concat([
    Buffer.from(`${xrefNum} 0 obj\n<< /Type /XRef /Size ${size} /W [1 4 2] /Root ${rootNum} 0 R /Length ${rows.length} >>\nstream\n`, "latin1"),
    rows,
    Buffer.from(`\nendstream\nendobj\nstartxref\n${xrefStart}\n%%EOF\n`, "latin1"),
  ]));
  return Buffer.concat(parts);
}

function stream(dict: string, data: Buffer): Buffer {
  return Buffer.concat([
    Buffer.from(`<< ${dict} /Length ${data.length} >>\nstream\n`, "latin1"),
    data,
    Buffer.from("\nendstream", "latin1"),
  ]);
}

/** Encode text with the fixture's private 1-byte code assignment. */
function makeCodes(alphabet: string) {
  const codeOf = new Map<string, number>();
  [...alphabet].forEach((ch, i) => codeOf.set(ch, i + 1));
  const enc = (s: string) => [...s].map((ch) => {
    const c = codeOf.get(ch);
    if (c === undefined) throw new Error(`no code for ${ch}`);
    const oct = c.toString(8).padStart(3, "0");
    return `\\${oct}`;
  }).join("");
  return { codeOf, enc };
}

// ---------------------------------------------------------------------------
// custom-encoding.pdf
// ---------------------------------------------------------------------------
{
  const line1 = "Quarterly revenue grew";
  const line2 = "Net margin 14 percent";
  const alphabet = [...new Set((line1 + line2).replace(/ /g, ""))].join("");
  const { codeOf, enc } = makeCodes(alphabet);

  // Glyph names for /Differences (so the page also renders right in a viewer).
  const glyphName = (ch: string) =>
    /[A-Za-z]/.test(ch) ? ch : ({ "1": "one", "4": "four" } as Record<string, string>)[ch];
  const differences = [...codeOf].map(([ch, c]) => `${c} /${glyphName(ch)}`).join(" ");
  // Distiller-style CMap: 2-byte codespace and keys on a 1-byte font.
  const bfchar = [...codeOf]
    .map(([ch, c]) => `<${c.toString(16).padStart(4, "0")}> <${ch.charCodeAt(0).toString(16).padStart(4, "0")}>`)
    .join("\n");
  const cmap1 = `/CIDInit /ProcSet findresource begin 12 dict begin begincmap
/CMapName /Fixture-UCS def /CMapType 2 def
1 begincodespacerange <0000> <FFFF> endcodespacerange
${codeOf.size} beginbfchar
${bfchar}
endbfchar
endcmap CMapName currentdict /CMap defineresource pop end end`;

  // "Quarterly revenue grew": kerned inside words (small TJ numbers), word gaps
  // as large negative numbers. Line 2 is placed word by word with Td, no spaces.
  const [w1, w2, w3] = line1.split(" ");
  const tj = `[(${enc(w1.slice(0, 4))}) 12 (${enc(w1.slice(4))}) -280 (${enc(w2.slice(0, 3))}) -8 (${enc(w2.slice(3))}) -280 (${enc(w3)})] TJ`;
  const td = line2.split(" ").map((w, i) => `${i === 0 ? "" : "60 0 Td "}(${enc(w)}) Tj`).join(" ");
  const content1 = `BT /F1 12 Tf 72 720 Td ${tj} ET\nBT /F1 12 Tf 72 700 Td ${td} ET`;

  // Page 2: Type0 / Identity-H, 2-byte CIDs 0x0101.. mapped by a bfrange.
  const text2 = "Page two total 42";
  const cids = [...text2].map((ch) => 0x0100 + ch.charCodeAt(0));
  const hex = cids.map((c) => c.toString(16).padStart(4, "0")).join("");
  const cmap2 = `/CIDInit /ProcSet findresource begin 12 dict begin begincmap
/CMapName /Fixture-UCS2 def /CMapType 2 def
1 begincodespacerange <0000> <FFFF> endcodespacerange
1 beginbfrange <0120> <017f> <0020> endbfrange
endcmap CMapName currentdict /CMap defineresource pop end end`;
  const content2 = `BT /F2 11 Tf 72 720 Td <${hex}> Tj ET`;

  const plain: Obj[] = [
    { num: 4, body: stream("/Filter /FlateDecode", deflateSync(Buffer.from(content1, "latin1"))) },
    { num: 7, body: stream("", Buffer.from(cmap1, "latin1")) },
    { num: 8, body: stream("", Buffer.from(content2, "latin1")) },
    { num: 11, body: stream("", Buffer.from(cmap2, "latin1")) },
  ];
  const packed = [
    { num: 1, text: "<< /Type /Catalog /Pages 2 0 R >>" },
    { num: 2, text: "<< /Type /Pages /Kids [3 0 R 9 0 R] /Count 2 /Resources << /Font << /F1 5 0 R /F2 10 0 R >> >> >>" },
    { num: 3, text: "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>" },
    { num: 5, text: `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding 6 0 R /ToUnicode 7 0 R >>` },
    { num: 6, text: `<< /Type /Encoding /Differences [${differences}] >>` },
    { num: 9, text: "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 8 0 R >>" },
    { num: 10, text: "<< /Type /Font /Subtype /Type0 /BaseFont /Helvetica /Encoding /Identity-H /DescendantFonts [12 0 R] /ToUnicode 11 0 R >>" },
    { num: 12, text: "<< /Type /Font /Subtype /CIDFontType2 /BaseFont /Helvetica /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /DW 556 >>" },
  ];
  writeFileSync(join(here, "custom-encoding.pdf"), buildPdf(plain, packed, 1));
}

// ---------------------------------------------------------------------------
// no-text.pdf
// ---------------------------------------------------------------------------
{
  const content = "q 0.2 0.4 0.6 rg 72 600 200 100 re f Q\nq 40 0 0 40 72 500 cm BI /W 2 /H 2 /BPC 8 /CS /G ID \x00BT\xff EI Q";
  const plain: Obj[] = [{ num: 4, body: stream("", Buffer.from(content, "latin1")) }];
  const packed = [
    { num: 1, text: "<< /Type /Catalog /Pages 2 0 R >>" },
    { num: 2, text: "<< /Type /Pages /Kids [3 0 R] /Count 1 >>" },
    { num: 3, text: "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>" },
  ];
  writeFileSync(join(here, "no-text.pdf"), buildPdf(plain, packed, 1));
}

console.log("wrote custom-encoding.pdf and no-text.pdf");
