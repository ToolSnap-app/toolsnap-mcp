// The companion's MCP server: JSON-RPC over lines, offline only for now.
// It lists and runs only the tools that run on the user's machine: the five
// file tools (now with `path`) and doc_outline / doc_search / doc_read.

import { fileURLToPath } from "node:url";
import type { McpTool } from "../src/mcp/types.js";
import { pdfTextExtractTool } from "../src/tools/pdf-text-extract.js";
import { csvQueryTool } from "../src/tools/csv-query.js";
import { jsonQueryTool } from "../src/tools/json-query.js";
import { htmlToMarkdownTool } from "../src/tools/html-to-markdown.js";
import { htmlTableExtractTool } from "../src/tools/html-table-extract.js";
import { docTools } from "../src/tools/doc-tools.js";
import { annotationsFor, titleFor } from "../src/tools/annotations.js";
import { PATH_SCHEMA_PROPERTY, PATH_TOOLS, type InputEnv } from "../src/tools/input.js";
import { RootsGuard, makeReader, type AnnouncedRoot } from "./reader.js";
import { makeRegexRunner } from "./regex-runner.js";
import { newQuota, writeOutput } from "./output.js";
import { VERSION } from "./version.js";

/** Files loaded whole (JSON, HTML, text) stop here; CSV streams with no cap. */
export const LOCAL_FILE_BYTES = 50_000_000;
/** PDFs may be bigger. */
export const LOCAL_PDF_BYTES = 200_000_000;

const FILE_TOOLS: McpTool[] = [pdfTextExtractTool, csvQueryTool, jsonQueryTool, htmlToMarkdownTool, htmlTableExtractTool];

const OUTPUT_PROPS = {
  output_path: {
    type: "string",
    description:
      'Write the result to this file in the companion\'s output folder (toolsnap-out/ in the first shared folder) and return only a receipt (path, bytes, sha256, first lines). Relative name such as "results/rows.csv": ASCII letters, digits, . _ - only; .md .txt .csv .tsv .json .jsonl.',
  },
  overwrite: { type: "boolean", description: "With output_path: replace an existing file in the output folder. Default false." },
} as const;

export interface LocalTool {
  name: string;
  tool: McpTool;
}

/** Tools that run locally, in listing order. Decided here, not by the model. */
export function localTools(): McpTool[] {
  return [...FILE_TOOLS, ...docTools];
}

function definition(t: McpTool) {
  const props: Record<string, unknown> = { ...t.inputSchema.properties };
  if ((PATH_TOOLS as readonly string[]).includes(t.name)) {
    props.path = PATH_SCHEMA_PROPERTY;
    // Offline: a URL can only fail, so it is not advertised.
    delete props.url;
    delete props.headers;
  }
  Object.assign(props, OUTPUT_PROPS);
  const title = t.title ?? titleFor(t.name);
  const annotations = t.annotations ?? annotationsFor(t.name);
  return {
    name: t.name,
    ...(title ? { title } : {}),
    description: t.description,
    inputSchema: { ...t.inputSchema, properties: props },
    ...(annotations ? { annotations } : {}),
  };
}

export interface ServerOptions {
  send(line: string): void;
  /** --root values. When given, the client's roots are ignored. */
  roots?: string[];
  /** --allow-hidden: read hidden files and key files too. */
  allowHidden?: boolean;
  /** --out-dir: where output_path writes (inside a root). Default toolsnap-out/ in the first root. */
  outDir?: string;
  cwd?: string;
  offline: boolean;
  /** How long a tool call waits for the client's roots (ms). */
  rootsWaitMs?: number;
}

const reply = (id: unknown, result: unknown) => JSON.stringify({ jsonrpc: "2.0", id, result });
const fail = (id: unknown, code: number, message: string) => JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } });
const text = (t: string, isError = false) => ({ content: [{ type: "text", text: t }], ...(isError ? { isError: true } : {}) });

