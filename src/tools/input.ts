// Common entry point for the file tools (pdf_text_extract, csv_query,
// json_query, html_to_markdown, html_table_extract): where their data comes
// from, and how big it may be.
//
// A call names its data one of three ways:
//   - `url`: fetched by the tool itself, as before (each tool keeps its own
//     timeout, User-Agent and streaming), after the same http(s) check;
//   - inline (`data`, `csv`, `json` or `html`): the argument as given;
//   - `path`: a local file, read only when the host injected a `localReader`
//     (the ToolSnap local companion). The Worker never has one, so there
//     `path` is the local-file error with one more line.
//
// Size caps live in `env.limits`, defaulting to the values the Worker has
// always used, so the Worker behaves exactly as before and the companion can
// raise them for files on disk.

import { httpUrlArgError } from "./safe-fetch.js";

/** Reads a local file for the companion. Must enforce maxBytes itself. */
export interface FileList {
  files: { path: string; bytes: number }[];
  truncated: boolean;
  isDir: boolean;
  dir?: string;
  skipped: string[];
  notAccepted: string[];
}

export interface LocalReader {
  read(path: string, opts: { maxBytes: number }): Promise<Uint8Array>;
  /**
   * Optional: the file as a byte stream, for tools that read by chunks
   * (csv_query) and so have no size cap. Never loads the file whole.
   */
  stream?(path: string): Promise<ReadableStream<Uint8Array>>;
  /**
   * Optional: the readable files under a folder (recursive, no hidden
   * entries), for doc_search. A file path lists itself. `notAccepted` names
   * the files that `accept` turned down: whoever searches the folder has to
   * say that they were not read. `dir`: the folder, as the paths of its files
   * start.
   */
  list?(
    path: string,
    opts: { maxFiles: number; accept?: (path: string) => boolean },
  ): Promise<FileList>;
}

export interface InputLimits {
  /** pdf_text_extract: PDF fetched by URL. */
  pdfUrlBytes: number;
  /** pdf_text_extract: inline base64 `data`, decoded. */
  pdfInlineBytes: number;
  /** csv_query: CSV streamed from a URL. */
  csvUrlBytes: number;
  /** csv_query_xl: CSV streamed from a URL. */
  csvXlUrlBytes: number;
  /** json_query: JSON fetched by URL. */
  jsonUrlBytes: number;
  /** json_query_xl: JSON fetched by URL. */
  jsonXlUrlBytes: number;
  /** html_table_extract: page fetched by URL. */
  htmlTableUrlBytes: number;
  /** Any tool: a file read through `path` (only with a localReader). */
  localFileBytes: number;
  /** pdf_text_extract: a PDF read through `path`. The companion raises it above localFileBytes. */
  localPdfBytes: number;
}

export const DEFAULT_LIMITS: Readonly<InputLimits> = Object.freeze({
  pdfUrlBytes: 20_000_000,
  pdfInlineBytes: 5_000_000,
  csvUrlBytes: 5_000_000,
  csvXlUrlBytes: 100_000_000,
  jsonUrlBytes: 5_000_000,
  jsonXlUrlBytes: 25_000_000,
  htmlTableUrlBytes: 3 * 1024 * 1024,
  localFileBytes: 20_000_000,
  localPdfBytes: 20_000_000,
});

/** A Word document as text: a paragraph or a table row per line, headings as "# Title". */
export interface OfficeText {
  text: string;
  /** What is next to the text and not in it: footnotes, comments, page headers. */
  more: { name: string; text: string }[];
  /** What the reader has to know: tracked changes, hidden text, images. */
  notes: string[];
}

export interface OfficeSheet {
  name: string;
  hidden: boolean;
  /** The columns with something in them, from 0 (A). One value left by accident at the end of a sheet does not make 16,384. */
  cols: number[];
  /** Rows with something in them, with their number in Excel. A cell for each of `cols`, up to the last one with a value, as Excel shows them, dates as ISO. */
  rows: { row: number; cells: string[] }[];
  hidden_rows: number;
  merged: number;
  /** Formulas saved without their result: the cell holds the formula itself. */
  no_result: number;
  /** A sheet that is only a chart. */
  chart: boolean;
}

/** Reads Word and Excel files. Only the companion has one. */
export interface OfficeReader {
  word(bytes: Uint8Array): OfficeText;
  excel(bytes: Uint8Array): OfficeSheet[];
}

/** The optional parts of an env that the file tools read. */
export interface InputEnv {
  localReader?: LocalReader;
  /** doc_search regex mode: runs a pattern against texts off the main thread, with a time limit. */
  regexRunner?: () => RegexRunner;
  office?: OfficeReader;
  limits?: Partial<InputLimits>;
  /** The tool of this host that reads a scanned PDF given its `path`. Only the companion has one: the Worker's messages never name it. */
  ocrTool?: string;
}

/** What to do with a local PDF that has no text; "" where no tool can read it. */
export function scanHint(env: unknown): string {
  const tool = (env as InputEnv | undefined)?.ocrTool;
  return tool ? `If it is a scan, ${tool} reads it on this machine: call it with the same path.` : "";
}

/**
 * One regex search: `run` per text, `close` at the end. `run` rejects with an
 * error whose `code` is "REGEX_TIMEOUT" when one text takes longer than
 * `timeoutMs` (default: the runner's own limit).
 */
