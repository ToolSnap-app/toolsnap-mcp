/**
 * Fase 4 — local evaluation of doc_find, doc_ask and doc_extract against a
 * running `wrangler dev`, with the development keys. NOT run in CI (CI runs
 * only test/*.ts): it calls real, paid APIs.
 *
 * The set is the one of fase 0 (spike/eval, answers written before any run):
 * 30 doc_find questions and 20 doc_ask questions on two public PDFs (Apple
 * Developer Program License Agreement, Fed Financial Stability Report Nov
 * 2024), 10 invented invoices and product pages for doc_extract.
 *
 * Each PDF is downloaded ONCE (sha256 checked), split into pages with the
 * server's own extractor, and sent as `pages` — the path the local companion
 * uses. Two extra calls go by `url` to check that path end to end.
 *
 * Paid calls go through the admin bypass with a throwaway local key.
 *
 *   1. env file outside the repo (never commit keys), e.g.:
 *        AI_TOOLS_ENABLED=true
 *        ADMIN_API_KEY=<random, local only>
 *        ANTHROPIC_API_KEY=<dev key>
 *        TYPESAFE_API_KEY=<dev key>
 *      (add AI_FIND_JUDGE=haiku to evaluate the Haiku judge instead of Jev)
 *   2. the spend tables in the LOCAL D1 (without them the AI tools fail closed):
 *        npx wrangler d1 execute toolsnap-prepaid --local --persist-to <state> --file migrations/0021_ai_spend.sql
 *      then: npx wrangler dev test/ai-eval/worker-entry.ts --env-file <that file> --persist-to <state> --port 8787 > dev.log
 *   3. EVAL_ADMIN_KEY=<same random> EVAL_DEV_LOG=dev.log EVAL_CACHE=<dir> npx tsx test/ai-eval/run.ts
 *
 * Output: summary on stdout and the full rows in $EVAL_CACHE/ai-eval-results.json.
 * Cost per call comes from the server's own `ai_usage` log lines (counts and
 * cost only, no content).
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { extractPDFPages } from "../../src/tools/pdf-text-extract.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const BASE = process.env.EVAL_BASE ?? "http://localhost:8787";
const ADMIN = process.env.EVAL_ADMIN_KEY ?? "";
const CACHE = process.env.EVAL_CACHE ?? path.join(here, ".cache");
const DEV_LOG = process.env.EVAL_DEV_LOG ?? "";
const LIMIT = Number(process.env.EVAL_LIMIT ?? 999);
/** ai_usage lines already in the dev log from earlier runs (not this one). */
const USAGE_SKIP = Number(process.env.EVAL_USAGE_SKIP ?? 0);
if (!ADMIN) throw new Error("EVAL_ADMIN_KEY is required (the ADMIN_API_KEY given to wrangler dev).");

const manifest = JSON.parse(readFileSync(path.join(here, "manifest.json"), "utf8")) as Record<string, { url: string; sha256: string; pages: number }>;
const gold = JSON.parse(readFileSync(path.join(here, "gold.json"), "utf8"));
const ext = JSON.parse(readFileSync(path.join(here, "extract.json"), "utf8"));

async function pdfPages(doc: string): Promise<{ page: number; text: string }[]> {
  mkdirSync(CACHE, { recursive: true });
  const file = path.join(CACHE, `${doc}.pdf`);
  if (!existsSync(file)) {
    const r = await fetch(manifest[doc].url, { headers: { "User-Agent": "ToolSnap-eval/1.0" } });
    if (!r.ok) throw new Error(`download ${doc}: HTTP ${r.status}`);
    writeFileSync(file, Buffer.from(await r.arrayBuffer()));
  }
  const bytes = readFileSync(file);
  const sha = createHash("sha256").update(bytes).digest("hex");
  if (sha !== manifest[doc].sha256) console.warn(`  warning: ${doc} sha256 differs from fase 0 (${sha.slice(0, 12)}…)`);
  const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  const { pages } = await extractPDFPages(buf);
  return pages.map((text, i) => ({ page: i + 1, text })).filter((p) => p.text.trim().length > 0);
}

