/**
 * Hostile PDFs for pdf_text_extract, from the robustness review of PR #171
 * (vault: mcp.toolsnap.app/23-plan/REVISION-PR171.md). Each one is a few KB
 * that used to cost seconds to minutes of CPU or gigabytes of memory. They are
 * built in memory by test/pdf-hostile.ts (the bomb alone would be 1 MB on disk);
 * `npx tsx test/fixtures/pdf/hostile/hostile.ts <dir>` writes them out to look at.
 */
import { createDeflate, deflateSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

type Obj = { num: number; body: string | Buffer };

function build(objs: Obj[], rootNum = 1): Buffer {
  const parts: Buffer[] = [Buffer.from("%PDF-1.7\n", "latin1")];
  for (const o of objs) {
    parts.push(Buffer.from(`${o.num} 0 obj\n`, "latin1"));
    parts.push(typeof o.body === "string" ? Buffer.from(o.body, "latin1") : o.body);
    parts.push(Buffer.from("\nendobj\n", "latin1"));
  }
  parts.push(Buffer.from(`trailer\n<< /Root ${rootNum} 0 R >>\n%%EOF\n`, "latin1"));
  return Buffer.concat(parts);
}

function stream(dict: string, data: Buffer, flate = true): Buffer {
  const d = flate ? deflateSync(data, { level: 9 }) : data;
  return Buffer.concat([
    Buffer.from(`<< ${dict} ${flate ? "/Filter /FlateDecode" : ""} /Length ${d.length} >>\nstream\n`, "latin1"),
    d,
    Buffer.from("\nendstream", "latin1"),
  ]);
}

const CAT = { num: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" };
const HELV = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";
const ONE_PAGE = { num: 2, body: "<< /Type /Pages /Kids [3 0 R] /Count 1 >>" };
const PAGE = { num: 3, body: "<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>" };

/** 1. Form XObjects in a chain, each calling the next 20 times: 20^8 executions. */
export function formFanout(): Buffer {
  const objs: Obj[] = [CAT, ONE_PAGE];
  const L = 8, F = 20;
  const formNum = (i: number) => 10 + i;
  objs.push({ num: 3, body: `<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> /XObject << /X ${formNum(0)} 0 R >> >> /Contents 5 0 R >>` });
  objs.push({ num: 4, body: HELV });
  objs.push({ num: 5, body: stream("", Buffer.from("BT /F1 12 Tf ET /X Do")) });
  for (let i = 0; i < L; i++) {
    const content = i < L - 1 ? "/X Do ".repeat(F) : "BT /F1 12 Tf 10 10 Td (A) Tj ET";
    const res = i < L - 1 ? `/XObject << /X ${formNum(i + 1)} 0 R >>` : "/Font << /F1 4 0 R >>";
    objs.push({ num: formNum(i), body: stream(`/Type /XObject /Subtype /Form /BBox [0 0 100 100] /Resources << ${res} >>`, Buffer.from(content)) });
  }
  return build(objs);
}

function withToUnicode(cmap: string): Buffer {
  return build([
    CAT, ONE_PAGE, PAGE,
    { num: 4, body: "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /ToUnicode 6 0 R >>" },
    { num: 5, body: stream("", Buffer.from("BT /F1 12 Tf (A) Tj ET")) },
    { num: 6, body: stream("", Buffer.from(cmap, "latin1")) },
  ]);
}

/** 2a. 20,000 bfranges over the same 65,536 codes (CPU). */
export function bfrangeCpu(): Buffer {
  const n = 20_000;
  return withToUnicode(
    "/CIDInit /ProcSet findresource begin 12 dict begin begincmap\n1 begincodespacerange <0000> <FFFF> endcodespacerange\n" +
      `${n} beginbfrange\n` + "<0000> <FFFF> <0041>\n".repeat(n) + "endbfrange\nendcmap end end",
  );
}

/** 2b. 256 bfranges of 3-byte codes: 16 M distinct keys (memory). */
export function bfrangeMem(): Buffer {
  let body = "";
  for (let h = 0; h < 256; h++) {
    const x = h.toString(16).padStart(2, "0");
    body += `<${x}0000> <${x}FFFF> <0041>\n`;
  }
  return withToUnicode("begincmap\n1 begincodespacerange <000000> <FFFFFF> endcodespacerange\n256 beginbfrange\n" + body + "endbfrange\nendcmap");
}

/** 3. An ObjStm whose 20,000 entries all point at one 50,000-element array. */
export function objstmAmp(): Buffer {
  const N = 20_000;
  const big = "[" + "0 ".repeat(50_000) + "]";
  let head = "";
  for (let i = 0; i < N; i++) head += `${1000 + i} 0 `;
  const data = Buffer.from(head + big, "latin1");
  return build([
    CAT, ONE_PAGE, PAGE, { num: 4, body: HELV },
    { num: 5, body: stream("", Buffer.from("BT /F1 12 Tf (Hi) Tj ET")) },
    { num: 9, body: stream(`/Type /ObjStm /N ${N} /First ${head.length}`, data) },
  ]);
}

/** 4. 200,000 digits in a row (quadratic object-index regex). */
export function digits(): Buffer {
  return build([
    CAT, ONE_PAGE, PAGE, { num: 4, body: HELV },
    { num: 5, body: stream("", Buffer.from("BT /F1 12 Tf (Hello) Tj ET")) },
    { num: 7, body: "(" + "1".repeat(200_000) + ")" },
  ]);
}

/** 5. A Flate bomb: ~1 MB that inflates to 1 GB of spaces. Async: streamed deflate. */
export async function bomb(): Promise<Buffer> {
  const chunk = Buffer.alloc(16 * 1024 * 1024, 0x20);
  const def = createDeflate({ level: 9 });
  const bufs: Buffer[] = [];
  def.on("data", (b: Buffer) => bufs.push(b));
  const done = new Promise<void>((res) => def.on("end", () => res()));
  for (let i = 0; i < 64; i++) def.write(chunk);
  def.end();
  await done;
  const d = Buffer.concat(bufs);
  return build([
    CAT, ONE_PAGE, PAGE, { num: 4, body: HELV },
    { num: 5, body: Buffer.concat([Buffer.from(`<< /Filter /FlateDecode /Length ${d.length} >>\nstream\n`), d, Buffer.from("\nendstream")]) },
  ]);
}

/** 6. 5,000 pages sharing one content stream with a 200,000-character string. */
export function pagesAmp(): Buffer {
  const nPages = 5_000;
  const objs: Obj[] = [CAT];
  const pageNums = Array.from({ length: nPages }, (_, i) => 100 + i);
  objs.push({ num: 2, body: `<< /Type /Pages /Kids [${pageNums.map((n) => n + " 0 R").join(" ")}] /Count ${nPages} >>` });
  objs.push({ num: 4, body: HELV });
  objs.push({ num: 5, body: stream("", Buffer.from("BT /F1 12 Tf 10 700 Td (" + "A".repeat(200_000) + ") Tj ET")) });
  for (const n of pageNums) objs.push({ num: n, body: "<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>" });
  return build(objs);
}

/** 8a. Two streams whose /Length point at each other. */
export function lengthCycle(): Buffer {
  return build([
    CAT, ONE_PAGE, PAGE, { num: 4, body: HELV },
    { num: 5, body: Buffer.from("<< /Length 6 0 R >>\nstream\nBT /F1 12 Tf (Cyc) Tj ET\nendstream", "latin1") },
    { num: 6, body: Buffer.from("<< /Length 5 0 R >>\nstream\nxx\nendstream", "latin1") },
  ]);
}

/** 8b. A /Differences glyph name past U+10FFFF. */
export function badGlyph(): Buffer {
  return build([
    CAT, ONE_PAGE, PAGE,
    { num: 4, body: "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding << /Differences [65 /uFFFFFF] >> >>" },
    { num: 5, body: stream("", Buffer.from("BT /F1 12 Tf 10 700 Td (Hello) Tj ET BT 10 600 Td (World) Tj ET")) },
  ]);
}

/** 8c. Arrays nested 20,000 deep in a content stream. */
export function deepNesting(): Buffer {
  const n = 20_000;
  return build([
    CAT, ONE_PAGE, PAGE, { num: 4, body: HELV },
    { num: 5, body: stream("", Buffer.from("BT /F1 12 Tf 10 700 Td (Before) Tj ET " + "[".repeat(n) + "]".repeat(n) + " TJ")) },
  ]);
}

/** 9. An empty intermediate /Pages node ahead of the real pages. */
export function emptyPagesNode(): Buffer {
  return build([
    CAT,
    { num: 2, body: "<< /Type /Pages /Kids [8 0 R 3 0 R 9 0 R] /Count 2 >>" },
    { num: 8, body: "<< /Type /Pages /Parent 2 0 R /Kids [] /Count 0 >>" },
    PAGE, { num: 4, body: HELV },
    { num: 5, body: stream("", Buffer.from("BT /F1 12 Tf 10 700 Td (First) Tj ET")) },
    { num: 9, body: "<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 10 0 R >>" },
    { num: 10, body: stream("", Buffer.from("BT /F1 12 Tf 10 700 Td (Second) Tj ET")) },
  ]);
}

/** 9. An incremental update that redefines a page inside a later ObjStm. */
export function incrementalObjStm(): Buffer {
  const head = "3 0 ";
  const page3 = "<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 6 0 R >>";
  return build([
    CAT, ONE_PAGE, PAGE, { num: 4, body: HELV },
    { num: 5, body: stream("", Buffer.from("BT /F1 12 Tf 10 700 Td (Old) Tj ET")) },
    // --- appended by the update: new content, and page 3 again, packed ---
    { num: 6, body: stream("", Buffer.from("BT /F1 12 Tf 10 700 Td (New) Tj ET")) },
    { num: 7, body: stream(`/Type /ObjStm /N 1 /First ${head.length}`, Buffer.from(head + page3, "latin1")) },
  ]);
}

/** 7. Helvetica without /Widths (as FPDF writes it). */
export function std14Spacing(): Buffer {
  const content = [
    // "illicit" is 1.888 em in Helvetica; "trade" starts one space (0.278 em) later.
    `BT /F1 12 Tf 10 700 Td (illicit) Tj ${((1.888 + 0.278) * 12).toFixed(3)} 0 Td (trade) Tj ET`,
    // "MWM" is 2.61 em; "ark" starts right after it: one word drawn in two pieces.
    `BT /F1 12 Tf 10 650 Td (MWM) Tj ${(2.61 * 12).toFixed(3)} 0 Td (ark) Tj ET`,
  ].join("\n");
  return build([CAT, ONE_PAGE, PAGE, { num: 4, body: HELV }, { num: 5, body: stream("", Buffer.from(content)) }]);
}

export const BUILDERS: Record<string, () => Buffer | Promise<Buffer>> = {
  "form-fanout": formFanout,
  "bfrange-cpu": bfrangeCpu,
  "bfrange-mem": bfrangeMem,
  "objstm-amp": objstmAmp,
  digits,
  bomb,
  "pages-amp": pagesAmp,
  "length-cycle": lengthCycle,
  "bad-glyph": badGlyph,
  "deep-nesting": deepNesting,
  "empty-pages-node": emptyPagesNode,
  "std14-spacing": std14Spacing,
  "incremental-objstm": incrementalObjStm,
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2];
  if (!dir) throw new Error("usage: npx tsx test/fixtures/pdf/hostile/hostile.ts <out-dir>");
  mkdirSync(dir, { recursive: true });
  for (const [name, make] of Object.entries(BUILDERS)) writeFileSync(join(dir, `${name}.pdf`), await make());
  console.log(`wrote ${Object.keys(BUILDERS).length} PDFs to ${dir}`);
}
