/**
 * Fase 1 of ToolSnap local, PR B: the five file tools read their data through
 * loadInput (src/tools/input.ts) and take their size caps from env.limits.
 *
 * 1. Byte-for-byte: 10 fixed inputs (each tool once by URL, once inline) plus
 *    their argument errors give exactly the output recorded in
 *    test/fixtures/load-input-golden.json, which was written from the code
 *    BEFORE loadInput existed (commit 20c4bb1):
 *      npx tsx test/load-input.ts --write-golden
 * 2. `path` with a fake localReader reads the file; without one it fails with
 *    the local-file error plus the companion line.
 * 3. env.limits overrides the default caps.
 *
 * Run: npx tsx test/load-input.ts
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { callTool } from "../src/tools/index.js";
import type { Env } from "../src/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const GOLDEN = join(here, "fixtures/load-input-golden.json");
const PDF = readFileSync(join(here, "fixtures/pdf/custom-encoding.pdf"));

const CSV = "name,city,n\nAna,Bilbao,3\nLuis,Madrid,7\nMarta,Bilbao,11\n";
const JSON_DOC = JSON.stringify({ items: [{ name: "a", price: 4 }, { name: "b", price: 12 }] });
const HTML_PAGE = `<html><body><nav>Menu</nav><h1>Tariffs</h1><p>See <a href="https://example.com/t">the table</a>.</p>
<table><tr><th>Plan</th><th>Price</th></tr><tr><td>Basic</td><td>4</td></tr><tr><td>Pro</td><td>12</td></tr></table></body></html>`;

const env = {} as Env;

type Case = { name: string; tool: string; args: Record<string, unknown>; serve?: { body: Uint8Array | string; type: string } };

const CASES: Case[] = [
  { name: "pdf url", tool: "pdf_text_extract", args: { url: "https://example.com/a.pdf" }, serve: { body: PDF, type: "application/pdf" } },
  { name: "pdf inline", tool: "pdf_text_extract", args: { data: PDF.toString("base64"), pages: "2" } },
  { name: "csv url", tool: "csv_query", args: { url: "https://example.com/a.csv", filter: "city = Bilbao" }, serve: { body: CSV, type: "text/csv" } },
  { name: "csv inline", tool: "csv_query", args: { csv: CSV, select: "name,n", sort_by: "n", sort_dir: "desc", format: "csv" } },
  { name: "json url", tool: "json_query", args: { url: "https://example.com/a.json", query: "$.items[?(@.price > 5)].name" }, serve: { body: JSON_DOC, type: "application/json" } },
  { name: "json inline", tool: "json_query", args: { json: JSON_DOC, query: "$.items[*]" } },
  { name: "markdown url", tool: "html_to_markdown", args: { url: "https://example.com/p" }, serve: { body: HTML_PAGE, type: "text/html" } },
  { name: "markdown inline", tool: "html_to_markdown", args: { html: HTML_PAGE, maxChars: 30 } },
  { name: "table url", tool: "html_table_extract", args: { url: "https://example.com/p" }, serve: { body: HTML_PAGE, type: "text/html" } },
  { name: "table inline", tool: "html_table_extract", args: { html: HTML_PAGE, table_index: 0, format: "csv" } },
  // Argument errors must not change either.
  ...["pdf_text_extract", "csv_query", "json_query", "html_to_markdown", "html_table_extract"].flatMap((tool) => [
    { name: `${tool} no input`, tool, args: tool === "json_query" ? { query: "$" } : {} },
    { name: `${tool} local path in url`, tool, args: { url: "~/Downloads/file", ...(tool === "json_query" ? { query: "$" } : {}) } },
  ]),
  { name: "csv_query_xl inline refused", tool: "csv_query_xl", args: { csv: CSV } },
  { name: "json_query_xl no url", tool: "json_query_xl", args: { query: "$" } },
];

async function run(c: Case): Promise<string> {
  const real = globalThis.fetch;
  if (c.serve) {
    const s = c.serve;
    globalThis.fetch = (async () =>
      new Response(typeof s.body === "string" ? s.body : new Uint8Array(s.body), { status: 200, headers: { "content-type": s.type } })) as typeof fetch;
  }
  try {
    return "OK " + (await callTool(c.tool, c.args, env));
  } catch (e) {
    return "ERR " + (e instanceof Error ? e.message : String(e));
  } finally {
    globalThis.fetch = real;
  }
}

let passed = 0;
let failed = 0;
function assert(name: string, cond: boolean, detail = ""): void {
  if (cond) {
    console.log(`  ✓  ${name}`);
    passed++;
  } else {
    console.log(`  ✗  ${name}${detail ? ` — ${detail}` : ""}`);
    failed++;
  }
}

async function main() {
  if (process.argv.includes("--write-golden")) {
    const out: Record<string, string> = {};
    for (const c of CASES) out[c.name] = await run(c);
    writeFileSync(GOLDEN, JSON.stringify(out, null, 2) + "\n");
    console.log(`wrote ${Object.keys(out).length} outputs to ${GOLDEN}`);
    return;
  }

  console.log("\n[1] same output as before loadInput, byte for byte");
  const golden = JSON.parse(readFileSync(GOLDEN, "utf8")) as Record<string, string>;
  for (const c of CASES) {
    const got = await run(c);
    assert(c.name, got === golden[c.name], `\n     expected ${JSON.stringify(golden[c.name])}\n     got      ${JSON.stringify(got)}`);
  }
  assert("golden covers every case", Object.keys(golden).length === CASES.length);

  // Remaining sections need the new module; loaded lazily so --write-golden
  // can run on the code from before it existed.
  const { localPathError, LOCAL_COMPANION_LINE, DEFAULT_LIMITS, limitsOf } = await import("../src/tools/input.js");

  console.log("\n[2] path with and without a localReader");
  const files: Record<string, Uint8Array> = {
    "/data/a.csv": new TextEncoder().encode(CSV),
    "/data/a.json": new TextEncoder().encode(JSON_DOC),
    "/data/a.html": new TextEncoder().encode(HTML_PAGE),
    "/data/a.pdf": new Uint8Array(PDF),
  };
  const reads: { path: string; maxBytes: number }[] = [];
  const localEnv = {
    localReader: {
      async read(path: string, opts: { maxBytes: number }) {
        reads.push({ path, maxBytes: opts.maxBytes });
        const f = files[path];
        if (!f) throw new Error(`ENOENT: ${path}`);
        if (f.byteLength > opts.maxBytes) throw new Error(`File too large: ${f.byteLength} bytes (max ${opts.maxBytes}).`);
        return f;
      },
    },
  } as unknown as Env;

  const byPath = async (tool: string, args: Record<string, unknown>, e: Env) => {
    try {
      return "OK " + (await callTool(tool, args, e));
    } catch (err) {
      return "ERR " + (err instanceof Error ? err.message : String(err));
    }
  };

  // Each tool by path must equal the same tool with the content inline.
  const pairs: [string, Record<string, unknown>, Record<string, unknown>][] = [
    ["pdf_text_extract", { path: "/data/a.pdf", pages: "2" }, { data: PDF.toString("base64"), pages: "2" }],
    ["csv_query", { path: "/data/a.csv", filter: "city = Bilbao" }, { csv: CSV, filter: "city = Bilbao" }],
    ["json_query", { path: "/data/a.json", query: "$.items[*]" }, { json: JSON_DOC, query: "$.items[*]" }],
    ["html_to_markdown", { path: "/data/a.html" }, { html: HTML_PAGE }],
    ["html_table_extract", { path: "/data/a.html", table_index: 0, format: "csv" }, { html: HTML_PAGE, table_index: 0, format: "csv" }],
  ];
  for (const [tool, pathArgs, inlineArgs] of pairs) {
    const viaPath = await byPath(tool, pathArgs, localEnv);
    const inline = await byPath(tool, inlineArgs, env);
    assert(`${tool}: path == inline`, viaPath === inline && viaPath.startsWith("OK"), `path ${JSON.stringify(viaPath.slice(0, 120))} vs inline ${JSON.stringify(inline.slice(0, 120))}`);
  }
  assert("reader got the default local cap", reads.every((r) => r.maxBytes === DEFAULT_LIMITS.localFileBytes), JSON.stringify(reads));

  for (const [tool] of pairs) {
    const args = tool === "json_query" ? { path: "/data/a.json", query: "$" } : { path: "/data/a.x" };
    const r = await byPath(tool, args, env);
    assert(`${tool}: path without a reader → local-file error + companion line`, r === "ERR " + localPathError().message, r);
  }
  assert("the companion line is the last line", localPathError().message.endsWith("\n" + LOCAL_COMPANION_LINE));

  const both = await byPath("csv_query", { path: "/data/a.csv", csv: CSV }, localEnv);
  assert("path + inline with a reader → one-of error", both === "ERR Provide only one of `url`, `csv` or `path`.", both);
  const missing = await byPath("csv_query", { path: "/data/none.csv" }, localEnv);
  assert("reader errors surface", missing === "ERR ENOENT: /data/none.csv", missing);
  const xl = await byPath("csv_query_xl", { path: "/data/a.csv" }, localEnv);
  assert("_xl tiers stay URL-only (path ignored → url required)", xl === "ERR `url` is required.", xl);

  console.log("\n[3] env.limits");
  assert("defaults when env has none", limitsOf({}) === DEFAULT_LIMITS);
  const tight = { limits: { pdfInlineBytes: 100 } } as unknown as Env;
  const r = await byPath("pdf_text_extract", { data: PDF.toString("base64") }, tight);
  assert("pdfInlineBytes override applies", /max 100 for inline data/.test(r), r);
  const csvTight = { limits: { csvUrlBytes: 10 } } as unknown as Env;
  const real = globalThis.fetch;
  globalThis.fetch = (async () => new Response(CSV, { status: 200 })) as typeof fetch;
  const rc = await byPath("csv_query", { url: "https://example.com/a.csv" }, csvTight);
  globalThis.fetch = real;
  assert("csvUrlBytes override applies", /exceeded 10 bytes/.test(rc), rc);
  const smallLocal = { ...localEnv, limits: { localFileBytes: 50 } } as unknown as Env;
  const rl = await byPath("csv_query", { path: "/data/a.csv" }, smallLocal);
  assert("localFileBytes reaches the reader", /max 50/.test(rl), rl);

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main();