export function createServer(opts: ServerOptions) {
  const explicitRoots = opts.roots ?? [];
  const guard = new RootsGuard(explicitRoots, { cwd: opts.cwd ?? process.cwd(), allowHidden: opts.allowHidden });
  const reader = makeReader(guard);
  let regexPattern = "";
  const env: InputEnv = {
    localReader: reader,
    limits: { localFileBytes: LOCAL_FILE_BYTES, localPdfBytes: LOCAL_PDF_BYTES },
    regexRunner: () => makeRegexRunner(regexPattern),
  };
  const byName = new Map(localTools().map((t) => [t.name, t]));
  const quota = newQuota();
  const defs = localTools().map(definition);

  let clientHasRoots = false;
  let rootsReady: Promise<void> = Promise.resolve();
  let resolveRoots: (() => void) | null = null;
  const pending = new Map<string | number, (msg: Record<string, unknown>) => void>();
  let nextId = 1;

  function requestRoots(): void {
    const id = `roots-${nextId++}`;
    rootsReady = new Promise<void>((resolve) => {
      resolveRoots = resolve;
    });
    pending.set(id, (msg) => {
      const list = (msg.result as { roots?: { uri?: unknown }[] } | undefined)?.roots ?? [];
      const dirs: AnnouncedRoot[] = [];
      for (const r of Array.isArray(list) ? list : []) {
        const uri = typeof r?.uri === "string" ? r.uri : String(r?.uri);
        if (!uri.startsWith("file:")) {
          dirs.push({ uri, reason: "not a local file: URI" });
          continue;
        }
        try {
          dirs.push({ uri, path: fileURLToPath(uri) });
        } catch {
          dirs.push({ uri, reason: "not a local file path" });
        }
      }
      guard.setAnnounced(dirs);
      resolveRoots?.();
    });
    opts.send(JSON.stringify({ jsonrpc: "2.0", id, method: "roots/list" }));
  }

  async function callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    const tool = byName.get(name);
    if (!tool) return text(`Tool not found: ${name}. This companion runs offline and only has: ${[...byName.keys()].join(", ")}.`, true);

    if (clientHasRoots && explicitRoots.length === 0) {
      await Promise.race([rootsReady, new Promise((r) => setTimeout(r, opts.rootsWaitMs ?? 3000))]);
    }
    const { output_path, overwrite, ...rest } = args;
    regexPattern = typeof rest.query === "string" ? rest.query : "";
    try {
      // No roots (none given, none announced, or all refused): every tool fails clearly.
      await guard.roots();
      const result = tool.runWithEnv ? await tool.runWithEnv(rest, env) : await tool.run(rest);
      if (typeof output_path === "string" && output_path) {
        return text(await writeOutput(guard, opts.outDir, output_path, result, overwrite === true, quota));
      }
      return text(result);
    } catch (err) {
      return text(err instanceof Error ? err.message : String(err), true);
    }
  }

  async function handle(msg: Record<string, unknown>): Promise<void> {
    const id = msg.id;
    const method = msg.method as string;
    const params = (msg.params ?? {}) as Record<string, unknown>;
    if (id === undefined) {
      // With --root the client's roots are ignored, so they are not even asked for.
      const wantRoots = clientHasRoots && explicitRoots.length === 0;
      if (method === "notifications/initialized" && wantRoots) requestRoots();
      if (method === "notifications/roots/list_changed" && wantRoots) requestRoots();
      return;
    }
    switch (method) {
      case "initialize": {
        const caps = (params.capabilities ?? {}) as Record<string, unknown>;
        clientHasRoots = !!caps.roots;
        const version = typeof params.protocolVersion === "string" && params.protocolVersion ? params.protocolVersion : "2025-06-18";
        opts.send(
          reply(id, {
            protocolVersion: version,
            capabilities: { tools: {} },
            serverInfo: { name: "toolsnap", version: VERSION },
            instructions:
              "ToolSnap local companion (offline). Reads files only inside the shared folders (--root, or your client's roots). Use doc_outline, then doc_search, then doc_read on large documents instead of loading them; pass output_path to write a result to a file in toolsnap-out/.",
          }),
        );
        return;
      }
      case "ping":
        opts.send(reply(id, {}));
        return;
      case "tools/list":
        opts.send(reply(id, { tools: defs }));
        return;
      case "tools/call": {
        const name = typeof params.name === "string" ? params.name : "";
        const args = (params.arguments ?? {}) as Record<string, unknown>;
        opts.send(reply(id, await callTool(name, args)));
        return;
      }
      default:
        opts.send(fail(id, -32601, "Method not found"));
    }
  }

  let queue: Promise<void> = Promise.resolve();
  return {
    guard,
    /** Feed one input line. Requests run one at a time; responses to our own requests run at once. */
    receive(line: string): Promise<void> {
      const body = line.trim();
      if (!body) return queue;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(body);
      } catch {
        opts.send(fail(null, -32700, "Parse error"));
        return queue;
      }
      if (msg.method === undefined && msg.id !== undefined) {
        const cb = pending.get(msg.id as string | number);
        if (cb) {
          pending.delete(msg.id as string | number);
          cb(msg);
        }
        return queue;
      }
      queue = queue.then(() => handle(msg)).catch((err) => {
        process.stderr.write(`[toolsnap] ${err instanceof Error ? err.message : String(err)}\n`);
      });
      return queue;
    },
    idle: () => queue,
  };
}
