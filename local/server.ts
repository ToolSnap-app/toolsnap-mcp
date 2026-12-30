// The companion's MCP server: JSON-RPC over lines.
// Online (the default) it is the single ToolSnap connector: the tools that
// read local files run here, everything else is forwarded to the remote
// server with the user's credentials (routing.ts decides which is which).
// Offline it lists and runs only the local tools and opens no connection.

import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { McpTool } from "../src/mcp/types.js";
import { pdfTextExtractTool } from "../src/tools/pdf-text-extract.js";
import { csvQueryTool } from "../src/tools/csv-query.js";
import { jsonQueryTool } from "../src/tools/json-query.js";
import { htmlToMarkdownTool } from "../src/tools/html-to-markdown.js";
import { htmlTableExtractTool } from "../src/tools/html-table-extract.js";
import { docTools } from "../src/tools/doc-tools.js";
import { pdfOcrTool, runPagePictures, runPdfOcr, type OcrCallDeps } from "./ocr/tool.js";
import { annotationsFor, titleFor } from "../src/tools/annotations.js";
import { PATH_SCHEMA_PROPERTY, PATH_TOOLS, scanHint, type InputEnv } from "../src/tools/input.js";
import { RootsGuard, makeReader, type AnnouncedRoot } from "./reader.js";
import { makeRegexRunner } from "./regex-runner.js";
import { newQuota, checkOutput, writeOutput } from "./output.js";
import { VERSION } from "./version.js";
import { decide, PAGES_TOOLS, type Decision } from "./routing.js";
import { EXCEL_PROPS, excelQuery, officeRefusal } from "./excel-query.js";
import { officeReader } from "./office.js";
import { documentPages, fitPages, sentLine, type PagesResult } from "./pages.js";
import type { Remote, RpcResponse } from "./remote.js";
import type { Payer } from "./payments.js";
import { MAX_CHARGE_META_KEY, readMaxCharge } from "../src/x402/max-charge.js";

/** Files loaded whole (JSON, HTML, text) stop here; CSV streams with no cap. */
export const LOCAL_FILE_BYTES = 50_000_000;
/** PDFs may be bigger. */
export const LOCAL_PDF_BYTES = 200_000_000;

// When the server cannot be reached for tools/list. A failure this fast is
// tried once more before answering, since some clients keep the first list
// they get; together these stay under the 5 s a silent server may take.
const FAST_FAILURE_MS = 1500;
const FAST_RETRY_AFTER_MS = 250;
const FAST_RETRY_LIMIT_MS = 2000;
// After a list without the server's tools: tried again in the background,
// waiting twice as long each time.
const RETRY_FIRST_MS = 1000;
const RETRY_MAX_MS = 300_000;

/**
 * The one text every client gets with the tools (a skill or a rules file may
 * not be there): how to read, how to search, and what these tools do not do.
 */
const HOW_TO =
  "Long document or folder: doc_outline, then doc_search, then doc_read, instead of loading it. " +
  "doc_search compares words, not meaning: use the words of the document, in its own language, and try others before saying something is not there; for every mention, mode \"term\". It reads Word and Excel too, but not PowerPoint, mail or images: files under not_read were left out, so read them another way or say so. " +
  "A PDF without text is a scan: read it with pdf_ocr. " +
  "csv_query filters and sorts the rows of a CSV or an Excel sheet but does not add up or join: for totals, use code if you can run it. " +
  "output_path writes a long result to a file in toolsnap-out/.";
const INSTRUCTIONS_OFFLINE = `ToolSnap local companion (offline). Reads files only inside the shared folders (--root, or your client's roots). ${HOW_TO}`;
const INSTRUCTIONS_ONLINE = `ToolSnap, with a local companion. Tools given a local path run on this machine, inside the shared folders (--root, or your client's roots); everything else runs on mcp.toolsnap.app. ${HOW_TO} More tools: tool_catalog, then use_tool.`;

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
  return [...FILE_TOOLS, ...docTools, pdfOcrTool];
}

