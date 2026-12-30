// doc_outline, doc_search and doc_read: deterministic, free tools that look
// inside a local document so the agent does not have to load it into its
// context. They need a `localReader` (the ToolSnap local companion), so they
// are NOT in the Worker's registry: the companion appends them to its own
// list. They live here so the server can adopt them later.

import type { McpTool } from "../mcp/types.js";
import { extractPDFPages, NO_PAGE_TEXT, NO_TEXT, parsePageSpec } from "./pdf-text-extract.js";
import { StreamingCSVParser } from "./csv-query.js";
import { limitsOf, localPathError, scanHint, type FileList, type InputEnv, type InputLimits, type LocalReader, type OfficeReader, type OfficeSheet, type RegexRunner } from "./input.js";

type Kind = "pdf" | "csv" | "json" | "html" | "text" | "word" | "excel";

const EXT_KIND: Record<string, Kind> = {
  ".pdf": "pdf",
  ".docx": "word",
  ".docm": "word",
  ".xlsx": "excel",
  ".xlsm": "excel",
  ".csv": "csv",
  ".tsv": "csv",
  ".json": "json",
  ".html": "html",
  ".htm": "html",
  ".md": "text",
  ".markdown": "text",
  ".txt": "text",
  ".log": "text",
  ".xml": "text",
  ".yaml": "text",
  ".yml": "text",
};

const unsupported = (path: string) =>
  new Error(`Unsupported file type: ${path}. Supported: pdf, docx, docm, xlsx, xlsm, csv, tsv, json, html, md, txt, log, xml, yaml.${/\.(doc|xls|xlsb)$/i.test(path) ? " Save a copy as .docx or .xlsx to read it." : ""}`);

function kindOf(path: string): Kind | null {
  const m = /\.[^./\\]+$/.exec(path);
  return m ? (EXT_KIND[m[0].toLowerCase()] ?? null) : null;
}

function readerOf(env: unknown): LocalReader {
  const r = (env as InputEnv | undefined)?.localReader;
  if (!r) throw localPathError();
  return r;
}

const dec = (b: Uint8Array) => new TextDecoder("utf-8", { fatal: false }).decode(b);

function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<\/(p|div|h[1-6]|li|tr|section|article|br)>|<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export interface LoadedDoc {
  path: string;
  kind: Kind;
  bytes: number;
  /**
   * PDF: one entry per page. Excel: one per sheet. Word: the text, and then
   * what goes with it (footnotes, comments, page headers). Other kinds: a
   * single entry with all the text.
   */
  pages: string[];
  paged: boolean;
  /** Excel: the sheets behind `pages`. Word: the name of each entry after the first. */
  sheets?: OfficeSheet[];
  parts?: string[];
  /** What whoever reads it has to know: tracked changes, images, formulas without a result. */
  notes?: string[];
}

const oneLine = (s: string) => (s.includes("\n") ? s.split("\n").map((l) => l.trim()).filter(Boolean).join(" ") : s);
const rowText = (cells: string[]) => cells.map(oneLine).join(" | ");

