/**
 * Compares Jev versions as the passage judge of doc_find, on the 36 blind test
 * cases of fase 5, through the same code production runs (passagesOf, bm25Top,
 * judge). Use it before changing JEV_MODEL in src/ai/config.ts.
 *
 *   EVAL_CACHE=<dir> npx tsx test/ai-eval/set2/prepare.ts      (once)
 *   EVAL_CACHE=<dir> npx tsx test/ai-eval/set2/compare-jev.ts jev-1.16.0 jev-latest
 *
 * The key is TYPESAFE_API_KEY or, without it, the development key file
 * ~/.config/orquestador/typesafe.key. It is never printed. About $0.02 and
 * 20 seconds per version. Exits 1 if a call failed: that run proves nothing.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Budget } from "../../../src/ai/budget.js";
import { JEV_CANDIDATES, JEV_ENDPOINT, JEV_MODEL, JEV_THRESHOLD, type AiEnv } from "../../../src/ai/config.js";
import { bm25Top, passagesOf, type Passage } from "../../../src/ai/doc-input.js";
import { jevUsd, judge } from "../../../src/ai/jev.js";

interface Case { id: string; q: string; pages: number[]; no_answer: boolean; tool: string; doc: string; split: string }
interface Outcome { c: Case; got: number[]; ok: boolean; gold: number | null }

const here = path.dirname(fileURLToPath(import.meta.url));
const CACHE = path.join(process.env.EVAL_CACHE ?? path.join(here, "..", ".cache"), "set2");
const read = (p: string) => JSON.parse(readFileSync(p, "utf8"));

function apiKey(): string {
  const raw = (process.env.TYPESAFE_API_KEY ?? readFileSync(path.join(homedir(), ".config/orquestador/typesafe.key"), "utf8")).trim();
  return raw.replace(/^[A-Z_]+=/, "").replace(/^["']|["']$/g, "");
}

// Opening more than ~34 connections at once from a home network times out, and
// that would look like a failure of the model.
const MAX_CONNECTIONS = 28;
const realFetch = globalThis.fetch;
const waiting: (() => void)[] = [];
let active = 0;
let model = "";
let answeredBy = new Set<string>();
globalThis.fetch = (async (url: string, init: RequestInit) => {
  if (url !== JEV_ENDPOINT) return realFetch(url, init);
  if (active >= MAX_CONNECTIONS) await new Promise<void>((r) => waiting.push(r));
  else active++;
  try {
    const body = JSON.stringify({ ...JSON.parse(init.body as string), model });
    // judge()'s own timeout has been running since the call was queued.
    const res = await realFetch(url, { ...init, body, signal: AbortSignal.timeout(15_000) });
    const text = await res.text();
    if (res.ok) answeredBy.add(JSON.parse(text).model);
    return new Response(text, { status: res.status });
  } finally {
    const next = waiting.shift();
    if (next) next();
    else active--;
  }
}) as typeof fetch;

const manifest = read(path.join(here, "manifest.json"));
const kinds = new Map<string, string>(read(path.join(here, "docs.json")).map((d: { id: string; kind: string }) => [d.id, d.kind]));
const cases: Case[] = read(path.join(here, "cases.json")).cases.filter((c: Case) => c.tool === "find" && c.split === "test");
const passages = new Map<string, Passage[]>();
for (const doc of new Set(cases.map((c) => c.doc))) {
  const sha = createHash("sha256").update(readFileSync(path.join(CACHE, `${doc}.${kinds.get(doc)}`))).digest("hex");
  const want = (manifest.docs ?? manifest)[doc]?.sha256;
  if (sha !== want) console.log(`aviso: ${doc} no es el documento original (sha256 distinto); sus páginas correctas pueden haber cambiado`);
  passages.set(doc, passagesOf(read(path.join(CACHE, `${doc}.pages.json`))));
}

async function measure(version: string): Promise<{ rows: Outcome[]; lost: number; usd: number; by: string }> {
  model = version;
  answeredBy = new Set();
  const env = { TYPESAFE_API_KEY: apiKey() } as AiEnv;
  let lost = 0;
  let tokens = 0;
  const rows = await Promise.all(
    cases.map(async (c): Promise<Outcome> => {
      const r = await judge(env, new Budget(), c.q, bm25Top(passages.get(c.doc)!, c.q, JEV_CANDIDATES));
      lost += r.failed;
      tokens += r.inputTokens;
      const best = new Map<number, number>();
      for (const s of r.scores) if (s.score !== null) best.set(s.passage.page, Math.max(best.get(s.passage.page) ?? 0, s.score));
      const got = [...best].filter(([, s]) => s >= JEV_THRESHOLD).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([p]) => p);
      const gold = c.pages.filter((p) => best.has(p)).map((p) => best.get(p)!);
      return { c, got, ok: c.no_answer ? got.length === 0 : c.pages.includes(got[0]), gold: gold.length ? Math.max(...gold) : null };
    })
  );
  return { rows, lost, usd: jevUsd(tokens), by: [...answeredBy].join(", ") };
}

const versions = process.argv.slice(2);
if (versions.length === 0) versions.push(JEV_MODEL);
let lostAny = false;
const wrong = new Map<string, string[]>();
for (const v of versions) {
  const { rows, lost, usd, by } = await measure(v);
  lostAny ||= lost > 0;
  const ans = rows.filter((r) => !r.c.no_answer);
  const none = rows.filter((r) => r.c.no_answer);
  const margin = Math.min(...ans.filter((r) => r.ok).map((r) => r.gold!));
  console.log(`${v} (contesta ${by}): primera posición ${ans.filter((r) => r.ok).length}/${ans.length}, sin respuesta rechazadas ${none.filter((r) => r.ok).length}/${none.length}, vacías por error ${ans.filter((r) => !r.got.length).length}, acierto más justo ${margin.toFixed(2)} (corte ${JEV_THRESHOLD}), pasajes sin juzgar ${lost}, ${usd.toFixed(4)} $`);
  for (const r of rows.filter((x) => !x.ok)) wrong.set(r.c.id, [...(wrong.get(r.c.id) ?? []), `${v} dio [${r.got}]${r.gold === null ? "" : `, correcta a ${r.gold.toFixed(2)}`}`]);
}
console.log("\nFallos:");
for (const [id, what] of wrong) console.log(`  ${id} (correcta: ${cases.find((c) => c.id === id)!.pages.join(", ") || "ninguna"}): ${what.join(" | ")}`);
if (lostAny) {
  console.log("\nHubo pasajes sin juzgar: la comparación no vale, repítela.");
  process.exit(1);
}