function definition(t: McpTool, offline: boolean) {
  const props: Record<string, unknown> = { ...t.inputSchema.properties };
  if ((PATH_TOOLS as readonly string[]).includes(t.name)) {
    props.path = PATH_SCHEMA_PROPERTY;
    if (t.name === csvQueryTool.name) Object.assign(props, { path: { ...PATH_SCHEMA_PROPERTY, description: "Local CSV, or Excel workbook (.xlsx, .xlsm). Not with url or the inline argument." } }, EXCEL_PROPS);
    // Offline: a URL can only fail, so it is not advertised. Online it is
    // forwarded to the server, which fetches it.
    if (offline) {
      delete props.url;
      delete props.headers;
    }
  }
  // pdf_ocr describes its own output_path (a .pdf).
  if (t.name !== pdfOcrTool.name) Object.assign(props, OUTPUT_PROPS);
  const title = t.title ?? titleFor(t.name);
  const annotations = t.annotations ?? annotationsFor(t.name);
  return {
    name: t.name,
    ...(title ? { title } : {}),
    description: t.name === csvQueryTool.name ? `${t.description} With \`path\`, also the sheets of an Excel workbook (.xlsx, .xlsm).` : t.description,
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
  /** Online: the remote server. Absent offline. */
  remote?: Remote;
  /** Online: pays when the server asks and a wallet is configured. */
  payer?: Payer;
  /** How long a tool call waits for the client's roots (ms). */
  rootsWaitMs?: number;
  /** First wait before the server's tools are asked for again in the background (ms); it doubles up to 5 min. */
  retryFirstMs?: number;
}

const reply = (id: unknown, result: unknown) => JSON.stringify({ jsonrpc: "2.0", id, result });
const fail = (id: unknown, code: number, message: string) => JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } });
const text = (t: string, isError = false) => ({ content: [{ type: "text", text: t }], ...(isError ? { isError: true } : {}) });

type Outcome = { result: unknown } | { error: { code: number; message: string; data?: unknown } };
const ok = (r: unknown): Outcome => ({ result: r });

/** Path schema added to a remote tool that turns a local file into pages. */
const PAGES_PATH_PROPERTY = {
  type: "string",
  description: "Local file (pdf, docx, xlsx, html, md, txt) on this machine. The companion extracts its text here and sends only the text as pages; the file is not uploaded. Not with pages.",
} as const;

/** A remote tool as listed, with `path` added where the companion can turn it into pages. */
function remoteDefinition(t: Record<string, unknown>): Record<string, unknown> {
  if (!PAGES_TOOLS.includes(String(t.name))) return t;
  const schema = (t.inputSchema ?? { type: "object" }) as { properties?: Record<string, unknown>; required?: string[] };
  const required = (schema.required ?? []).filter((r) => r !== "pages");
  return { ...t, inputSchema: { ...schema, properties: { ...(schema.properties ?? {}), path: PAGES_PATH_PROPERTY }, required } };
}

/** The contract for a server that wants a newer companion (HALLAZGOS, fase 3). */
export function tooOld(resp: RpcResponse): string | null {
  for (const d of [resp.error?.data, resp.result?.structuredContent]) {
    const o = d as { code?: unknown; min_version?: unknown } | undefined;
    if (o && o.code === "client_too_old") {
      const min = typeof o.min_version === "string" ? o.min_version : "a newer version";
      return `This ToolSnap companion (v${VERSION}) is older than the server requires (v${min}). Update with: npx -y toolsnap@latest`;
    }
  }
  return null;
}