export function columnName(i: number): string {
  let s = "";
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

/** Values far to the right of the rest, most often left there by accident: who reads the sheet may not know of them. */
export function farNote(s: OfficeSheet): string[] {
  const i = s.cols.findIndex((c, k) => c - (k ? s.cols[k - 1] : -1) > 50);
  return i < 0 ? [] : [`Sheet "${s.name}" has values far from the others, from column ${columnName(s.cols[i])} on.`];
}

function sheetNotes(s: OfficeSheet): string[] {
  const of = `Sheet "${s.name}"`;
  return [
    ...(s.hidden && s.rows.length ? [`${of} is hidden: Excel does not show it.`] : []),
    ...farNote(s),
    ...(s.chart ? [`${of} is only a chart: it was not read.`] : []),
    ...(s.no_result ? [`${of} has ${s.no_result} formula${s.no_result === 1 ? "" : "s"} saved without a result: the formula itself is shown. Opening and saving the file in Excel fills them in.`] : []),
  ];
}

/** A Word or Excel file, as the document that these tools work on. */
export function loadOffice(office: OfficeReader, kind: "word" | "excel", path: string, bytes: Uint8Array): LoadedDoc {
  const base = { path, kind, bytes: bytes.byteLength, paged: false };
  if (kind === "word") {
    const w = office.word(bytes);
    return { ...base, pages: [w.text, ...w.more.map((m) => m.text)], parts: w.more.map((m) => m.name), notes: w.notes };
  }
  const sheets = office.excel(bytes);
  return { ...base, pages: sheets.map((s) => s.rows.map((r) => `${r.row}: ${rowText(r.cells)}`).join("\n")), sheets, notes: sheets.flatMap(sheetNotes) };
}

/** The whole text, to be read in order. */
export function fullText(doc: LoadedDoc): string {
  if (doc.paged) return doc.pages.map((p, i) => `[Page ${i + 1}]\n${p}`).join("\n\n");
  if (doc.sheets) return doc.pages.map((p, i) => `[Sheet ${doc.sheets![i].name}]\n${p}`).join("\n\n");
  return doc.pages.map((p, i) => (i ? `[${doc.parts![i - 1]}]\n${p}` : p)).join("\n\n");
}

/** PDFs may be bigger than the other files that are loaded whole. */
function capFor(kind: Kind, limits: InputLimits): number {
  return kind === "pdf" ? limits.localPdfBytes : limits.localFileBytes;
}

async function loadDoc(reader: LocalReader, path: string, limits: InputLimits, env: unknown): Promise<LoadedDoc> {
  const kind = kindOf(path);
  if (!kind) throw unsupported(path);
  const bytes = await reader.read(path, { maxBytes: capFor(kind, limits) });
  if (kind === "pdf") {
    const buf = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(buf).set(bytes);
    const { pages, paged } = await extractPDFPages(buf);
    return { path, kind, bytes: bytes.byteLength, pages, paged };
  }
  if (kind === "word" || kind === "excel") {
    const office = (env as InputEnv | undefined)?.office;
    if (!office) throw new Error("This host cannot read Word or Excel files.");
    return loadOffice(office, kind, path, bytes);
  }
  const raw = dec(bytes);
  return { path, kind, bytes: bytes.byteLength, pages: [kind === "html" ? htmlToText(raw) : raw], paged: false };
}

/** What a search has to say about the Word and Excel files it did read, added up. */
class OfficeNotes {
  private readonly count = new Map<string, number>();
  add(doc: LoadedDoc): void {
    const n = doc.notes?.join(" ") ?? "";
    for (const [what, re] of [
      ["have images, whose content was not searched", /images?: what/],
      ["have hidden text, which was not searched", /hidden text/],
      ["have tracked changes, read as if they were all accepted", /tracked changes/],
      ["have formulas saved without a result", /without a result/],
      ["have chart sheets, which were not searched", /only a chart/],
    ] as const) if (re.test(n)) this.count.set(what, (this.count.get(what) ?? 0) + 1);
  }
  text(): string[] {
    return this.count.size ? [`Word and Excel files searched: ${[...this.count].map(([what, n]) => `${n} ${n === 1 ? what.replace(/^have/, "has") : what}`).join("; ")}.`] : [];
  }
}

/** What a file takes from the search budget: Office files are zips, and what has to be gone through is what comes out. */
const searchCost = (doc: LoadedDoc) => (doc.kind === "word" || doc.kind === "excel" ? Math.max(doc.bytes, doc.pages.reduce((n, p) => n + p.length, 0)) : doc.bytes);

/** A Word file that is only pictures: a scan pasted into it, most likely. */
const onlyImages = (doc: LoadedDoc) => doc.kind === "word" && !doc.pages.some((p) => p.trim()) && !!doc.notes?.some((n) => /images?: what/.test(n));

/** A PDF with no text at all, or none on half of its pages: a scan, most likely. */
function noText(doc: LoadedDoc): boolean {
  return doc.paged ? doc.pages.filter((p) => !p).length * 2 >= doc.pages.length : doc.kind === "pdf" && doc.pages[0] === NO_TEXT;
}

/**
 * What a search says about the PDFs it could not see into. Without it, a scan
 * looks like a document that does not mention the query.
 */
function unseen(paths: string[], env: unknown): { no_text?: string[]; no_text_total?: number; no_text_note?: string } {
  if (paths.length === 0) return {};
  return {
    no_text: paths.slice(0, 10),
    ...(paths.length > 10 ? { no_text_total: paths.length } : {}),
    no_text_note: `PDFs with no text on half of their pages or more: what those pages say was NOT searched. ${scanHint(env)}`.trim(),
  };
}

const TYPES_SHOWN = 10;

/** ".docx" for "a/Contract.DOCX". An odd, very long ending is not repeated to the agent. */
function typeOf(path: string): string {
  const name = path.split(/[/\\]/).pop() ?? "";
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return "(no extension)";
  const ext = name.slice(dot).toLowerCase();
  return /^\.[^\s]{1,12}$/.test(ext) ? ext : "other";
}

/** Files counted by type: the most frequent ones, and the rest added up. */
function typesOf(paths: string[]): [string, number][] {
  const count = new Map<string, number>();
  for (const p of paths) count.set(typeOf(p), (count.get(typeOf(p)) ?? 0) + 1);
  const named = [...count].filter(([t]) => t !== "other").sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const shown = named.slice(0, TYPES_SHOWN);
  const rest = paths.length - shown.reduce((sum, [, n]) => sum + n, 0);
  if (rest) shown.push(["other", rest]);
  return shown;
}

/**
 * What a folder search says about the files it did not open because of their
 * type. Without it, 40 Word contracts next to 40 text ones are a folder of 40
 * contracts, and the count that comes out is wrong and sounds certain.
 */
function notRead(paths: string[]): { not_read?: { total: number; types: Record<string, number>; files: string[]; note: string } } {
  if (paths.length === 0) return {};
  const shown = typesOf(paths);
  const list = shown.map(([t, n]) => `${t} ${n}`).join(", ");
  return {
    not_read: {
      total: paths.length,
      types: Object.fromEntries(shown),
      files: paths.slice(0, 10),
      note: `${paths.length === 1 ? "1 file in this folder was" : `${paths.length} files in this folder were`} NOT searched, because this tool does not read that type (${list}). These results say nothing about what is in there: read it with another tool, or tell the user it was left out. Do not give a count or a list for the whole folder without saying so.`,
    },
  };
}

// ---------------------------------------------------------------------------
// Headings: markdown "#", numbered ("1.2 Title", "Chapter 3") and short ALL
// CAPS lines. Level = # count, number depth, or 1.
// ---------------------------------------------------------------------------

interface Heading {
  title: string;
  level: number;
  page: number;
  line: number;
}

function headingOf(line: string): { title: string; level: number } | null {
  const t = line.trim();
  if (t.length < 3 || t.length > 90) return null;
  let m = /^(#{1,6})\s+(.+?)\s*#*$/.exec(t);
  if (m) return { title: m[2], level: m[1].length };
  m = /^((?:\d{1,2}\.)+\d{0,2}|\d{1,2})[.)]?\s+([A-ZÁÉÍÓÚÑ¿¡][^.!?;]*)$/.exec(t);
  if (m && !/[.,;:]$/.test(t) && t.split(/\s+/).length <= 12) return { title: t, level: Math.max(1, m[1].split(".").filter(Boolean).length) };
  m = /^(chapter|capítulo|section|sección|part|parte|appendix|anexo)\s+[\dIVXLC]+\b.*$/i.exec(t);
  if (m) return { title: t, level: 1 };
  if (/^[A-ZÁÉÍÓÚÑ0-9][A-ZÁÉÍÓÚÑ0-9 ,:'’()-]{3,}$/.test(t) && /[A-ZÁÉÍÓÚÑ]{3}/.test(t) && t.split(/\s+/).length <= 10) return { title: t, level: 1 };
  return null;
}

const ORDINAL = "primer|segund|tercer|cuart|quint|sext|s[ée]ptim|octav|noven|d[ée]cim|und[ée]cim|duod[ée]cim|vig[ée]sim|trig[ée]sim";
/** "PRIMERA.- Objeto", "Cláusula décima segunda: …", "Clause 4. …", "Cláusula 3ª …". */
const CLAUSE = new RegExp(String.raw`^\s{0,10}(?:(?:cl[áa]usula|clause|estipulaci[óo]n)\s+(?:\d{1,3}\b|(?:${ORDINAL}|decimo\w{4,8})[ao]\b)|(?:(?:${ORDINAL})[ao]|decimo\w{4,8})(?:\s+(?:${ORDINAL})[ao])?\s{0,3}(?:[.:]|[–—-]))`, "i");

/**
 * Headings of a Word file: the ones it marks, and the paragraphs that open an
 * article or a clause. Many contracts mark nothing, and there the paragraph
 * goes on after the title.
 */
function wordHeading(line: string, marked: boolean): { title: string; level: number } | null {
  const m = /^(#{1,6}) (.+)$/.exec(line);
  if (m) return { title: m[2], level: m[1].length };
  if (headingId(line, true) !== null || CLAUSE.test(line)) return { title: line.trim().slice(0, 200), level: 7 };
  return marked ? null : headingOf(line);
}

function headingsOf(doc: LoadedDoc): Heading[] {
  const out: Heading[] = [];
  // Word says which paragraphs are headings: with a few of them, nothing has to be guessed.
  const marked = doc.kind === "word" && (doc.pages[0].match(/^#{1,6} /gm)?.length ?? 0) >= 3;
  const markdown = /\.(md|markdown)$/i.test(doc.path);
  (doc.kind === "word" ? doc.pages.slice(0, 1) : doc.pages).forEach((text, pi) => {
    const lines = text.split("\n");
    let fence = "";
    for (let li = 0; li < lines.length; li++) {
      if (markdown) {
        // Inside a block of code, "# note" is a comment and not a heading.
        const mark = /^ {0,3}(`{3,}|~{3,})/.exec(lines[li])?.[1];
        if (fence) {
          if (mark && mark[0] === fence[0] && mark.length >= fence.length) fence = "";
          continue;
        }
        if (mark) {
          fence = mark;
          continue;
        }
      }
      const h = doc.kind === "word" ? wordHeading(lines[li], marked) : headingOf(lines[li]);
      if (h) out.push({ ...h, page: pi + 1, line: li + 1 });
    }
  });
  return out;
}

// ---------------------------------------------------------------------------
// doc_outline
// ---------------------------------------------------------------------------

const MAX_TITLES = 14;
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

function inferType(values: string[]): string {
  const v = values.filter((x) => x !== "");
  if (v.length === 0) return "empty";
  if (v.every((x) => /^-?\d+$/.test(x))) return "integer";
  if (v.every((x) => /^-?\d*\.?\d+(e[+-]?\d+)?$/i.test(x))) return "number";
  if (v.every((x) => /^\d{4}-\d{2}-\d{2}([T ]|$)/.test(x))) return "date";
  if (v.every((x) => /^(true|false)$/i.test(x))) return "boolean";
  if (v.every((x) => /^-?\d*\.?\d+%$/.test(x))) return "percent";
  return "text";
}

function jsonShape(v: unknown, depth: number): unknown {
  if (Array.isArray(v)) return depth <= 0 ? `array(${v.length})` : [`${v.length} ×`, v.length ? jsonShape(v[0], depth - 1) : "empty"];
  if (v && typeof v === "object") {
    const keys = Object.keys(v);
    if (depth <= 0) return `object(${keys.length} keys)`;
    const o: Record<string, unknown> = {};
    for (const k of keys.slice(0, 12)) o[k] = jsonShape((v as Record<string, unknown>)[k], depth - 1);
    if (keys.length > 12) o["…"] = `${keys.length - 12} more keys`;
    return o;
  }
  return v === null ? "null" : typeof v;
}

const MAX_SAMPLE_ROWS = 2001;

async function csvHead(reader: LocalReader, path: string, maxBytes: number): Promise<{ rows: string[][]; sampledAll: boolean; bytesSeen: number }> {
  if (!reader.stream) throw new Error("This host cannot stream files.");
  const stream = await reader.stream(path);
  const r = stream.getReader();
  const parser = new StreamingCSVParser();
  const decoder = new TextDecoder();
  const rows: string[][] = [];
  let seen = 0;
  let finished = false;
  // Rows are added one by one (spreading a big array overflows the stack).
  const add = (batch: string[][]) => {
    for (const row of batch) if (rows.length < MAX_SAMPLE_ROWS) rows.push(row);
  };
  try {
    while (seen < maxBytes && rows.length < MAX_SAMPLE_ROWS) {
      const { done, value } = await r.read();
      if (done) {
        finished = true;
        break;
      }
      seen += value.byteLength;
      add(parser.push(decoder.decode(value, { stream: true })));
    }
    if (finished) {
      add(parser.push(decoder.decode()));
      add(parser.end());
    }
  } finally {
    await r.cancel().catch(() => {});
  }
  return { rows, sampledAll: finished && rows.length < MAX_SAMPLE_ROWS, bytesSeen: seen };
}

/**
 * The row of a sheet that names its columns: the first one, or the first that
 * fills most of them, since many sheets start with a title or a logo.
 */
export function headerRowOf(sheet: OfficeSheet): number {
  const full = sheet.rows.slice(0, 20).findIndex((r) => r.cells.filter((c) => c !== "").length >= Math.max(1, sheet.cols.length * 0.6));
  return Math.max(0, full);
}

/** The names of the columns, as csv_query takes them: none empty, none twice. `at`: the header, as an index of `rows`. */
export function columnNames(sheet: OfficeSheet, at: number): string[] {
  const used = new Set<string>();
  return sheet.cols.map((c, i) => {
    const own = (sheet.rows[at].cells[i] ?? "").replace(/\s+/g, " ").trim() || `column_${columnName(c)}`;
    let name = own;
    for (let n = 2; used.has(name); n++) name = `${own} (${n})`;
    used.add(name);
    return name;
  });
}

const MAX_SHEETS_SHOWN = 12;
const MAX_COLUMNS_SHOWN = 25;

function outlineSheet(s: OfficeSheet): Record<string, unknown> {
  if (!s.rows.length) return { name: s.name, ...(s.hidden ? { hidden: true } : {}), ...(s.chart ? { chart: true } : { rows: 0 }) };
  const at = headerRowOf(s);
  const head = s.rows[at];
  const sample = s.rows.slice(at + 1, at + 2001);
  return {
    name: s.name,
    ...(s.hidden ? { hidden: true } : {}),
    rows: s.rows.length - at - 1,
    header_row: head.row,
    ...(at ? { above_header: s.rows.slice(0, Math.min(at, 3)).map((r) => clip(rowText(r.cells.filter(Boolean)), 100)) } : {}),
    columns: columnNames(s, at).slice(0, MAX_COLUMNS_SHOWN).map((name, i) => ({ name: clip(name, 60), type: inferType(sample.map((r) => r.cells[i] ?? "")) })),
    ...(s.cols.length > MAX_COLUMNS_SHOWN ? { columns_total: s.cols.length } : {}),
    ...(s.hidden_rows ? { hidden_rows: s.hidden_rows } : {}),
    ...(s.merged ? { merged_ranges: s.merged } : {}),
  };
}

/** Files looked at to describe a folder: names and sizes only, nothing is opened. */
const MAX_LISTED = 20_000;
/** Names shown of a long folder: its first ones and its last ones. */
const NAMES = { first: { count: 30, chars: 2_250 }, last: { count: 10, chars: 750 } };
const MAX_SUBFOLDERS = 20;

/** A folder: how many files of each type, their names, and how to go on from there. */
function outlineFolder(list: FileList, asked: string): string {
  const dir = list.dir ?? asked;
  const sep = dir.startsWith("/") ? "/" : "\\";
  const relative = (p: string) => (p.startsWith(dir) ? p.slice(dir.endsWith(sep) ? dir.length : dir.length + 1) : p);
  const names = list.files.map((f) => relative(f.path));
  const inside = new Map<string, number>();
  for (const n of names) if (n.includes(sep)) inside.set(n.split(sep)[0], (inside.get(n.split(sep)[0]) ?? 0) + 1);
  const other = typesOf(list.notAccepted);
  const notes = [
    ...(names.length ? [] : ["There is no file here that these tools can read."]),
    ...(list.truncated ? ["Too many files, or subfolders too deep: this is only part of the folder."] : []),
  ];
  return JSON.stringify({
    type: "folder",
    folder: dir,
    files_total: names.length,
    bytes: list.files.reduce((sum, f) => sum + f.bytes, 0),
    types: Object.fromEntries(typesOf(names)),
    ...(inside.size ? { subfolders: Object.fromEntries([...inside].slice(0, MAX_SUBFOLDERS)), ...(inside.size > MAX_SUBFOLDERS ? { subfolders_total: inside.size } : {}) } : {}),
    ...(names.length ? { next: folderNext(names.length, inside.size > 0) } : {}),
    ...(other.length
      ? {
          not_read: {
            total: list.notAccepted.length,
            types: Object.fromEntries(other),
            files: list.notAccepted.slice(0, 10).map(relative),
            note: "doc_search and doc_read do not read these types, so their results will say nothing about them: read them with another tool, or tell the user they were left out.",
          },
        }
      : {}),
    ...(notes.length ? { note: notes.join(" ") } : {}),
    ...(list.skipped.length ? { skipped: list.skipped.slice(0, 10), ...(list.skipped.length > 10 ? { skipped_total: list.skipped.length } : {}) } : {}),
    ...namesShown(names, sep),
  });
}

/**
 * The names, all of them or the two ends of the list. Cut after the first 40,
 * a model took the last name it saw for the last one there is ("from
 * contract-01 to contract-40", of 80): so the end is shown too, and each part
 * says which one it is.
 */
function namesShown(names: string[], sep: string): Record<string, unknown> {
  const { compare } = new Intl.Collator("en", { numeric: true });
  // Those of the folder itself first: the others are at least counted by subfolder.
  const all = [...names].sort((a, b) => Number(a.includes(sep)) - Number(b.includes(sep)) || compare(a, b));
  const take = (list: string[], { count, chars }: { count: number; chars: number }) => {
    let room = chars;
    const end = list.slice(0, count).findIndex((n) => (room -= n.length) < 0);
    return list.slice(0, end < 0 ? count : end);
  };
  const { first, last } = NAMES;
  if (take(all, { count: first.count + last.count, chars: first.chars + last.chars }).length === all.length) return { files: all };
  const head = take(all, first);
  const tail = take([...all].reverse(), last).reverse();
  return { first_files: head, files_not_shown: all.length - head.length - tail.length, last_files: tail };
}

/** The step that follows, said where the agent reads it: the files were only listed, not opened. */
function folderNext(total: number, subfolders: boolean): string {
  return (
    'The files were listed, not opened. To find something in all of them, call doc_search with this folder as `path` (mode "term" returns every mention). For one file, `path` is `folder` plus its name.' +
    (total > MAX_FILES ? ` doc_search reads ${MAX_FILES} files per call${subfolders ? ": search one subfolder at a time" : ""}.` : "")
  );
}

export const docOutlineTool: McpTool = {
  name: "doc_outline",
  title: "Outline a local document or folder",
  description:
    "Free, read-only, local. Map a document or a folder on disk without reading it into context: type, size, pages and detected headings for PDF/Markdown/HTML/text; columns, inferred types and estimated rows for CSV; headings of a Word file; sheets, columns, types and rows of an Excel one; shape for JSON; files by type, subfolders and names for a folder. About 200 tokens for a file. Then use doc_search to find a passage and doc_read to read it. Local companion only.",
  annotations: { title: "Outline a local document or folder", readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    type: "object",
    properties: { path: { type: "string", description: "Local file (pdf, docx, xlsx, csv, json, html, md, txt) or folder." } },
    required: ["path"],
  },
  run() {
    throw new Error("doc_outline is env-aware and must be called via runWithEnv");
  },
  async runWithEnv(args, env) {
    const reader = readerOf(env);
    const path = typeof args.path === "string" ? args.path : "";
    if (!path) throw new Error("`path` is required.");
    // Asked first: a folder can be called "2024.pdf", and most have no ending at all.
    const list = await reader.list?.(path, { maxFiles: MAX_LISTED, accept: (p) => kindOf(p) !== null });
    if (list?.isDir) return outlineFolder(list, path);
    const kind = kindOf(path);
    if (!kind) throw unsupported(path);
    const limits = limitsOf(env);

    if (kind === "csv") {
      const { rows, sampledAll, bytesSeen } = await csvHead(reader, path, 512 * 1024);
      const [header = [], ...body] = rows;
      const sample = body.slice(0, 2000);
      const size = list?.files[0]?.bytes ?? bytesSeen;
      // Bytes taken by the rows actually analysed (not the whole chunks read),
      // so the estimate holds however many rows one chunk carries.
      const enc = new TextEncoder();
      const analysed = rows.reduce((n, r) => n + enc.encode(r.join(",")).length + 1, 0);
      const avg = analysed / Math.max(1, rows.length);
      return JSON.stringify({
        type: "csv",
        bytes: size,
        columns: header.map((name, i) => ({ name, type: inferType(sample.map((r) => r[i] ?? "")) })),
        rows: sampledAll ? body.length : `~${Math.max(0, Math.round(size / Math.max(1, avg)) - 1)} (estimated)`,
        sample_row: body[0] ?? null,
      });
    }

    const doc = await loadDoc(reader, path, limits, env);
    if (kind === "json") {
      let shape: unknown;
      try {
        shape = jsonShape(JSON.parse(doc.pages[0]), 3);
      } catch (err) {
        throw new Error(`Not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
      }
      return JSON.stringify({ type: "json", bytes: doc.bytes, shape });
    }

    if (doc.sheets) {
      return JSON.stringify({
        type: "excel",
        bytes: doc.bytes,
        sheets: doc.sheets.slice(0, MAX_SHEETS_SHOWN).map(outlineSheet),
        ...(doc.sheets.length > MAX_SHEETS_SHOWN ? { sheets_total: doc.sheets.length, more_sheets: doc.sheets.slice(MAX_SHEETS_SHOWN, MAX_SHEETS_SHOWN + 40).map((s) => clip(s.name, 40)) } : {}),
        ...(doc.notes?.length ? { note: doc.notes.slice(0, 6).join(" ") } : {}),
      });
    }

    const heads = headingsOf(doc);
    const step = Math.max(1, Math.ceil(heads.length / MAX_TITLES));
    const shown = heads.filter((_, i) => i % step === 0).slice(0, MAX_TITLES);
    const chars = doc.pages.reduce((n, p) => n + p.length, 0);
    return JSON.stringify({
      type: kind,
      bytes: doc.bytes,
      ...(doc.paged ? { pages: doc.pages.length } : {}),
      chars,
      lines: doc.pages.reduce((n, p) => n + p.split("\n").length, 0),
      headings: shown.map((h) => ({ title: clip(h.title, 60), ...(doc.paged ? { page: h.page } : { line: h.line }) })),
      ...(heads.length > shown.length ? { headings_total: heads.length } : {}),
      ...(noText(doc) || (doc.paged && chars < 40 * doc.pages.length) ? { note: scanHint(env) ? `Little or no text layer. ${scanHint(env)}` : "Little or no text layer: this PDF may be scanned (no OCR)." } : {}),
      ...(doc.parts?.length ? { also: doc.parts } : {}),
      ...(doc.notes?.length ? { note: doc.notes.join(" ") } : {}),
    });
  },
};

// ---------------------------------------------------------------------------
// doc_search: BM25 or regex over a file or a folder
// ---------------------------------------------------------------------------

const DEFAULT_K = 8;
const MAX_K = 30;
const EXH_DEFAULT_LIMIT = 50;
const EXH_MAX_LIMIT = 200;
const MAX_FILES = 300;
const PASSAGE_LINES = 20;
const SNIPPET = 240;
/** Total bytes one search may read, files scored one at a time (their text is not kept). */
const SEARCH_BYTES_BUDGET = 100_000_000;
const MAX_PASSAGES = 500_000;
/** A regex search as a whole stops here (each passage also has its own limit, set by the runner). */
export const REGEX_TOTAL_MS = 10_000;
const REGEX_PASSAGE_MS = 2_000;

/** Where in an Excel or Word file. */
interface OfficePlace {
  sheet?: string;
  sheet_is_hidden?: boolean;
  row?: number;
  part?: string;
}
const officePlace = (u: OfficePlace): OfficePlace => ({ ...(u.sheet !== undefined ? { sheet: u.sheet, ...(u.sheet_is_hidden ? { sheet_is_hidden: true } : {}), row: u.row } : {}), ...(u.part !== undefined ? { part: u.part } : {}) });

interface Passage extends OfficePlace {
  file: string;
  page?: number;
  line?: number;
  text: string;
}

const fold = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
const tokenize = (s: string) => fold(s).match(/[\p{L}\p{N}]+/gu) ?? [];

function passagesOf(doc: LoadedDoc): Passage[] {
  if (doc.paged) return doc.pages.map((text, i) => ({ file: doc.path, page: i + 1, text }));
  const out: Passage[] = [];
  if (doc.sheets) {
    // A row is what a search in a sheet looks for, and what its number leads back to.
    for (const s of doc.sheets) for (const r of s.rows) out.push({ file: doc.path, sheet: s.name, sheet_is_hidden: s.hidden, row: r.row, text: rowText(r.cells) });
    return out;
  }
  doc.pages.forEach((text, p) => {
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i += PASSAGE_LINES) {
      const chunk = lines.slice(i, i + PASSAGE_LINES).join("\n");
      if (chunk.trim()) out.push({ file: doc.path, ...(doc.kind === "pdf" ? { page: 1 } : {}), ...(p ? { part: doc.parts![p - 1] } : {}), line: i + 1, text: chunk });
    }
  });
  return out;
}

function snippetAround(text: string, at: number): string {
  const start = Math.max(0, at - 80);
  const s = text.slice(start, start + SNIPPET).replace(/\s+/g, " ").trim();
  return (start > 0 ? "…" : "") + s + (start + SNIPPET < text.length ? "…" : "");
}

interface Cand extends OfficePlace {
  file: string;
  page?: number;
  line?: number;
  snippet: string;
  /** regex: number of matches. */
  count?: number;
  /** bm25: length in tokens and frequency of each query term. */
  len?: number;
  tf?: Map<string, number>;
}

export const docSearchTool: McpTool = {
  name: "doc_search",
  title: "Search local documents",
  description:
    "Free, read-only, local. Find passages in a document or a folder on disk without loading them into context. Ranked modes (top k only): bm25 (default) or regex; hits carry file, page (PDF), sheet and row (Excel) or line, score and a short snippet. Reads pdf, docx, xlsx, csv, tsv, json, html, md, txt, log, xml and yaml; the other files of a folder (PowerPoint, mail, images, old .doc and .xls) are NOT searched and come back counted in not_read. Exhaustive modes (every match in the files it reads, not the best k; `complete` is false when part of the folder was not read; use them for questions like \"which sections mention X\" or \"which sections refer to § 1001\"): term = every section (or passage, if the document has no section headings) that contains the literal word or phrase, ignoring case and accents; refers_to = every section that cites the section in `query` (\"§ 1001\", \"section 501\", \"artículo 5\"), found in code from patterns for section/§/article/artículo (override with `ref_pattern`). Exhaustive modes return total_hits and next_offset: page with `offset` until it is null. Read a hit in full with doc_read. Local companion only.",
  annotations: { title: "Search local documents", readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "File or folder (searched recursively)." },
      query: { type: "string", description: "Words to rank by (bm25), a JavaScript regex (regex), a literal word or phrase (term) or a section number such as \"§ 1001\" or \"artículo 5\" (refers_to)." },
      mode: { type: "string", enum: ["bm25", "regex", "term", "refers_to"], description: "Default bm25. term and refers_to return every match, paginated." },
      k: { type: "number", description: `bm25 and regex: hits to return. Default ${DEFAULT_K}, max ${MAX_K}.` },
      limit: { type: "number", description: `term and refers_to: hits per page. Default ${EXH_DEFAULT_LIMIT}, max ${EXH_MAX_LIMIT}.` },
      offset: { type: "number", description: "term and refers_to: hits to skip (use next_offset from the previous page). Default 0." },
      ref_pattern: { type: "string", description: "refers_to only: JavaScript regex whose first capture group is the cited section number. Replaces the built-in section/§/article/artículo patterns. Max 200 characters; nested quantifiers are refused." },
    },
    required: ["path", "query"],
  },
  run() {
    throw new Error("doc_search is env-aware and must be called via runWithEnv");
  },
  async runWithEnv(args, env) {
    const reader = readerOf(env);
    const path = typeof args.path === "string" ? args.path : "";
    const query = typeof args.query === "string" ? args.query : "";
    if (!path) throw new Error("`path` is required.");
    if (!query.trim()) throw new Error("`query` is required.");
    if (!reader.list) throw new Error("This host cannot list folders.");
    if (args.mode === "term" || args.mode === "refers_to") return exhaustiveSearch(reader, args, env, path, query, args.mode);
    if (args.mode !== undefined && args.mode !== "bm25" && args.mode !== "regex") throw new Error(`Unknown mode "${String(args.mode)}". Use bm25, regex, term or refers_to.`);
    const mode = args.mode === "regex" ? "regex" : "bm25";
    const k = Math.min(Math.max(1, Math.floor(Number(args.k ?? DEFAULT_K)) || DEFAULT_K), MAX_K);
    const limits = limitsOf(env);

    let runner: RegexRunner | null = null;
    if (mode === "regex") {
      if (query.length > 200) throw new Error("Regex too long (max 200 characters).");
      try {
        new RegExp(query, "gi");
      } catch (err) {
        throw new Error(`Invalid regex: ${err instanceof Error ? err.message : String(err)}`);
      }
      const make = (env as InputEnv).regexRunner;
      if (!make) throw new Error("Regex search needs the ToolSnap local companion.");
      runner = make();
    }
    const terms = mode === "bm25" ? [...new Set(tokenize(query))] : [];
    if (mode === "bm25" && terms.length === 0) throw new Error("`query` has no searchable words.");

    const listing = await reader.list(path, { maxFiles: MAX_FILES, accept: (p) => kindOf(p) !== null });
    const skipped: string[] = [...listing.skipped];
    const notes: string[] = [];
    const noTextFiles: string[] = [];
    const office = new OfficeNotes();
    if (listing.truncated) notes.push(`Folder has more than ${MAX_FILES} searchable files, or is too deep or large; only part of it was searched.`);

    const cands: Cand[] = [];
    let matched = 0; // regex: `cands` is cut down when it grows too much
    const df = new Map<string, number>();
    let N = 0;
    let totalLen = 0;
    let files = 0;
    let budget = SEARCH_BYTES_BUDGET;
    let stop = false;
    const deadline = Date.now() + REGEX_TOTAL_MS;
    try {
      for (const f of listing.files) {
        if (stop) break;
        const kind = kindOf(f.path);
        if (!kind) throw unsupported(f.path); // a single file: a folder only lists the types read here
        if (f.bytes > capFor(kind, limits)) {
          skipped.push(`${f.path} (too large)`);
          continue;
        }
        if (f.bytes > budget) {
          skipped.push(`${f.path} (search budget of ${SEARCH_BYTES_BUDGET / 1_000_000} MB reached)`);
          continue;
        }
        let doc: LoadedDoc;
        try {
          doc = await loadDoc(reader, f.path, limits, env);
        } catch (err) {
          if (!listing.isDir) throw err;
          skipped.push(`${f.path} (${err instanceof Error ? err.message : String(err)})`);
          continue;
        }
        budget -= searchCost(doc);
        if (onlyImages(doc)) {
          skipped.push(`${f.path} (a Word file with images and no text)`);
          continue;
        }
        files++;
        office.add(doc);
        if (noText(doc)) {
          noTextFiles.push(f.path);
          if (!doc.paged) continue; // the only "text" is our own notice
        }
        for (const u of passagesOf(doc)) {
          if (N >= MAX_PASSAGES) {
            notes.push(`Stopped after ${MAX_PASSAGES} passages.`);
            stop = true;
            break;
          }
          N++;
          if (runner) {
            const left = deadline - Date.now();
            if (left <= 0) {
              notes.push(`Regex search stopped after ${REGEX_TOTAL_MS / 1000} s: these are the hits found so far.`);
              stop = true;
              break;
            }
            let r: { count: number; first: number };
            try {
              r = await runner.run(u.text, Math.min(REGEX_PASSAGE_MS, left));
            } catch (err) {
              // Out of total time rather than a slow pattern: return what was found.
              if ((err as { code?: string }).code === "REGEX_TIMEOUT" && left < REGEX_PASSAGE_MS) {
                notes.push(`Regex search stopped after ${REGEX_TOTAL_MS / 1000} s: these are the hits found so far.`);
                stop = true;
                break;
              }
              throw err;
            }
            if (r.count) cands.push({ file: u.file, ...officePlace(u), page: u.page, line: u.line, count: r.count, snippet: snippetAround(u.text, r.first) });
            if (r.count) matched++;
            if (cands.length > 20_000) {
              cands.sort((a, b) => (b.count ?? 0) - (a.count ?? 0));
              cands.length = 5000;
            }
          } else {
            const toks = tokenize(u.text);
            totalLen += toks.length;
            const tf = new Map<string, number>();
            for (const t of toks) if (terms.includes(t)) tf.set(t, (tf.get(t) ?? 0) + 1);
            if (tf.size === 0) continue;
            for (const t of tf.keys()) df.set(t, (df.get(t) ?? 0) + 1);
            const folded = fold(u.text);
            const at = terms.map((t) => folded.indexOf(t)).filter((i) => i >= 0).sort((a, b) => a - b)[0] ?? 0;
            cands.push({ file: u.file, ...officePlace(u), page: u.page, line: u.line, len: toks.length, tf, snippet: snippetAround(u.text, at) });
          }
        }
      }
    } finally {
      runner?.close();
    }
    if (skipped.some((s) => s.includes("search budget"))) notes.push(`Search budget of ${SEARCH_BYTES_BUDGET / 1_000_000} MB reached: narrow the folder.`);
    notes.push(...office.text());

    const avgLen = totalLen / (N || 1) || 1;
    const scored = cands.map((c) => {
      if (c.count !== undefined) return { c, score: c.count };
      let score = 0;
      for (const [t, f] of c.tf!) {
        const n = df.get(t) ?? 0;
        const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
        score += (idf * (f * 2.5)) / (f + 1.5 * (0.25 + (0.75 * c.len!) / avgLen));
      }
      return { c, score: Math.round(score * 1000) / 1000 };
    });
    scored.sort((a, b) => b.score - a.score);
    return JSON.stringify({
      query,
      mode,
      searched: { files, passages: N },
      ...notRead(listing.notAccepted),
      ...unseen(noTextFiles, env),
      ...(notes.length ? { note: notes.join(" ") } : {}),
      ...(skipped.length ? { skipped: skipped.slice(0, 10), ...(skipped.length > 10 ? { skipped_total: skipped.length } : {}) } : {}),
      results: scored.slice(0, k).map(({ c, score }) => ({
        file: c.file,
        ...officePlace(c),
        ...(c.page !== undefined && c.line === undefined ? { page: c.page } : {}),
        ...(c.line !== undefined ? { line: c.line } : {}),
        score,
        snippet: c.snippet,
      })),
      total_hits: Math.max(matched, scored.length),
      ...(scored.length === 0 && N > 0 ? { hint: NO_HITS_HINT } : {}),
    });
  },
};

/**
 * Said with an empty result, where the agent is about to conclude that the
 * document does not have it: a question in Spanish about an English document
 * shares no word with it, and models gave up there instead of trying again.
 */
const NO_HITS_HINT =
  "Nothing matched. This search compares words, not meaning: before saying it is not there, try again with the words the document would use, in the document's own language (doc_outline shows its headings).";

// ---------------------------------------------------------------------------
// doc_search, exhaustive modes: term and refers_to. Complete, deterministic,
// no ranking: every unit that matches, in document order, paginated. A unit is
// a section when the file has section headings ("§ 1001. Title", "Section 5.",
// "Artículo 5."), otherwise a passage (PDF page or 20 lines).
// ---------------------------------------------------------------------------

/** Matches counted per unit stop here (the count is then a floor). */
const EXH_MAX_MATCHES_PER_UNIT = 10_000;

interface Unit extends OfficePlace {
  file: string;
  /** Normalised section number ("1001", "501a", "5-2"), when the unit is a section. */
  id?: string;
  /** First line of the section (its heading), clipped. */
  heading?: string;
  page?: number;
  line?: number;
  text: string;
}

const ID = String.raw`\d+[A-Za-z]?(?:-\d+)?`;
// "§ 1001." / "§1001 Title": any text may follow. "Section 5." / "Artículo 5 -": the
// number must end the line or be followed by punctuation, and the line stays short,
// so a body sentence that merely starts with "Section 5 of this Act" is not a heading.
// A Markdown "## " or "**" may come before.
const MARKUP = String.raw`^\s{0,40}(?:#{1,6}\s{1,10})?(?:\*\*|__)?\s{0,10}`;
const HEAD_SYMBOL = new RegExp(String.raw`${MARKUP}§+\s*(${ID})(?![\w])`, "i");
const HEAD_WORD = new RegExp(String.raw`${MARKUP}(?:sec(?:tion|\.)?|art(?:[íi]culo|icle|\.)?)\s+(${ID})[º°]?(?:\*\*|__)?\s*(?:[.:–—-]|$)`, "i");

const normId = (s: string) => s.toLowerCase().replace(/[º°\s]/g, "");

/** Longest line taken for a heading. In Word a paragraph is one line, and "Artículo 5. …" often opens it. */
const HEAD_MAX = 120;

function headingId(line: string, anyLength = false): string | null {
  const sym = HEAD_SYMBOL.exec(line);
  if (sym) return normId(sym[1]);
  if (line.length > HEAD_MAX && !anyLength) return null;
  const word = HEAD_WORD.exec(line);
  return word ? normId(word[1]) : null;
}

function unitsOf(doc: LoadedDoc): Unit[] {
  if (doc.sheets) return passagesOf(doc);
  const lines: { text: string; page?: number; line: number }[] = [];
  (doc.kind === "word" ? doc.pages.slice(0, 1) : doc.pages).forEach((p, pi) => p.split("\n").forEach((text, li) => lines.push({ text, page: doc.paged ? pi + 1 : undefined, line: li + 1 })));
  const starts: { at: number; id: string }[] = [];
  lines.forEach((l, i) => {
    const id = headingId(l.text, doc.kind === "word");
    if (id) starts.push({ at: i, id });
  });
  if (starts.length === 0) return passagesOf(doc).map((u) => ({ ...u }));
  const units: Unit[] = [];
  const mk = (from: number, to: number, id?: string) => {
    const body = lines.slice(from, to).map((l) => l.text).join("\n");
    if (!body.trim()) return;
    units.push({
      file: doc.path,
      ...(id ? { id, heading: clip(lines[from].text.trim().replace(/\s+/g, " "), 100) } : {}),
      ...(lines[from].page !== undefined ? { page: lines[from].page } : {}),
      line: lines[from].line,
      text: body,
    });
  };
  mk(0, starts[0].at);
  starts.forEach((st, i) => mk(st.at, i + 1 < starts.length ? starts[i + 1].at : lines.length, st.id));
  // Footnotes, comments and page headers belong to no section.
  if (doc.kind === "word") units.push(...passagesOf(doc).filter((u) => u.part !== undefined));
  return units;
}

/** Cited section numbers: "§ 5", "§§ 5 and 6", "section 501(c)", "sections 5, 6 and 7", "art. 5", "artículos 5 y 6". */
const REF_SYMBOL = new RegExp(String.raw`§+\s*(${ID})`, "gi");
const REF_WORD = new RegExp(String.raw`\b(?:sections?|sec\.|art(?:[íi]culos?|icles?|\.))\s*(${ID})`, "gi");
const REF_MORE = new RegExp(String.raw`^(?:\([A-Za-z0-9]{1,4}\))*\s*(?:,\s*(?:(?:and|or|y|o|e)\s+)?|(?:and|or|y|o|e)\s+)(${ID})(?![\w])`, "i");

function builtinRefs(text: string): { id: string; at: number }[] {
  const out: { id: string; at: number }[] = [];
  for (const re of [REF_SYMBOL, REF_WORD]) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      out.push({ id: normId(m[1]), at: m.index });
      let end = m.index + m[0].length;
      for (let guard = 0; guard < 50; guard++) {
        const more = REF_MORE.exec(text.slice(end, end + 60));
        if (!more) break;
        out.push({ id: normId(more[1]), at: m.index });
        end += more[0].length;
      }
      if (out.length > EXH_MAX_MATCHES_PER_UNIT) return out;
    }
  }
  return out;
}

/** A custom pattern runs on this thread: refuse the shapes that backtrack catastrophically. */
function checkRefPattern(src: string): RegExp {
  if (src.length > 200) throw new Error("`ref_pattern` is too long (max 200 characters).");
  if (/\\[1-9]|\(\?<?[=!]/.test(src)) throw new Error("`ref_pattern` cannot use back-references or lookaround.");
  if (/\((?:[^()\\]|\\.)*(?:[+*]|\{\d*,\d*\}|\|)(?:[^()\\]|\\.)*\)\s*(?:[+*]|\{\d+,?\d*\})/.test(src)) {
    throw new Error("`ref_pattern` has a quantified group that contains a quantifier or an alternation, such as (a+)+ or (a|b)*. Rewrite it without nesting.");
  }
  let re: RegExp;
  try {
    re = new RegExp(src, "gi");
  } catch (err) {
    throw new Error(`Invalid \`ref_pattern\`: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (new RegExp(`${src}|`).exec("")!.length < 2) throw new Error("`ref_pattern` needs a capture group: the first group is the cited section number.");
  return re;
}

function targetId(query: string): string {
  const m = new RegExp(String.raw`(${ID})`, "i").exec(query.replace(/[º°]/g, ""));
  if (!m) throw new Error(`\`query\` must name a section number, e.g. "§ 1001", "section 501" or "artículo 5". Got "${query}".`);
  return normId(m[1]);
}

async function exhaustiveSearch(reader: LocalReader, args: Record<string, unknown>, env: unknown, path: string, query: string, mode: "term" | "refers_to"): Promise<string> {
  if (!reader.list) throw new Error("This host cannot list folders.");
  const limits = limitsOf(env);
  const limit = Math.min(Math.max(1, Math.floor(Number(args.limit ?? EXH_DEFAULT_LIMIT)) || EXH_DEFAULT_LIMIT), EXH_MAX_LIMIT);
  const offset = Math.max(0, Math.floor(Number(args.offset ?? 0)) || 0);

  let termRe: RegExp | null = null;
  let target = "";
  let custom: RegExp | null = null;
  if (mode === "term") {
    const words = fold(query).split(/\s+/).filter(Boolean);
    if (words.join("").length < 2) throw new Error("`query` is too short for term mode (min 2 characters).");
    termRe = new RegExp(words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+"), "g");
  } else {
    target = targetId(query);
    if (typeof args.ref_pattern === "string" && args.ref_pattern !== "") custom = checkRefPattern(args.ref_pattern);
  }

  const listing = await reader.list(path, { maxFiles: MAX_FILES, accept: (p) => kindOf(p) !== null });
  const skipped: string[] = [...listing.skipped];
  const notes: string[] = [];
  const noTextFiles: string[] = [];
  const office = new OfficeNotes();
  // With files or subfolders that could not be read, the list is not complete.
  let complete = listing.skipped.length === 0 && listing.notAccepted.length === 0;
  if (listing.truncated) {
    complete = false;
    notes.push(`Folder has more than ${MAX_FILES} searchable files, or is too deep or large; only part of it was searched, so the list is NOT complete.`);
  }

  const hits: { u: Unit; count: number; at: number }[] = [];
  let files = 0;
  let units = 0;
  let sections = 0;
  let budget = SEARCH_BYTES_BUDGET;
  let targetFound = false;
  for (const f of listing.files) {
    const kind = kindOf(f.path);
    if (!kind) throw unsupported(f.path); // a single file: a folder only lists the types read here
    if (f.bytes > capFor(kind, limits)) {
      skipped.push(`${f.path} (too large)`);
      complete = false;
      continue;
    }
    if (f.bytes > budget) {
      skipped.push(`${f.path} (search budget of ${SEARCH_BYTES_BUDGET / 1_000_000} MB reached)`);
      complete = false;
      continue;
    }
    let doc: LoadedDoc;
    try {
      doc = await loadDoc(reader, f.path, limits, env);
    } catch (err) {
      if (!listing.isDir) throw err;
      skipped.push(`${f.path} (${err instanceof Error ? err.message : String(err)})`);
      complete = false;
      continue;
    }
    budget -= searchCost(doc);
    if (onlyImages(doc)) {
      skipped.push(`${f.path} (a Word file with images and no text)`);
      complete = false;
      continue;
    }
    files++;
    office.add(doc);
    if (noText(doc)) {
      noTextFiles.push(f.path);
      complete = false;
      if (!doc.paged) continue; // the only "text" is our own notice
    }
    for (const u of unitsOf(doc)) {
      units++;
      if (u.id) {
        sections++;
        if (u.id === target) targetFound = true;
      }
      if (termRe) {
        termRe.lastIndex = 0;
        const folded = fold(u.text);
        let count = 0;
        let first = -1;
        let m: RegExpExecArray | null;
        while (count < EXH_MAX_MATCHES_PER_UNIT && (m = termRe.exec(folded)) !== null) {
          if (first < 0) first = m.index;
          count++;
        }
        if (count) hits.push({ u, count, at: first });
      } else {
        // The heading line is not a citation of the section itself.
        const nl = u.id ? u.text.indexOf("\n") : -1;
        const first = nl < 0 ? u.text.length : nl + 1;
        // A long first line is the whole paragraph, not only its heading.
        const skip = !u.id ? 0 : first > HEAD_MAX + 1 ? (HEAD_WORD.exec(u.text) ?? HEAD_SYMBOL.exec(u.text))?.[0].length ?? 0 : first;
        const body = u.text.slice(skip);
        let found: { id: string; at: number }[];
        if (custom) {
          found = [];
          custom.lastIndex = 0;
          let m: RegExpExecArray | null;
          while (found.length < EXH_MAX_MATCHES_PER_UNIT && (m = custom.exec(body)) !== null) {
            if (m[0].length === 0) custom.lastIndex++;
            if (m[1]) found.push({ id: normId(m[1]), at: m.index });
          }
        } else found = builtinRefs(body);
        const mine = found.filter((r) => r.id === target);
        if (mine.length && u.id !== target) hits.push({ u, count: mine.length, at: skip + Math.min(...mine.map((r) => r.at)) });
      }
    }
  }
  if (skipped.some((s) => s.includes("search budget"))) notes.push(`Search budget of ${SEARCH_BYTES_BUDGET / 1_000_000} MB reached: the list is NOT complete, narrow the folder.`);
  notes.push(...office.text());
  if (mode === "refers_to" && !targetFound) notes.push(`No section numbered ${target} was found as a heading in the searched files, so these are citations of a number, not of a section that was located.`);
  if (mode === "refers_to" && sections === 0) notes.push("The files have no section headings (§ N, Section N, Artículo N): citations are still listed, per passage.");

  const page = hits.slice(offset, offset + limit);
  return JSON.stringify({
    query,
    mode,
    ...(mode === "refers_to" ? { section: target } : {}),
    searched: { files, units, sections },
    complete,
    ...notRead(listing.notAccepted),
    ...unseen(noTextFiles, env),
    ...(notes.length ? { note: notes.join(" ") } : {}),
    ...(skipped.length ? { skipped: skipped.slice(0, 10), ...(skipped.length > 10 ? { skipped_total: skipped.length } : {}) } : {}),
    total_hits: hits.length,
    offset,
    next_offset: offset + page.length < hits.length ? offset + page.length : null,
    results: page.map(({ u, count, at }) => ({
      file: u.file,
      ...officePlace(u),
      ...(u.id ? { section: u.id, heading: u.heading } : {}),
      ...(u.page !== undefined && u.line === undefined ? { page: u.page } : {}),
      ...(u.line !== undefined ? { line: u.line } : {}),
      ...(u.page !== undefined && u.line !== undefined ? { page: u.page } : {}),
      [mode === "term" ? "matches" : "citations"]: count,
      snippet: snippetAround(u.text, at),
    })),
    ...(mode === "term" && hits.length === 0 && units > 0 ? { hint: NO_HITS_HINT } : {}),
  });
}

// ---------------------------------------------------------------------------
// doc_read
// ---------------------------------------------------------------------------

const READ_DEFAULT = 8000;
const READ_MAX = 50_000;

export const docReadTool: McpTool = {
  name: "doc_read",
  title: "Read part of a local document",
  description:
    "Free, read-only, local. Read one part of a document on disk: a page range (PDF), a section by heading title, or a character window (offset + length) of the extracted text. Use after doc_outline or doc_search so only the part you need enters your context. Local companion only.",
  annotations: { title: "Read part of a local document", readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "Local file path." },
      pages: { type: "string", description: 'PDF pages, e.g. "12-14" or "3,7".' },
      section: { type: "string", description: "Heading title (or part of it); reads to the next heading of the same or higher level." },
      offset: { type: "number", description: "Start of a character window of the extracted text. Default 0." },
      length: { type: "number", description: `Window size, chars. Default ${READ_DEFAULT}, max ${READ_MAX}.` },
    },
    required: ["path"],
  },
  run() {
    throw new Error("doc_read is env-aware and must be called via runWithEnv");
  },
  async runWithEnv(args, env) {
    const reader = readerOf(env);
    const path = typeof args.path === "string" ? args.path : "";
    if (!path) throw new Error("`path` is required.");
    const limits = limitsOf(env);
    const length = Math.min(Math.max(1, Math.floor(Number(args.length ?? READ_DEFAULT)) || READ_DEFAULT), READ_MAX);
    if (!kindOf(path) && (await reader.list?.(path, { maxFiles: 0 }))?.isDir) throw new Error(`This is a folder: ${path}. doc_outline lists its files and doc_search searches all of them; doc_read takes one file.`);
    const doc = await loadDoc(reader, path, limits, env);
    const hasPages = typeof args.pages === "string" && args.pages.trim() !== "";
    const hasSection = typeof args.section === "string" && args.section.trim() !== "";
    if (hasPages && hasSection) throw new Error("Use only one of `pages` and `section`.");

    let text: string;
    let start = 0;
    let label: string | undefined;
    let hint = noText(doc) ? scanHint(env) : "";
    const about = () => [hint, ...(doc.notes ?? [])].filter(Boolean).join(" ");
    if (hasPages) {
      if (!doc.paged) throw new Error(hint ? `This PDF has no text to read. ${hint}` : doc.sheets ? "`pages` only applies to PDFs. Use `section` with the name of a sheet." : "`pages` only applies to PDFs with a readable page structure. Use `offset` and `length`.");
      const wanted = parsePageSpec(String(args.pages));
      const bad = wanted.find((n) => n > doc.pages.length);
      if (bad !== undefined) throw new Error(`Page ${bad} is out of range: the document has ${doc.pages.length} page${doc.pages.length === 1 ? "" : "s"}.`);
      text = wanted.map((n) => `[Page ${n}]\n${doc.pages[n - 1] || NO_PAGE_TEXT}`).join("\n\n");
      hint ||= wanted.some((n) => !doc.pages[n - 1]) ? scanHint(env) : "";
    } else if (hasSection && doc.sheets) {
      const needle = fold(String(args.section).trim());
      const at = [doc.sheets.findIndex((s) => fold(s.name) === needle), doc.sheets.findIndex((s) => fold(s.name).includes(needle))].find((i) => i >= 0);
      if (at === undefined) throw new Error(`No sheet is called "${String(args.section)}". Sheets: ${doc.sheets.slice(0, 40).map((s) => s.name).join(", ")}.`);
      text = doc.pages[at];
      label = doc.sheets[at].name;
      if (text.length > length) hint = `Only the first ${length} characters of the sheet: csv_query gives the rows and columns you ask for.`;
    } else if (hasSection) {
      const needle = fold(String(args.section).trim());
      const heads = headingsOf(doc);
      const idx = heads.findIndex((h) => fold(h.title).includes(needle));
      if (idx < 0) throw new Error(`No heading matches "${String(args.section)}". Run doc_outline to see the headings.`);
      const h = heads[idx];
      const next = heads.slice(idx + 1).find((x) => x.level <= h.level);
      const pages = (doc.kind === "word" ? doc.pages.slice(0, 1) : doc.pages).map((p) => p.split("\n"));
      const indexOf = (x: Heading) => pages.slice(0, x.page - 1).reduce((n, p) => n + p.length, 0) + x.line - 1;
      text = pages.flat().slice(indexOf(h), next ? indexOf(next) : undefined).join("\n");
      label = clip(h.title, 120);
    } else {
      const full = fullText(doc);
      start = Math.max(0, Math.floor(Number(args.offset ?? 0)) || 0);
      const slice = full.slice(start, start + length);
      return JSON.stringify({ path, offset: start, length: slice.length, total_chars: full.length, next_offset: start + slice.length < full.length ? start + slice.length : null, ...(about() ? { note: about() } : {}), text: slice });
    }
    const truncated = text.length > length;
    return JSON.stringify({ path, ...(label ? { section: label } : {}), chars: Math.min(text.length, length), truncated, ...(about() ? { note: about() } : {}), text: text.slice(0, length) });
  },
};

export const docTools: McpTool[] = [docOutlineTool, docSearchTool, docReadTool];
