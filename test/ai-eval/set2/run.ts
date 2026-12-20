/**
 * Fase 5 — runs the blind evaluation set (cases.json) against a local
 * `wrangler dev` with the AI tools on. NOT run in CI: it calls paid APIs.
 *
 * Modes (EVAL_MODE):
 *   calibrate  doc_find with threshold 0 (server env AI_JEV_THRESHOLD=0,
 *              AI_EVAL_TRACE=1) on the calibration questions of find AND ask,
 *              keeping the judge's score for every candidate. calibrate.ts
 *              then sweeps threshold and candidates offline from those traces.
 *   measure    the three tools on EVAL_SPLIT (test by default), one call per
 *              case, sequential (so latency and cost per call are clean).
 *
 * Every run adds the real cost (the server's own ai_usage lines) to a shared
 * ledger; the run stops before a call that could pass EVAL_CAP_USD (default 5).
 *
 *   EVAL_ADMIN_KEY=<the local ADMIN_API_KEY> EVAL_DEV_LOG=<wrangler stdout file> \
 *   EVAL_CACHE=<dir> EVAL_MODE=measure EVAL_TAG=jev-test npx tsx test/ai-eval/set2/run.ts
 *
 * Other knobs: EVAL_BASE (http://localhost:8787), EVAL_SPLIT, EVAL_TOOLS
 * (find,ask,extract), EVAL_LIMIT (cases per tool, for the smoke run),
 * EVAL_K (candidates tag for calibrate output).
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync, statSync, openSync, readSync, closeSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const BASE = process.env.EVAL_BASE ?? "http://localhost:8787";
const ADMIN = process.env.EVAL_ADMIN_KEY ?? "";
const CACHE = path.join(process.env.EVAL_CACHE ?? path.join(here, "..", ".cache"), "set2");
const DEV_LOG = process.env.EVAL_DEV_LOG ?? "";
const MODE = process.env.EVAL_MODE ?? "measure";
const SPLIT = process.env.EVAL_SPLIT ?? (MODE === "calibrate" ? "calibration" : "test");
const TAG = process.env.EVAL_TAG ?? `${MODE}-${SPLIT}`;
const TOOLS = (process.env.EVAL_TOOLS ?? "find,ask,extract").split(",");
const LIMIT = Number(process.env.EVAL_LIMIT ?? 9999);
const CAP = Number(process.env.EVAL_CAP_USD ?? 5);
const LEDGER = path.join(CACHE, "ledger.json");
if (!ADMIN || !DEV_LOG) throw new Error("EVAL_ADMIN_KEY and EVAL_DEV_LOG are required.");
mkdirSync(CACHE, { recursive: true });

const cases = (JSON.parse(readFileSync(path.join(here, "cases.json"), "utf8")) as { cases: any[] }).cases;
const pagesOf: Record<string, { page: number; text: string }[]> = {};
const pages = (doc: string) => (pagesOf[doc] ??= JSON.parse(readFileSync(path.join(CACHE, `${doc}.pages.json`), "utf8")));

// ---- ledger and dev-log reader ---------------------------------------------
const ledger: { total_usd: number; runs: { tag: string; usd: number; calls: number }[] } = existsSync(LEDGER) ? JSON.parse(readFileSync(LEDGER, "utf8")) : { total_usd: 0, runs: [] };
let offset = existsSync(DEV_LOG) ? statSync(DEV_LOG).size : 0;
function drain(): { usage: any[]; trace: any[] } {
  const size = statSync(DEV_LOG).size;
  if (size <= offset) return { usage: [], trace: [] };
  const fd = openSync(DEV_LOG, "r");
  const buf = Buffer.alloc(size - offset);
  readSync(fd, buf, 0, buf.length, offset);
  closeSync(fd);
  offset = size;
  const lines = buf.toString("utf8").split("\n");
  const pick = (ev: string) => lines.map((l) => l.match(new RegExp(`\\{"event":"${ev}".*\\}`))?.[0]).filter(Boolean).map((l) => JSON.parse(l!));
  return { usage: pick("ai_usage"), trace: pick("ai_eval_trace") };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let rpcId = 0;
async function call(name: string, args: Record<string, unknown>) {
  const t0 = Date.now();
  const res = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "x-admin-key": ADMIN, "x-toolsnap-internal": "1" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
  });
  const body = (await res.json()) as any;
  const ms = Date.now() - t0;
  const text = String(body.result?.content?.[0]?.text ?? body.error?.message ?? "");
  let out: any = null;
  try {
    out = JSON.parse(text);
  } catch {
    /* error text */
  }
  // The server writes its ai_usage line a moment after answering.
  let usage: any[] = [];
  let trace: any[] = [];
  for (let i = 0; i < 20; i++) {
    const d = drain();
    usage = usage.concat(d.usage);
    trace = trace.concat(d.trace);
    if (usage.length) break;
    await sleep(100);
  }
  const cost = usage.reduce((s, u) => s + u.cogs_usd, 0);
  return { ok: !body.result?.isError && !body.error && out !== null, out, text, ms, usage: usage[0] ?? null, trace: trace[0] ?? null, cost };
}