let rpcId = 0;
async function call(name: string, args: Record<string, unknown>): Promise<{ ok: boolean; out: any; text: string; ms: number }> {
  const t0 = Date.now();
  const res = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "x-admin-key": ADMIN, "x-toolsnap-internal": "1" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
  });
  const body = (await res.json()) as any;
  const text = String(body.result?.content?.[0]?.text ?? body.error?.message ?? "");
  let out: any = null;
  try {
    out = JSON.parse(text);
  } catch {
    /* error text */
  }
  return { ok: !body.result?.isError && !body.error && out !== null, out, text, ms: Date.now() - t0 };
}

// --- doc_extract: fase 0 JSON Schemas -> the tool's flat schema ---------------
function flatSchema(js: any): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries<any>(js.properties)) {
    const t = v.type === "integer" ? "number" : v.type === "array" ? "string" : v.type;
    const d = v.type === "array" ? "all options, comma-separated" : v.description;
    out[k] = d ? { type: t, description: d } : t;
  }
  return out;
}
const norm = (s: unknown) => String(s).normalize("NFC").toLowerCase().replace(/\s+/g, " ").trim();
function fieldOk(id: string, k: string, got: unknown, want: unknown): boolean {
  const alt = ext.accept_alt?.[id]?.[k];
  if (alt) return alt.map(norm).includes(norm(got));
  if (typeof want === "number") return typeof got === "number" && Math.abs(got - want) < 0.011;
  if (typeof want === "boolean") return got === want;
  if (Array.isArray(want)) {
    // Lists come back as one comma-separated string (the tool has no array type).
    const items = typeof got === "string" ? got.split(/\s*[,;]\s*/).filter(Boolean) : [];
    return items.length === want.length && want.every((w) => items.map(norm).includes(norm(w)));
  }
  return norm(got) === norm(want);
}

const pct = (a: number, b: number) => (b ? +((100 * a) / b).toFixed(1) : 0);

