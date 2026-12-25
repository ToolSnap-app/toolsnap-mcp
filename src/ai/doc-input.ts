// Fase 4 — the input every AI document tool takes, exactly one of:
//   url   : fetched and extracted here (PDF by page, HTML to text, text as is);
//   pages : [{ page, text }], text already extracted (what the local companion
//           sends; contract fixed with fase 3), at most 2 MB and 2.000 entries;
//   text  : one string, split like a text file.
//
// parseDocArgs() is synchronous and never touches the network: the payment
// gate calls it (through the pricer) to validate and bound the call BEFORE any
// charge, and the tool calls it again to run. A bad argument throws here, so
// it is never charged.

import { AiToolError, MAX_PAGES_BYTES, MAX_PAGES_ENTRIES, MAX_TEXT_BYTES, MAX_URL_BYTES, PASSAGE_CHARS, TEXT_PAGE_CHARS } from "./config.js";
import { httpUrlArgError, safeFetch, httpStatusError } from "../tools/safe-fetch.js";
import { extractPDFPages, NO_TEXT } from "../tools/pdf-text-extract.js";
import { extractText } from "../tools/fetch-extract.js";
import type { Budget } from "./budget.js";

export type DocSource =
  | { kind: "url"; url: string }
  | { kind: "pages"; pages: { page: number; text: string }[] }
  | { kind: "text"; text: string };

export interface DocPage {
  /** Physical page number (PDF or `pages` input) or pseudo-page for plain text. */
  page: number;
  text: string;
}

const enc = new TextEncoder();
export const utf8Bytes = (s: string): number => enc.encode(s).byteLength;

/** Shared JSON Schema properties of the three inputs. */
export const DOC_INPUT_PROPERTIES = {
  url: {
    type: "string",
    description: "Public http(s) URL of a PDF, HTML page, or text/markdown file. Give exactly one of url, pages, text.",
  },
  pages: {
    type: "array",
    description: "Text already extracted, one entry per page (max 2,000 entries, 2 MB in total).",
    items: {
      type: "object",
      properties: { page: { type: "integer", minimum: 1 }, text: { type: "string" } },
      required: ["page", "text"],
    },
  },
  text: { type: "string", description: "The document as one string (max 2 MB); split into ~3,000-character pseudo-pages." },
} as const;

/** Validates which input was given. Throws AiToolError("input") on anything wrong. */
export function parseDocSource(args: Record<string, unknown>): DocSource {
  const given = (["url", "pages", "text"] as const).filter((k) => args[k] !== undefined && args[k] !== null);
  if (given.length !== 1) {
    throw new AiToolError(
      given.length === 0
        ? "Give the document as exactly one of: url, pages ([{page, text}]), or text."
        : `Give exactly one of url, pages, text (got ${given.join(" and ")}).`,
      "input"
    );
  }
  const which = given[0];
  if (which === "url") {
    const raw = args.url;
    if (typeof raw !== "string" || !/^https?:\/\//i.test(raw.trim())) throw new AiToolError(httpUrlArgError(raw).message, "input");
    return { kind: "url", url: raw.trim() };
  }
  if (which === "text") {
    if (typeof args.text !== "string" || args.text.trim() === "") throw new AiToolError("text must be a non-empty string.", "input");
    if (utf8Bytes(args.text) > MAX_TEXT_BYTES) throw new AiToolError(`text is over ${MAX_TEXT_BYTES / 1e6} MB.`, "input");
    return { kind: "text", text: args.text };
  }
  const pages = args.pages;
  if (!Array.isArray(pages) || pages.length === 0) throw new AiToolError("pages must be a non-empty array of {page, text}.", "input");
  if (pages.length > MAX_PAGES_ENTRIES) throw new AiToolError(`pages has ${pages.length} entries (max ${MAX_PAGES_ENTRIES}).`, "input");
  let bytes = 0;
  const out: { page: number; text: string }[] = [];
  for (const [i, p] of pages.entries()) {
    const e = p as Record<string, unknown> | null;
    if (!e || typeof e !== "object" || !Number.isInteger(e.page) || (e.page as number) < 1 || typeof e.text !== "string") {
      throw new AiToolError(`pages[${i}] must be {page: positive integer, text: string}.`, "input");
    }
    bytes += utf8Bytes(e.text);
    if (bytes > MAX_PAGES_BYTES) throw new AiToolError(`pages text is over ${MAX_PAGES_BYTES / 1e6} MB in total.`, "input");
    out.push({ page: e.page as number, text: e.text });
  }
  return { kind: "pages", pages: out };
}

/** Upper bound of the document's UTF-8 size known before any fetch (null for a URL). */
export function knownBytes(src: DocSource): number | null {
  if (src.kind === "text") return utf8Bytes(src.text);
  if (src.kind === "pages") return src.pages.reduce((s, p) => s + utf8Bytes(p.text), 0);
  return null;
}

const norm = (s: string) =>
  s.replace(/\r\n?/g, "\n").replace(/[ \t]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n").trim();

/** Splits plain text into pseudo-pages of about TEXT_PAGE_CHARS, at paragraph or line breaks when possible. */
export function textToPages(text: string): DocPage[] {
  const t = norm(text);
  const out: DocPage[] = [];
  let i = 0;
  while (i < t.length) {
    let end = Math.min(t.length, i + TEXT_PAGE_CHARS);
    if (end < t.length) {
      const para = t.lastIndexOf("\n\n", end);
      const line = t.lastIndexOf("\n", end);
      const space = t.lastIndexOf(" ", end);
      const cut = [para, line, space].find((c) => c > i + TEXT_PAGE_CHARS / 2);
      if (cut !== undefined) end = cut;
    }
    const chunk = t.slice(i, end).trim();
    if (chunk) out.push({ page: out.length + 1, text: chunk });
    i = end;
  }
  return out;
}

async function readCapped(res: Response, max: number): Promise<Uint8Array> {
  const reader = res.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const parts: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > max) {
      await reader.cancel().catch(() => {});
      throw new AiToolError(`Document is over ${max / 1e6} MB.`, "input");
    }
    parts.push(value);
  }
  const all = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    all.set(p, o);
    o += p.byteLength;
  }
  return all;
}