export function createServer(opts: ServerOptions) {
  const explicitRoots = opts.roots ?? [];
  const guard = new RootsGuard(explicitRoots, { cwd: opts.cwd ?? process.cwd(), allowHidden: opts.allowHidden, log: (m) => void process.stderr.write(`[toolsnap] ${m}\n`) });
  const reader = makeReader(guard);
  let regexPattern = "";
  const env: InputEnv = {
    localReader: reader,
    limits: { localFileBytes: LOCAL_FILE_BYTES, localPdfBytes: LOCAL_PDF_BYTES },
    regexRunner: () => makeRegexRunner(regexPattern),
    ocrTool: pdfOcrTool.name,
    office: officeReader,
  };
  const byName = new Map(localTools().map((t) => [t.name, t]));
  const quota = newQuota();
  const offline = opts.offline || !opts.remote;
  const defs = localTools().map((t) => definition(t, offline));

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
      void guard.roots().catch(() => {}); // settles where each one leads; the tools give the error
      resolveRoots?.();
    });
    opts.send(JSON.stringify({ jsonrpc: "2.0", id, method: "roots/list" }));
  }

  // Work on local files runs one at a time: the local tools, and the text
  // extraction of doc_find / doc_ask / doc_extract (review of PR #179,
  // decision 13), so memory stays bounded whatever the client sends at once.
  let lock: Promise<unknown> = Promise.resolve();
  function exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = lock.then(fn, fn);
    lock = run.catch(() => {});
    return run;
  }

  async function waitRoots(): Promise<void> {
    if (clientHasRoots && explicitRoots.length === 0) {
      await Promise.race([rootsReady, new Promise((r) => setTimeout(r, opts.rootsWaitMs ?? 3000))]);
    }
  }

  /** Calls still without an answer, so that notifications/cancelled can reach them. */
  const calls = new Map<unknown, { abort: AbortController; at: number }>();
  /** The same, whatever their ids: a client may repeat one. */
  const unanswered = new Set<AbortController>();

  async function callLocal(name: string, args: Record<string, unknown>, signal?: AbortSignal, receivedAt?: number): Promise<unknown> {
    const tool = byName.get(name);
    if (!tool) return text(`Tool not found: ${name}. This companion runs offline and only has: ${[...byName.keys()].join(", ")}.`, true);

    await waitRoots();
    const { output_path, overwrite, ...rest } = args;
    regexPattern = typeof rest.query === "string" ? rest.query : "";
    try {
      // No roots (none given, none announced, or all refused): every tool fails clearly.
      await guard.roots();
      if (name === pdfOcrTool.name) {
        const deps: OcrCallDeps = {
          reader,
          checkPdf: (target, ow) => checkOutput(guard, opts.outDir, target, ow, quota, [".pdf"]),
          writePdf: (target, data, ow) => writeOutput(guard, opts.outDir, target, data, ow, quota, [".pdf"]),
          signal,
          receivedAt,
        };
        if (args.page_images === true) return { content: await runPagePictures(args, deps) };
        return text(await runPdfOcr({ ...rest, ...(output_path !== undefined ? { output_path } : {}), ...(overwrite !== undefined ? { overwrite } : {}) }, deps));
      }
      let result: string;
      const file = (PATH_TOOLS as readonly string[]).includes(name) && typeof rest.path === "string" ? rest.path : "";
      const refusal = file ? officeRefusal(name, file) : null;
      if (name === csvQueryTool.name && /\.xls[xm]$/i.test(file)) {
        if (rest.url || rest.csv) throw new Error("Provide only one of `url`, `csv` or `path`.");
        result = await excelQuery(rest, env);
      } else if (refusal) throw new Error(refusal);
      else result = tool.runWithEnv ? await tool.runWithEnv(rest, env) : await tool.run(rest);
      if (typeof output_path === "string" && output_path) {
        return text(await writeOutput(guard, opts.outDir, output_path, result, overwrite === true, quota));
      }
      return text(result);
    } catch (err) {
      return text(err instanceof Error ? err.message : String(err), true);
    }
  }

  async function callRemote(d: Extract<Decision, { where: "remote" }>, signal?: AbortSignal): Promise<Outcome> {
    const remote = opts.remote!;
    let args = d.args;
    if (args.output_path !== undefined) {
      return ok(text(`output_path only works with the tools that run on this machine (${[...byName.keys()].join(", ")}); ${d.tool} runs on ToolSnap's server. Nothing was sent.`, true));
    }
    let sent: PagesResult | undefined;
    if (d.pagesFrom !== undefined) {
      try {
        const from = d.pagesFrom;
        const q = [args.about, args.question, args.query].find((v) => typeof v === "string") as string | undefined;
        sent = await exclusive(async () => {
          signal?.throwIfAborted();
          await waitRoots();
          await guard.roots();
          const doc = await documentPages(reader, from, env.limits as { localFileBytes: number; localPdfBytes: number });
          return fitPages(d.tool, doc, q, scanHint(env));
        });
      } catch (err) {
        return ok(text(err instanceof Error ? err.message : String(err), true));
      }
      const { path: _drop, ...restArgs } = args;
      args = { ...restArgs, pages: sent.pages };
    }
    // Cancelled while it waited for its turn or its text: it is not sent, so it is not charged.
    if (signal?.aborted) return ok(text(`${d.tool} was cancelled. Nothing was sent.`, true));
    // Each time the body is handed to fetch (a payment retry, a lost session) counts.
    let sends = 0;
    const onSent = () => void sends++;
    const send = (meta?: Record<string, unknown>) =>
      d.viaUseTool ? remote.callTool("use_tool", { name: d.tool, args }, meta, onSent, signal) : remote.callTool(d.tool, args, meta, onSent, signal);
    const line = () => (sent && sends > 0 ? sentLine(sent, sends) : null);
    const withLine = (t: string) => (line() ? `${t}\n${line()}` : t);
    let resp: RpcResponse;
    try {
      resp = opts.payer ? await opts.payer.call(send, d.tool, signal) : await send();
    } catch (err) {
      return ok(text(withLine(err instanceof Error ? err.message : String(err)), true));
    }
    const old = tooOld(resp);
    if (old) return ok(text(withLine(old), true));
    const l = line();
    if (resp.error) {
      return { error: l ? { ...resp.error, message: `${resp.error.message}\n${l}` } : resp.error };
    }
    const result = (resp.result ?? { content: [] }) as { content?: unknown[] };
    if (!l) return ok(result);
    return ok({ ...result, content: [...(Array.isArray(result.content) ? result.content : []), { type: "text", text: l }] });
  }

  async function callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal, receivedAt?: number): Promise<Outcome> {
    if (offline) return ok(await callLocal(name, args, signal, receivedAt));
    const d = decide(name, args);
    if (d.where === "error") return ok(text(d.message, true));
    if (d.where === "local") return ok(await callLocal(d.tool, d.args, signal, receivedAt));
    return callRemote(d, signal);
  }

  /** The server's tools; one more try if the first failed at once. */
  async function listRemote(): Promise<unknown[]> {
    const t0 = Date.now();
    try {
      return await opts.remote!.listTools();
    } catch (err) {
      if (Date.now() - t0 > FAST_FAILURE_MS) throw err;
      await sleep(FAST_RETRY_AFTER_MS);
      const limit = sleep(FAST_RETRY_LIMIT_MS, undefined, { ref: false }).then(() => {
        throw err;
      });
      return await Promise.race([opts.remote!.listTools(), limit]);
    }
  }

  /** The client's last list lacks the server's tools. */
  let partialList = false;
  let completing = false;

  /** Gets the missing tools in the background and tells the client to ask for the list again. Never keeps the process alive. */
  async function completeList(reason: string): Promise<void> {
    if (completing) return;
    completing = true;
    for (let wait = opts.retryFirstMs ?? RETRY_FIRST_MS; partialList; wait = Math.min(wait * 2, RETRY_MAX_MS)) {
      await sleep(wait, undefined, { ref: false });
      if (!partialList) break; // the client asked again meanwhile and got the whole list
      try {
        await opts.remote!.listTools();
      } catch (err) {
        const why = err instanceof Error ? err.message : String(err);
        if (why !== reason) process.stderr.write(`[toolsnap] ${why}. Still retrying.\n`);
        reason = why;
        continue;
      }
      if (!partialList) break;
      partialList = false;
      process.stderr.write("[toolsnap] ToolSnap answered: the client is told that the tool list changed.\n");
      opts.send(JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" }));
    }
    completing = false;
  }

  /** The joined list. A remote that does not answer within its startup limit leaves only the local tools, with a note, until it does. */
  async function listTools(): Promise<{ tools: unknown[]; _meta?: Record<string, unknown> }> {
    if (offline) return { tools: defs };
    let remoteTools: unknown[] = [];
    try {
      remoteTools = await listRemote();
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      const note = `${reason}. Only the tools that run on this machine are listed for now; the server is retried in the background and the full list is announced when it answers.`;
      process.stderr.write(`[toolsnap] ${note}\n`);
      partialList = true;
      void completeList(reason);
      return { tools: defs, _meta: { "toolsnap/note": note } };
    }
    partialList = false;
    const local = new Set(defs.map((t) => t.name));
    return { tools: [...defs, ...remoteTools.filter((t) => !local.has(String((t as { name?: unknown }).name))).map((t) => remoteDefinition(t as Record<string, unknown>))] };
  }

  /** True for a call that runs on this machine: those wait their turn, one at a time. */
  function isLocalCall(msg: Record<string, unknown>): boolean {
    if (msg.method !== "tools/call") return false;
    if (offline) return true;
    const params = (msg.params ?? {}) as Record<string, unknown>;
    const args = (params.arguments ?? {}) as Record<string, unknown>;
    return decide(typeof params.name === "string" ? params.name : "", args).where === "local";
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
      // A call waiting its turn is dropped, pdf_ocr is stopped, and a remote call not sent yet is not sent. One
      // already sent runs to its end (it may have been charged), but it is not paid if the server asks for it
      // now; in every case the client gets no answer.
      if (method === "notifications/cancelled") calls.get(params.requestId)?.abort.abort();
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
            // Offline the list never changes.
            capabilities: { tools: offline ? {} : { listChanged: true } },
            serverInfo: { name: "toolsnap", version: VERSION },
            instructions: offline ? INSTRUCTIONS_OFFLINE : INSTRUCTIONS_ONLINE,
          }),
        );
        return;
      }
      case "ping":
        opts.send(reply(id, {}));
        return;
      case "tools/list":
        opts.send(reply(id, await listTools()));
        return;
      case "tools/call": {
        const name = typeof params.name === "string" ? params.name : "";
        const args = (params.arguments ?? {}) as Record<string, unknown>;
        // The server's own per-call maximum, sent by the client: only `name`
        // and `arguments` are forwarded, so it is refused, never dropped.
        // Offline nothing can be charged, so there it changes nothing.
        if (!offline && readMaxCharge(msg).kind !== "absent") {
          opts.send(
            reply(id, {
              isError: true,
              content: [{ type: "text", text: `Not run: the companion does not take a maximum charge from its client (${MAX_CHARGE_META_KEY}). It holds each call to TOOLSNAP_MAX_PRICE_USDC and the session to TOOLSNAP_MAX_SESSION_USDC, set in its environment. Send the call without it. Nothing was sent.` }],
            }),
          );
          return;
        }
        const call = calls.get(id);
        const signal = call?.abort.signal;
        if (signal?.aborted) return;
        const out = await callTool(name, args, signal, call?.at);
        if (signal?.aborted) return;
        opts.send("error" in out ? JSON.stringify({ jsonrpc: "2.0", id, error: out.error }) : reply(id, out.result));
        return;
      }
      default:
        opts.send(fail(id, -32601, "Method not found"));
    }
  }

  let queue: Promise<void> = Promise.resolve();
  const inflight = new Set<Promise<void>>();
  const logErr = (err: unknown) => void process.stderr.write(`[toolsnap] ${err instanceof Error ? err.message : String(err)}\n`);
  return {
    guard,
    /**
     * Feed one input line; the promise settles when that message is handled.
     * Calls that run on this machine go one at a time. Everything else
     * (initialize, ping, tools/list, remote calls) runs at once, so a slow
     * or silent server never holds up a local tool.
     */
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
      const call = msg.method === "tools/call" && msg.id !== undefined ? { abort: new AbortController(), at: performance.now() } : null;
      if (call) {
        calls.set(msg.id, call);
        unanswered.add(call.abort);
      }
      const answered = () => {
        if (!call) return;
        unanswered.delete(call.abort);
        if (calls.get(msg.id) === call) calls.delete(msg.id);
      };
      if (isLocalCall(msg)) {
        queue = exclusive(() => handle(msg)).catch(logErr).finally(answered);
        return queue;
      }
      const p: Promise<void> = handle(msg)
        .catch(logErr)
        .finally(() => (answered(), inflight.delete(p)));
      inflight.add(p);
      return p;
    },
    /** Nobody reads the answers any more: as if the client had cancelled every call. */
    cancelAll(): void {
      for (const abort of unanswered) abort.abort();
    },
    /**
     * The client closed its input: settles when every call has ended. They run
     * to their end (`printf ... | toolsnap` depends on it), except those that
     * wait for a person to give the wallet's key (Payer.inputClosed).
     */
    end: async () => {
      opts.payer?.inputClosed();
      while (inflight.size) await Promise.all([...inflight]);
      await queue;
      await lock;
    },
  };
}
