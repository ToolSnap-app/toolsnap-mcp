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
    // No inner name, or a nested use_tool: the server gives its own error.
    if (!inner || inner === "use_tool") return { where: "remote", tool: name, args, viaUseTool: false };
    const d = decideOne(inner, innerArgs);
    if (d.where === "remote") return { ...d, viaUseTool: true };
    return d;
  }
  return decideOne(name, args);
}

function decideOne(name: string, args: Record<string, unknown>): Decision {
  const rule = ROUTES[name];
  switch (rule) {
    case "local":
      return { where: "local", tool: name, args };
    case "local-unless-url":
      if (has(args.url) && !has(args.path)) return { where: "remote", tool: name, args, viaUseTool: false };
      return { where: "local", tool: name, args };
    case "remote-pages":
      if (has(args.path)) {
        if (args.pages !== undefined) return { where: "error", message: `${name}: pass either path or pages, not both.` };
        return { where: "remote", tool: name, args, viaUseTool: false, pagesFrom: args.path as string };
      }
      return { where: "remote", tool: name, args, viaUseTool: false };
    default:
      if (args.path !== undefined) return { where: "error", message: refusePath(name) };
      return { where: "remote", tool: name, args, viaUseTool: false };
  }
}

function refusePath(name: string): string {
  if (name === "csv_query_xl") return "csv_query_xl reads a URL on ToolSnap's server. For a local file use csv_query with path: it runs on this machine with no size cap.";
  if (name === "json_query_xl") return "json_query_xl reads a URL on ToolSnap's server. For a local file use json_query with path: it runs on this machine.";
  return `${name} runs on ToolSnap's server and needs the file itself: pass a URL. Sending local files to it is not supported yet, so nothing was sent.`;
}
