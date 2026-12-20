// Decision 7: a local path given to a server tool that reads documents
// (doc_find, doc_ask, doc_extract) leaves the machine as text, never as the
// file. Contract fixed with phase 4:
//
//   path  →  pages: [{ page: <n>, text: "<text>" }]
//
//   - PDF: one entry per page. Text, markdown and HTML (converted to text):
//     chunks of about 3,000 characters, numbered from 1.
//   - At most 2 MB of text in total. Above that, the 60 best pages or chunks
//     by BM25 for the call's question (`about` or `question`) are sent, with
//     their original numbers. doc_extract has no question: it errors.

import { extractPDFPages } from "../src/tools/pdf-text-extract.js";
import type { InputLimits, LocalReader } from "../src/tools/input.js";

export const PAGES_MAX_BYTES = 2_000_000;
export const PAGES_TOP = 60;
export const CHUNK_CHARS = 3000;

export interface Page {
  page: number;
  text: string;
}

export interface PagesResult {
  pages: Page[];
  /** Pages or chunks in the whole document. */
  total: number;
  /** UTF-8 bytes of the text sent. */
  bytes: number;
  /** True when only the best matches were sent. */
  filtered: boolean;
}

const TEXT_EXT = new Set([".md", ".markdown", ".txt", ".text", ".log", ".xml", ".yaml", ".yml", ".csv", ".tsv", ".json", ".rst"]);
const HTML_EXT = new Set([".html", ".htm"]);

const bytesOf = (s: string) => Buffer.byteLength(s, "utf8");

export async function documentPages(reader: LocalReader, path: string, limits: Pick<InputLimits, "localFileBytes" | "localPdfBytes">): Promise<Page[]> {
  const ext = (/\.[^./\\]+$/.exec(path)?.[0] ?? "").toLowerCase();
  if (ext === ".pdf") {
    const bytes = await reader.read(path, { maxBytes: limits.localPdfBytes });
    const buf = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(buf).set(bytes);
    const { pages, paged } = await extractPDFPages(buf);
    if (paged) return pages.map((text, i) => ({ page: i + 1, text }));
    return chunk(pages.join("\n\n"));
  }
  if (!TEXT_EXT.has(ext) && !HTML_EXT.has(ext)) {
    throw new Error(`Unsupported file type for sending as text: ${path}. Supported: pdf, html, md, txt and other plain text.`);
  }
  const raw = new TextDecoder("utf-8", { fatal: false }).decode(await reader.read(path, { maxBytes: limits.localFileBytes }));
  return chunk(HTML_EXT.has(ext) ? htmlToText(raw) : raw);
}

/** Chunks of about CHUNK_CHARS, cut at a paragraph, line or space when there is one in the last third. */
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
  return out.length ? out : [{ page: 1, text: "" }];
}

/** Applies the 2 MB cap: everything, or the best PAGES_TOP for `query`, in page order. */
export function fitPages(tool: string, all: Page[], query: string | undefined): PagesResult {
  const total = all.reduce((n, p) => n + bytesOf(p.text), 0);
  if (total <= PAGES_MAX_BYTES) return { pages: all, total: all.length, bytes: total, filtered: false };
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
  return { pages: picked, total: all.length, bytes, filtered: true };
}

/**
 * The line that ends every answer for which local text was handed to the
 * network: also when the answer then failed, and saying so when the same
 * text went more than once (a payment retry, a lost session).
 */
export function sentLine(r: PagesResult, times = 1): string {
  const n = r.pages.length;
  const what = r.filtered ? `${n} of ${r.total} passages` : `${n} passage${n === 1 ? "" : "s"}`;
  const again = times > 1 ? ` (sent ${times} times: the call was repeated)` : "";
  return `Sent ${what} (${(r.bytes / 1000).toFixed(1)} kB of text) to ToolSnap${r.filtered ? ", picked on this machine for your question" : ""}${again}. File not uploaded.`;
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
