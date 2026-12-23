// Where each tool runs (decision 6): a table in code, one row per tool, not
// the model's choice. Tools without a row go to the remote server as they
// are. use_tool is resolved through the same table, with its inner tool.

/** How a tool is routed. */
export type Rule =
  /** File tool: `path` or the inline argument run here; `url` goes to the server (it fetches, behind its SSRF guard, without your IP). */
  | "local-unless-url"
  /** Always here (reads local documents). */
  | "local"
  /** Server tool that reads a document: a `path` is turned into `pages` text here (decision 7). */
  | "remote-pages"
  /** Server tool that needs the file itself: a `path` is refused (upload comes later). */
  | "remote-url-only"
  /** Resolve with the inner tool's row. */
  | "use_tool";

export const ROUTES: Readonly<Record<string, Rule>> = Object.freeze({
  pdf_text_extract: "local-unless-url",
  csv_query: "local-unless-url",
  json_query: "local-unless-url",
  html_to_markdown: "local-unless-url",
  html_table_extract: "local-unless-url",
  doc_outline: "local",
  doc_search: "local",
  doc_read: "local",
  pdf_ocr: "local",
  doc_find: "remote-pages",
  doc_ask: "remote-pages",
  doc_extract: "remote-pages",
  csv_query_xl: "remote-url-only",
  json_query_xl: "remote-url-only",
  remove_background: "remote-url-only",
  image_upscale: "remote-url-only",
  audio_transcribe: "remote-url-only",
  video_generate: "remote-url-only",
  use_tool: "use_tool",
});

/** Tools whose path is turned into text before leaving the machine. */
export const PAGES_TOOLS = Object.keys(ROUTES).filter((k) => ROUTES[k] === "remote-pages");

export type Decision =
  | { where: "local"; tool: string; args: Record<string, unknown> }
  /** `viaUseTool`: send as use_tool(name=tool, args). `pagesFrom`: build pages from this path first. */
  | { where: "remote"; tool: string; args: Record<string, unknown>; viaUseTool: boolean; pagesFrom?: string }
  | { where: "error"; message: string };

const has = (v: unknown) => typeof v === "string" && v.length > 0;

export function decide(name: string, args: Record<string, unknown>): Decision {
  if (ROUTES[name] === "use_tool") {
    const inner = typeof args.name === "string" ? args.name.trim() : "";
    const innerArgs = args.args && typeof args.args === "object" && !Array.isArray(args.args) ? (args.args as Record<string, unknown>) : {};
    if (inner === "use_tool") return { where: "error", message: "use_tool cannot call use_tool. Call the tool you want directly, or with one use_tool. Nothing was sent." };
    // No inner name: the server gives its own error.
    if (!inner) return remote(name, args, false);
    const d = decideOne(inner, innerArgs);
    if (d.where === "remote") return { ...d, viaUseTool: true };
    return d;
  }
  return decideOne(name, args);
}

/** A string that names a file on this machine. */
const LOCAL_SHAPE = /^(\/|~|\.\.?[\\/]|[A-Za-z]:[\\/]|\\\\)/;
/** Keys whose value is checked for a local path: any name containing path, file or dir (plurals too), and src. */
const isPathKey = (k: string) => /path|file|dir/i.test(k) || k.toLowerCase() === "src";

/**
 * Decision 8 of the review of PR #179: a local path never travels to the
 * server inside the arguments. Anywhere in them, at any depth (arrays too):
 * a file: URL, or a value shaped like a local path under a key whose name
 * contains path, file or dir (filePath, filename, files, outDir…) or is src
 * (decision 14 of the second pass).
 * Returns the offending key path, or null.
 */
export function localReference(v: unknown, at = "arguments", key = ""): string | null {
  if (typeof v === "string") {
    const t = v.trim();
    if (/^file:/i.test(t)) return at;
    if (isPathKey(key) && LOCAL_SHAPE.test(t)) return at;
    return null;
  }
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) {
      const r = localReference(v[i], `${at}[${i}]`, key);
      if (r) return r;
    }
    return null;
  }
  if (v && typeof v === "object") {
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      const r = localReference(x, `${at}.${k}`, k);
      if (r) return r;
    }
  }
  return null;
}

/** A remote decision, unless the arguments carry a local path (then an error, nothing sent). */
function remote(tool: string, args: Record<string, unknown>, viaUseTool: boolean, pagesFrom?: string): Decision {
  const { path: _consumed, ...rest } = args;
  const bad = localReference(pagesFrom !== undefined ? rest : args);
  if (bad) {
    return { where: "error", message: `${tool}: ${bad} looks like a path or file: URL on this machine, and local paths are never sent to ToolSnap's server. Pass a public URL, or use a tool that runs here. Nothing was sent.` };
  }
  return { where: "remote", tool, args, viaUseTool, ...(pagesFrom !== undefined ? { pagesFrom } : {}) };
}

function decideOne(name: string, args: Record<string, unknown>): Decision {
  const rule = ROUTES[name];
  switch (rule) {
    case "local":
      return { where: "local", tool: name, args };
    case "local-unless-url":
      if (has(args.url) && !has(args.path)) return remote(name, args, false);
      return { where: "local", tool: name, args };
    case "remote-pages":
      if (has(args.path)) {
        if (args.pages !== undefined) return { where: "error", message: `${name}: pass either path or pages, not both.` };
        return remote(name, args, false, args.path as string);
      }
      return remote(name, args, false);
    default:
      if (args.path !== undefined) return { where: "error", message: refusePath(name) };
      return remote(name, args, false);
  }
}

function refusePath(name: string): string {
  if (name === "csv_query_xl") return "csv_query_xl reads a URL on ToolSnap's server. For a local file use csv_query with path: it runs on this machine with no size cap.";
  if (name === "json_query_xl") return "json_query_xl reads a URL on ToolSnap's server. For a local file use json_query with path: it runs on this machine.";
  return `${name} runs on ToolSnap's server and needs the file itself: pass a URL. Sending local files to it is not supported yet, so nothing was sent.`;
}
