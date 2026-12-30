// Decision 7: a local path given to a server tool that reads documents
// (doc_find, doc_ask, doc_extract) leaves the machine as text, never as the
// file. Contract fixed with phase 4:
//
//   path  →  pages: [{ page: <n>, text: "<text>" }]
//
//   - PDF: one entry per page. Text, markdown, HTML, Word and Excel (as text):
//     chunks of about 3,000 characters, numbered from 1.
//   - At most 2 MB of text in total. Above that, the 60 best pages or chunks
//     by BM25 for the call's question (`about` or `question`) are sent, with
//     their original numbers. doc_extract has no question: it errors.
//   - No text at all (a scanned PDF): it errors and nothing is sent. The
//     server charges a call that finds nothing, so it would cost money for an
//     answer about a document nobody read. PDF pages with no text among others
//     that have it are left out, and the line that counts what was sent names
//     them: not an error, since a blank page stays blank after OCR too.

import { extractPDFPages, NO_TEXT } from "../src/tools/pdf-text-extract.js";
import type { InputLimits, LocalReader } from "../src/tools/input.js";
import { fullText, loadOffice } from "../src/tools/doc-tools.js";
import { officeReader } from "./office.js";

export const PAGES_MAX_BYTES = 2_000_000;
export const PAGES_TOP = 60;
export const CHUNK_CHARS = 3000;

export interface Page {
  page: number;
  text: string;
}

/** The text of a document, before anything is picked or sent. */
export interface DocumentText {
  /** Pages or chunks that have text; none when the document has no text. */
  pages: Page[];
  /** Numbers of the PDF pages with no text. */
  empty: number[];
  pdf: boolean;
}

export interface PagesResult {
  pages: Page[];
  /** Pages or chunks with text in the whole document. */
  total: number;
  /** UTF-8 bytes of the text sent. */
  bytes: number;
  /** True when only the best matches were sent. */
  filtered: boolean;
  /** Which pages were left out for having no text, and what to do about it; "" when none was. */
  gaps: string;
}

const TEXT_EXT = new Set([".md", ".markdown", ".txt", ".text", ".log", ".xml", ".yaml", ".yml", ".csv", ".tsv", ".json", ".rst"]);
const HTML_EXT = new Set([".html", ".htm"]);

const bytesOf = (s: string) => Buffer.byteLength(s, "utf8");

export async function documentPages(reader: LocalReader, path: string, limits: Pick<InputLimits, "localFileBytes" | "localPdfBytes">): Promise<DocumentText> {
  const ext = (/\.[^./\\]+$/.exec(path)?.[0] ?? "").toLowerCase();
  if (ext === ".pdf") {
    const bytes = await reader.read(path, { maxBytes: limits.localPdfBytes });
    const buf = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(buf).set(bytes);
    const { pages, paged } = await extractPDFPages(buf);
    if (paged) {
      const all = pages.map((text, i) => ({ page: i + 1, text }));
      return { pages: all.filter((p) => p.text.trim()), empty: all.filter((p) => !p.text.trim()).map((p) => p.page), pdf: true };
    }
    // NO_TEXT is a message for whoever reads the tool's answer, not text of the document.
    return { pages: pages[0] === NO_TEXT ? [] : chunk(pages.join("\n\n")), empty: [], pdf: true };
  }
  if (/^\.(doc|xls)[xm]$/.test(ext)) {
    const doc = loadOffice(officeReader, ext.startsWith(".doc") ? "word" : "excel", path, await reader.read(path, { maxBytes: limits.localFileBytes }));
    return { pages: doc.pages.some((p) => p.trim()) ? chunk(fullText(doc)) : [], empty: [], pdf: false };
  }
  if (!TEXT_EXT.has(ext) && !HTML_EXT.has(ext)) {
    throw new Error(`Unsupported file type for sending as text: ${path}. Supported: pdf, docx, xlsx, html, md, txt and other plain text.`);
  }
  const raw = new TextDecoder("utf-8", { fatal: false }).decode(await reader.read(path, { maxBytes: limits.localFileBytes }));
  return { pages: chunk(HTML_EXT.has(ext) ? htmlToText(raw) : raw), empty: [], pdf: false };
}

/** Chunks of about CHUNK_CHARS, cut at a paragraph, line or space when there is one in the last third. None for a blank text. */
export function chunk(text: string): Page[] {
  const out: Page[] = [];
  let i = 0;
  while (i < text.length) {
    let end = Math.min(i + CHUNK_CHARS, text.length);
    if (end < text.length) {
      const window = text.slice(i, end);
      const min = Math.floor(CHUNK_CHARS * 0.66);
      for (const sep of ["\n\n", "\n", " "]) {
        const at = window.lastIndexOf(sep);
        if (at >= min) {
          end = i + at + sep.length;
          break;
        }
      }
    }
    const piece = text.slice(i, end).trim();
    if (piece) out.push({ page: out.length + 1, text: piece });
    i = end;
  }
  return out;
}