async function main() {
  const pages: Record<string, { page: number; text: string }[]> = {};
  for (const doc of Object.keys(manifest)) {
    pages[doc] = await pdfPages(doc);
    console.log(`${doc}: ${pages[doc].length} pages with text`);
  }

  const findRows: any[] = [];
  for (const f of gold.find.slice(0, LIMIT)) {
    const r = await call("doc_find", { pages: pages[f.doc], about: f.q, k: 3 });
    const got: number[] = r.ok ? r.out.results.map((x: any) => x.page) : [];
    findRows.push({ id: f.id, doc: f.doc, gold: f.pages, got, at1: f.pages.includes(got[0]), at3: got.slice(0, 3).some((p) => f.pages.includes(p)), ok: r.ok, ms: r.ms, err: r.ok ? undefined : r.text.slice(0, 200) });
    console.log(`find ${f.id} @1=${findRows.at(-1).at1} @3=${findRows.at(-1).at3} ${r.ms}ms${r.ok ? "" : " ERR " + r.text.slice(0, 120)}`);
  }

  const askRows: any[] = [];
  for (const a of gold.ask.slice(0, LIMIT)) {
    const r = await call("doc_ask", { pages: pages[a.doc], question: a.q });
    const answer: string = r.ok ? String(r.out.answer ?? "") : "";
    const cited: number[] = r.ok ? [...new Set<number>((r.out.sources ?? []).map((s: any) => s.page))] : [];
    const correct = r.ok && a.must.every((m: string) => new RegExp(m, "i").test(answer));
    askRows.push({ id: a.id, doc: a.doc, correct, found: r.out?.found, cite_ok: cited.some((p) => a.pages.includes(p)), cited, gold: a.pages, quotes: (r.out?.sources ?? []).length, quotes_on_gold: (r.out?.sources ?? []).filter((s: any) => a.pages.includes(s.page)).length, ok: r.ok, ms: r.ms, answer: answer.slice(0, 300), err: r.ok ? undefined : r.text.slice(0, 200) });
    console.log(`ask ${a.id} correct=${correct} cite=${askRows.at(-1).cite_ok} found=${r.out?.found} ${r.ms}ms${r.ok ? "" : " ERR " + r.text.slice(0, 120)}`);
  }

  const extRows: any[] = [];
  for (const it of ext.items.slice(0, LIMIT)) {
    const r = await call("doc_extract", { text: it.doc, schema: flatSchema(ext.schemas[it.kind]) });
    const fields = Object.keys(it.gold).map((k) => ({ k, ok: r.ok && fieldOk(it.id, k, r.out.fields?.[k], it.gold[k]), got: r.out?.fields?.[k], want: it.gold[k] }));
    extRows.push({ id: it.id, kind: it.kind, fields_ok: fields.filter((f) => f.ok).length, fields_total: fields.length, wrong: fields.filter((f) => !f.ok), ok: r.ok, ms: r.ms, err: r.ok ? undefined : r.text.slice(0, 200) });
    console.log(`extract ${it.id} ${extRows.at(-1).fields_ok}/${fields.length}${r.ok ? "" : " ERR " + r.text.slice(0, 120)}`);
  }

  // The URL path, end to end (download + server-side PDF extraction).
  const urlAsk = await call("doc_ask", { url: manifest.report.url, question: gold.ask.find((a: any) => a.doc === "report").q });
  const urlFind = await call("doc_find", { url: manifest.contract.url, about: gold.find.find((f: any) => f.doc === "contract").q });

  // Real cost per call, from the server's ai_usage lines.
  const usage: any[] = DEV_LOG && existsSync(DEV_LOG)
    ? readFileSync(DEV_LOG, "utf8").split("\n").map((l) => l.match(/\{"event":"ai_usage".*\}/)?.[0]).filter(Boolean).map((l) => JSON.parse(l!)).slice(USAGE_SKIP)
    : [];
  const costOf = (tool: string) => {
    const u = usage.filter((x) => x.tool === tool);
    return u.length ? { n: u.length, mean_usd: +(u.reduce((s, x) => s + x.cogs_usd, 0) / u.length).toFixed(6), max_usd: Math.max(...u.map((x) => x.cogs_usd)), total_usd: +u.reduce((s, x) => s + x.cogs_usd, 0).toFixed(4) } : null;
  };

  const summary = {
    doc_find: { n: findRows.length, errors: findRows.filter((r) => !r.ok).length, at1_pct: pct(findRows.filter((r) => r.at1).length, findRows.length), at3_pct: pct(findRows.filter((r) => r.at3).length, findRows.length), cost: costOf("doc_find") },
    doc_ask: {
      n: askRows.length,
      errors: askRows.filter((r) => !r.ok).length,
      correct: askRows.filter((r) => r.correct).length,
      not_found: askRows.filter((r) => r.found === false).length,
      answers_citing_gold_page: askRows.filter((r) => r.cite_ok).length,
      quotes_on_gold_page: `${askRows.reduce((s, r) => s + r.quotes_on_gold, 0)} of ${askRows.reduce((s, r) => s + r.quotes, 0)}`,
      cost: costOf("doc_ask"),
    },
    doc_extract: { n: extRows.length, errors: extRows.filter((r) => !r.ok).length, fields_ok: extRows.reduce((s, r) => s + r.fields_ok, 0), fields_total: extRows.reduce((s, r) => s + r.fields_total, 0), docs_all_ok: extRows.filter((r) => r.fields_ok === r.fields_total).length, cost: costOf("doc_extract") },
    url_path: { doc_ask_ok: urlAsk.ok, doc_ask_found: urlAsk.out?.found, doc_ask_ms: urlAsk.ms, doc_find_ok: urlFind.ok, doc_find_top: urlFind.out?.results?.[0]?.page, doc_find_ms: urlFind.ms, errors: [urlAsk, urlFind].filter((r) => !r.ok).map((r) => r.text.slice(0, 200)) },
    total_cost_usd: +usage.reduce((s, x) => s + x.cogs_usd, 0).toFixed(4),
  };
  writeFileSync(path.join(CACHE, "ai-eval-results.json"), JSON.stringify({ summary, find: findRows, ask: askRows, extract: extRows }, null, 1));
  console.log(JSON.stringify(summary, null, 1));
}

await main();