/** Loads the document as pages. A URL costs up to 6 subrequests (redirects), reserved up front. */
export async function loadDocPages(src: DocSource, budget: Budget): Promise<DocPage[]> {
  let pages: DocPage[];
  if (src.kind === "pages") {
    pages = src.pages.map((p) => ({ page: p.page, text: norm(p.text) }));
  } else if (src.kind === "text") {
    pages = textToPages(src.text);
  } else {
    budget.take(6, "document download");
    let res: Response;
    try {
      res = await safeFetch(src.url, { headers: { "User-Agent": "ToolSnap-MCP/1.0 (+https://mcp.toolsnap.app)" }, signal: AbortSignal.timeout(20_000) });
    } catch (err) {
      throw new AiToolError(`Could not download the document: ${err instanceof Error ? err.message : String(err)}`, "input");
    }
    if (!res.ok) throw new AiToolError(httpStatusError(res).message, "input");
    const type = (res.headers.get("content-type") ?? "").toLowerCase();
    const bytes = await readCapped(res, MAX_URL_BYTES);
    const isPdf = type.includes("pdf") || (bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46);
    if (isPdf) {
      const buf = new ArrayBuffer(bytes.byteLength);
      new Uint8Array(buf).set(bytes);
      const { pages: texts } = await extractPDFPages(buf);
      pages = texts.map((text, i) => ({ page: i + 1, text: norm(text) }));
    } else {
      const raw = new TextDecoder().decode(bytes);
      const text = type.includes("html") || /^\s*<(!doctype html|html)/i.test(raw) ? extractText(raw) : raw;
      pages = textToPages(text);
    }
    const total = pages.reduce((s, p) => s + utf8Bytes(p.text), 0);
    if (total > MAX_TEXT_BYTES) throw new AiToolError(`The document's text is over ${MAX_TEXT_BYTES / 1e6} MB; send the relevant pages with \`pages\`.`, "input");
  }
  // The PDF extractor returns NO_TEXT as the text of page 1 when it finds none. It is
  // dropped whatever the input: companions already on npm send it in `pages`.
  pages = pages.filter((p) => p.text.trim().length > 0 && p.text !== NO_TEXT);
  if (pages.length === 0) {
    throw new AiToolError("The document has no readable text (a scanned PDF needs OCR first).", "input");
  }
  return pages;
}

// ---------------------------------------------------------------------------
// Passages and BM25
// ---------------------------------------------------------------------------

export interface Passage {
  id: number;
  page: number;
  text: string;
}

/** Passages of at most PASSAGE_CHARS that never cross a page. */
export function passagesOf(pages: DocPage[]): Passage[] {
  const out: Passage[] = [];
  for (const p of pages) {
    const t = p.text;
    let i = 0;
    while (i < t.length) {
      let end = Math.min(t.length, i + PASSAGE_CHARS);
      if (end < t.length) {
        const cut = [t.lastIndexOf("\n\n", end), t.lastIndexOf("\n", end), t.lastIndexOf(". ", end), t.lastIndexOf(" ", end)].find(
          (c) => c > i + PASSAGE_CHARS / 2
        );
        if (cut !== undefined) end = cut + 1;
      }
      const text = t.slice(i, end).trim();
      if (text) out.push({ id: out.length, page: p.page, text });
      i = end;
    }
  }
  return out;
}

const fold = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
const tokenize = (s: string) => fold(s).match(/[\p{L}\p{N}]+/gu) ?? [];

/** Top-k passages by BM25 (k1 1.2, b 0.75); ties keep document order. Zero-score passages are dropped. */
export function bm25Top(passages: Passage[], query: string, k: number): Passage[] {
  const q = [...new Set(tokenize(query))];
  if (q.length === 0 || passages.length === 0) return [];
  const docs = passages.map((p) => {
    const toks = tokenize(p.text);
    const tf = new Map<string, number>();
    for (const t of toks) if (q.includes(t)) tf.set(t, (tf.get(t) ?? 0) + 1);
    return { p, len: toks.length, tf };
  });
  const N = docs.length;
  const avg = docs.reduce((s, d) => s + d.len, 0) / N || 1;
  const idf = new Map(q.map((t) => {
    const df = docs.filter((d) => d.tf.has(t)).length;
    return [t, Math.log(1 + (N - df + 0.5) / (df + 0.5))];
  }));
  return docs
    .map((d) => {
      let s = 0;
      for (const [t, f] of d.tf) s += idf.get(t)! * ((f * 2.2) / (f + 1.2 * (1 - 0.75 + (0.75 * d.len) / avg)));
      return { p: d.p, s };
    })
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || a.p.id - b.p.id)
    .slice(0, k)
    .map((x) => x.p);
}

/** A short snippet of a passage for the response (never the whole text). */
export function snippetOf(text: string, max = 240): string {
  const s = text.replace(/\s+/g, " ").trim();
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}