const norm = (s: unknown) => String(s).normalize("NFC").toLowerCase().replace(/\s+/g, " ").trim();
function fieldOk(c: any, k: string, got: unknown): boolean {
  const want = c.gold[k];
  if (want === null || want === undefined) return got === null || got === undefined;
  if (got === null || got === undefined) return false;
  const alt: string[] | undefined = c.alts?.[k];
  if (alt?.length && alt.map(norm).includes(norm(got))) return true;
  if (typeof want === "number") return typeof got === "number" && Math.abs(got - want) < Math.max(0.011, Math.abs(want) * 1e-9);
  if (typeof want === "boolean") return got === want;
  return norm(got) === norm(want);
}
const ABSENT = /(not (contain|provide|mention|state|specif|include|address|describe|cover|say|discuss|define)|no (information|mention|details?|passage|reference)|does not (appear|say|give|list)|doesn['’]t|cannot (be )?(find|answer|determine)|unable to (find|answer)|no (se |hay |aparece|contiene|menciona|especifica|incluye|figura|recoge)|no (se )?(dice|indica|establece|regula|prev[eé]n?)|not (stated|specified|addressed|found|available|present|in the)|(passages?|document|text) (do|does) not)/i;

type Row = Record<string, any>;
const rows: Row[] = [];
function save(stopped?: string) {
  const idx = ledger.runs.findIndex((r) => r.tag === TAG);
  const entry = { tag: TAG, usd: Number(rows.reduce((s, r) => s + (r.cost ?? 0), 0).toFixed(6)), calls: rows.length };
  if (idx >= 0) ledger.runs[idx] = entry;
  else ledger.runs.push(entry);
  ledger.total_usd = Number(ledger.runs.reduce((s, r) => s + r.usd, 0).toFixed(6));
  writeFileSync(LEDGER, JSON.stringify(ledger, null, 1));
  writeFileSync(path.join(CACHE, `results-${TAG}.json`), JSON.stringify({ tag: TAG, mode: MODE, split: SPLIT, stopped: stopped ?? null, rows }, null, 1));
}

async function main() {
  if (ledger.total_usd >= CAP) throw new Error(`ledger already at ${ledger.total_usd} USD (cap ${CAP})`);
  const per: Record<string, number> = {};
  const base = ledger.runs.filter((r) => r.tag !== TAG).reduce((s, r) => s + r.usd, 0);
  const pick = (tool: string) => cases.filter((c) => c.tool === tool && c.split === SPLIT).slice(0, LIMIT);

  const todo: { tool: string; c: any }[] = [];
  if (MODE === "calibrate") {
    // doc_find on the topic of every find and ask question (the judge sees the same topic doc_ask would send it).
    for (const c of [...pick("find"), ...(TOOLS.includes("ask") ? pick("ask") : [])]) todo.push({ tool: "find", c });
  } else {
    for (const t of TOOLS) for (const c of pick(t)) todo.push({ tool: t, c });
  }

  for (const { tool, c } of todo) {
    if (base + rows.reduce((s, r) => s + (r.cost ?? 0), 0) + 0.02 >= CAP) {
      console.error(`STOP: spend cap ${CAP} USD would be crossed`);
      save("cap");
      process.exit(3);
    }
    per[tool] = (per[tool] ?? 0) + 1;
    const q = c.q;
    let row: Row;
    if (MODE === "calibrate") {
      const r = await call("doc_find", { pages: pages(c.doc), about: q, k: 10 });
      row = { id: c.id, src_tool: c.tool, doc: c.doc, no_answer: !!c.no_answer, gold: c.pages, ok: r.ok, ms: r.ms, trace: r.trace?.scores ?? null, cost: r.cost, err: r.ok ? undefined : r.text.slice(0, 200) };
    } else if (tool === "find") {
      const r = await call("doc_find", { pages: pages(c.doc), about: q, k: 3 });
      const got: number[] = r.ok ? r.out.results.map((x: any) => x.page) : [];
      row = { id: c.id, tool, doc: c.doc, lang: c.lang, no_answer: !!c.no_answer, gold: c.pages, got, levels: r.ok ? r.out.results.map((x: any) => x.level) : [], at1: got.length > 0 && c.pages.includes(got[0]), at3: got.some((p) => c.pages.includes(p)), empty: got.length === 0, ok: r.ok, ms: r.ms, usage: r.usage, cost: r.cost, err: r.ok ? undefined : r.text.slice(0, 200) };
    } else if (tool === "ask") {
      const r = await call("doc_ask", { pages: pages(c.doc), question: q });
      const answer = r.ok ? String(r.out.answer ?? "") : "";
      const srcs: any[] = r.ok ? r.out.sources ?? [] : [];
      const correct = c.no_answer ? r.ok && (r.out.found === false || ABSENT.test(answer)) : r.ok && c.must.length > 0 && c.must.every((m: string) => new RegExp(m, "i").test(answer));
      row = { id: c.id, tool, doc: c.doc, lang: c.lang, no_answer: !!c.no_answer, gold: c.pages, correct, found: r.out?.found, model_called: r.ok ? r.out.found !== false : null, cite_ok: srcs.some((s) => c.pages.includes(s.page)), cited: [...new Set(srcs.map((s) => s.page))], quotes: srcs.length, quotes_on_gold: srcs.filter((s) => c.pages.includes(s.page)).length, ok: r.ok, ms: r.ms, usage: r.usage, cost: r.cost, answer: answer.slice(0, 400), want: c.answer, err: r.ok ? undefined : r.text.slice(0, 200) };
    } else {
      const r = await call("doc_extract", { pages: pages(c.doc), schema: c.schema });
      const keys = Object.keys(c.gold);
      const fields = keys.map((k) => ({ k, ok: r.ok && fieldOk(c, k, r.out.fields?.[k]), got: r.out?.fields?.[k] ?? null, want: c.gold[k], page: r.out?.pages?.[k] ?? null }));
      row = { id: c.id, tool, doc: c.doc, fields_ok: fields.filter((f) => f.ok).length, fields_total: fields.length, wrong: fields.filter((f) => !f.ok), ok: r.ok, ms: r.ms, usage: r.usage, cost: r.cost, err: r.ok ? undefined : r.text.slice(0, 200) };
    }
    rows.push(row);
    process.stdout.write(`${tool} ${c.id} ${row.ok ? "ok" : "ERR " + row.err} ${row.ms}ms $${(row.cost ?? 0).toFixed(5)}\n`);
    if (rows.length % 10 === 0) save();
  }
  save();
  console.log(`done ${TAG}: ${rows.length} calls, ${rows.reduce((s, r) => s + (r.cost ?? 0), 0).toFixed(4)} USD this run; ledger total ${ledger.total_usd.toFixed(4)} USD`);
}
await main();