export interface RegexRunner {
  run(text: string, timeoutMs?: number): Promise<{ count: number; first: number }>;
  close(): void;
}

export function limitsOf(env: unknown): InputLimits {
  const custom = (env as InputEnv | undefined)?.limits;
  return custom ? { ...DEFAULT_LIMITS, ...custom } : DEFAULT_LIMITS;
}

/**
 * Schema for the `path` argument, and the tools that accept it. Deliberately
 * NOT in the Worker's tools/list: there `path` can only fail, and advertising
 * it on four core tools would cost every client ~85 tokens of the
 * first-connection budget (scripts/first-connection-audit.ts). The local
 * companion adds it to the schemas it serves.
 */
export const PATH_TOOLS = ["pdf_text_extract", "csv_query", "json_query", "html_to_markdown", "html_table_extract"] as const;

export const PATH_SCHEMA_PROPERTY = {
  type: "string",
  description: "Local file path (local companion only). Not with url or the inline argument.",
} as const;

export const LOCAL_COMPANION_LINE = "Local files: run the ToolSnap local companion, `npx -y toolsnap` (https://www.npmjs.com/package/toolsnap).";

/** The error for a `path` the host cannot read (the Worker, always). */
export function localPathError(): Error {
  return new Error(
    "Local file paths are not supported: ToolSnap fetches server-side, so it cannot read your filesystem. " +
      "Pass a public URL, or upload the file first via POST /upload and query the URL it returns.\n" +
      LOCAL_COMPANION_LINE,
  );
}

export type LoadedInput =
  | { kind: "url"; url: string }
  | { kind: "inline"; text: string }
  | { kind: "file"; path: string; bytes: Uint8Array };

export interface InputSpec {
  /** Name of the inline argument: "data", "csv", "json" or "html". */
  inline: string;
  /** False for URL-only tools (the _xl tiers). Default true. */
  allowInline?: boolean;
  /** Which limit caps a file read through `path`. Default localFileBytes. */
  fileLimit?: "localFileBytes" | "localPdfBytes";
  /** Whether `path` is accepted. Default true. */
  allowPath?: boolean;
  /**
   * Check the URL's scheme here with httpUrlArgError (most tools). csv_query
   * and json_query leave it to safeFetch, whose error they wrap; keep false
   * for them so their messages do not change.
   */
  checkUrlScheme?: boolean;
  /**
   * The tool reads files by chunks: with a reader that can `stream`, `path`
   * comes back as `{kind: "stream"}` instead of a whole-file buffer.
   */
  stream?: boolean;
}

/** A local file handed over as a stream (only when `spec.stream` is set). */
export type StreamedInput = { kind: "stream"; path: string; stream: ReadableStream<Uint8Array> };

const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.length > 0;

/**
 * Decide where a call's data comes from and load it when it is a local file.
 * URLs are returned unfetched: each tool fetches them as it always has.
 * Error messages for url/inline are the ones the tools used before.
 */
export async function loadInput(
  args: Record<string, unknown>,
  env: unknown,
  spec: InputSpec & { stream: true },
): Promise<LoadedInput | StreamedInput>;
export async function loadInput(args: Record<string, unknown>, env: unknown, spec: InputSpec): Promise<LoadedInput>;
export async function loadInput(
  args: Record<string, unknown>,
  env: unknown,
  spec: InputSpec,
): Promise<LoadedInput | StreamedInput> {
  const allowInline = spec.allowInline !== false;
  const allowPath = spec.allowPath !== false;
  const reader = (env as InputEnv | undefined)?.localReader;

  const hasUrl = nonEmpty(args.url);
  const hasInline = allowInline && nonEmpty(args[spec.inline]);
  const hasPath = allowPath && nonEmpty(args.path);

  if (hasPath && reader) {
    if (hasUrl || hasInline) {
      throw new Error(
        allowInline
          ? `Provide only one of \`url\`, \`${spec.inline}\` or \`path\`.`
          : "Provide either `url` or `path`, not both.",
      );
    }
    const path = args.path as string;
    if (spec.stream && reader.stream) return { kind: "stream", path, stream: await reader.stream(path) };
    const bytes = await reader.read(path, { maxBytes: limitsOf(env)[spec.fileLimit ?? "localFileBytes"] });
    return { kind: "file", path, bytes };
  }
  if (hasPath && !hasUrl && !hasInline) throw localPathError();

  if (!hasUrl && !hasInline) {
    throw new Error(allowInline ? `Provide either \`url\` or \`${spec.inline}\`.` : "`url` is required.");
  }
  if (hasUrl && hasInline) throw new Error(`Provide either \`url\` or \`${spec.inline}\`, not both.`);

  if (hasUrl) {
    const url = args.url as string;
    if (spec.checkUrlScheme && !url.startsWith("http://") && !url.startsWith("https://")) {
      throw httpUrlArgError(url);
    }
    return { kind: "url", url };
  }
  return { kind: "inline", text: args[spec.inline] as string };
}

/** Bytes of a local file as text (UTF-8, lenient), for the text-based tools. */
export function fileText(input: { bytes: Uint8Array }): string {
  return new TextDecoder("utf-8", { fatal: false }).decode(input.bytes);
}