/** "2, 4-6": at most `max` numbers or ranges, then how many pages the list leaves out. */
function pageList(pages: number[], max = 12): string {
  const ranges: [number, number][] = [];
  for (const p of pages) {
    const last = ranges[ranges.length - 1];
    if (last && last[1] === p - 1) last[1] = p;
    else ranges.push([p, p]);
  }
  const shown = ranges.slice(0, max).map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`));
  const rest = ranges.slice(max).reduce((n, [a, b]) => n + b - a + 1, 0);
  return shown.join(", ") + (rest ? ` and ${rest} more` : "");
}

/**
 * What to send of a document. Refuses one with no text; applies the 2 MB cap:
 * everything, or the best PAGES_TOP for `query`, in page order. `ocrHint` says
 * which tool of this host reads a scan (scanHint), "" when there is none.
 */
export function fitPages(tool: string, doc: DocumentText, query: string | undefined, ocrHint: string): PagesResult {
  const all = doc.pages;
  const ocr = doc.pdf && ocrHint ? ` ${ocrHint} To go on with ${tool}, also give it an output_path (a .pdf name), then call ${tool} with the copy it writes as path.` : "";
  if (!all.length) {
    throw new Error(`${tool}: ${doc.pdf ? "no text could be read in this PDF" : "this file has no text"}.${ocr} Nothing was sent.`);
  }
  const blank = doc.empty.length;
  const gaps = blank
    ? `${blank} of ${blank + all.length} pages ${blank === 1 ? "has no text and was" : "have no text and were"} not sent, so no answer covers ${blank === 1 ? "it" : "them"}: ${pageList(doc.empty)}. ${blank === 1 ? "It" : "They"} may just be blank.${ocr}`
    : "";
  const total = all.reduce((n, p) => n + bytesOf(p.text), 0);
  if (total <= PAGES_MAX_BYTES) return { pages: all, total: all.length, bytes: total, filtered: false, gaps };
  const mb = (total / 1e6).toFixed(1);
  if (tool === "doc_extract") {
    throw new Error(
      `doc_extract: the document has ${mb} MB of text, over the 2 MB that can be sent. Send only the part you need as pages (find it first with doc_search and doc_read, which run on this machine), or split the file. Nothing was sent.`,
    );
  }
  if (!query || !query.trim()) {
    throw new Error(`${tool}: the document has ${mb} MB of text, over the 2 MB that can be sent, and there is no question to pick the relevant pages. Nothing was sent.`);
  }
  const scores = bm25(all, query);
  const order = all.map((_, i) => i).sort((a, b) => scores[b] - scores[a] || a - b);
  const picked: Page[] = [];
  let bytes = 0;
  for (const i of order) {
    if (picked.length >= PAGES_TOP) break;
    const b = bytesOf(all[i].text);
    if (bytes + b > PAGES_MAX_BYTES) continue;
    picked.push(all[i]);
    bytes += b;
  }
  picked.sort((a, b) => a.page - b.page);
  return { pages: picked, total: all.length, bytes, filtered: true, gaps };
}

/**
 * The line that ends every answer for which local text was handed to the
 * network: also when the answer then failed, and saying so when the same
 * text went more than once (a payment retry, a lost session). It also names the
 * pages left out for having no text: "not in the document" is not true of them.
 */
export function sentLine(r: PagesResult, times = 1): string {
  const n = r.pages.length;
  const what = r.filtered ? `${n} of ${r.total} passages` : `${n} passage${n === 1 ? "" : "s"}`;
  const again = times > 1 ? ` (sent ${times} times: the call was repeated)` : "";
  return `Sent ${what} (${(r.bytes / 1000).toFixed(1)} kB of text) to ToolSnap${r.filtered ? ", picked on this machine for your question" : ""}${again}. File not uploaded.${r.gaps ? ` ${r.gaps}` : ""}`;
}

// ---------------------------------------------------------------------------

const tokens = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").match(/[\p{L}\p{N}]{2,}/gu) ?? [];

function bm25(pages: Page[], query: string, k1 = 1.2, b = 0.75): number[] {
  const terms = [...new Set(tokens(query))];
  const docs = pages.map((p) => {
    const tf = new Map<string, number>();
    const toks = tokens(p.text);
    for (const t of toks) tf.set(t, (tf.get(t) ?? 0) + 1);
    return { tf, len: toks.length };
  });
  const avg = docs.reduce((n, d) => n + d.len, 0) / Math.max(1, docs.length) || 1;
  const df = new Map(terms.map((t) => [t, docs.filter((d) => d.tf.has(t)).length]));
  return docs.map((d) => {
    let s = 0;
    for (const t of terms) {
      const f = d.tf.get(t) ?? 0;
      if (!f) continue;
      const n = df.get(t) ?? 0;
      const idf = Math.log(1 + (docs.length - n + 0.5) / (n + 0.5));
      s += (idf * f * (k1 + 1)) / (f + k1 * (1 - b + (b * d.len) / avg));
    }
    return s;
  });
}

function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<\/(p|div|h[1-6]|li|tr|section|article)>|<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
