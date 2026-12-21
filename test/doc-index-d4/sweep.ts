/**
 * Fase D4: sweep(question). Barrido semántico del corpus entero en el momento de la consulta.
 *   1. Haiku convierte la pregunta en uno o dos nouls en inglés, con criterio explícito (qué cumple y qué no),
 *      y dice cómo combinarlos ("all": deben cumplirse los dos; "any": basta uno).
 *   2. Jev contesta los nouls sobre cada sección del Title 26 (1.899). Las secciones de más de WINDOW fichas se trocean
 *      en ventanas de trozos consecutivos de D3 (≤ WINDOW) y la sección toma la puntuación máxima de sus ventanas.
 *   3. Devuelve las secciones con puntuación ≥ THRESHOLD, de mayor a menor, con el total y aviso si se trunca.
 * Los parámetros (WINDOW, THRESHOLD, MAX_LIST) se fijan en calibración (calibrate.ts) y se congelan aquí.
 * Caché por (nouls, WINDOW) en results/sweep-cache/: misma pregunta convertida igual = no se vuelve a barrer.
 */
import { jsonSchemaOutputFormat } from "@anthropic-ai/sdk/helpers/json-schema";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { approxTokens } from "../doc-index-d3/lib/common.js";
import { call } from "../doc-index-d3/lib/claude.js";
import { runJev } from "../doc-index-d3/lib/jev.js";
import { byId, chunks, secs } from "../doc-index-d3/arms.js";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const CACHE = path.join(HERE, "results/sweep-cache"); mkdirSync(CACHE, { recursive: true });

// Descripción v2 (calibración): la v1 decía «slow and costly» y Haiku solo barrió en 2 de 6 globales de calibración.
// ---- parámetros congelados tras la calibración (ver HALLAZGOS, Fase D4) ----
export const PARAMS = {
  WINDOW: 4000, // calibrado: los trozos de D3 (≤1.200) no mejoran, cuestan +26 % y tardan +74 %
  THRESHOLD: 0.6, // calibrado: mejor F1 medio del barrido solo en las 10 de calibración (P 0,70, R 0,75)
  MAX_LIST: 60,
  WORKERS: Number(process.env.SWEEP_WORKERS ?? 100),
};

export const SWEEP_DESCRIPTION = "Semantic sweep over EVERY section of the Code (all 1,899): asks, section by section, whether it meets the property in your question, and returns every section that does (best first, with a score) and how many there are. For any question that asks WHICH sections of the Code do something or concern some subject, call this FIRST with the question: search only sees a few passages and misses sections worded differently. Then read a few of the returned sections to quote them. One call is usually enough; it takes 2 to 3 minutes.";

// ---------------- 1. pregunta → nouls ----------------
const NOUL_SCHEMA = { type: "object", additionalProperties: false, required: ["nouls", "combine"], properties: {
  nouls: { type: "array", minItems: 1, maxItems: 2, items: { type: "object", additionalProperties: false, required: ["name", "instructions", "true_if", "false_if"], properties: {
    name: { type: "string", description: "snake_case id" },
    instructions: { type: "string", description: "A yes/no question about ONE passage of the Code, in English." },
    true_if: { type: "string", description: "What in the passage makes the answer yes." },
    false_if: { type: "string", description: "Near misses that must be no: passages that only mention the subject in passing, cross-reference it, or are about something adjacent." } } } },
  combine: { type: "string", enum: ["all", "any"] } } } as const;
const CONVERT_SYS = `You turn a question of the form "which sections of the U.S. Internal Revenue Code ..." into one or two yes/no questions that a classifier will ask about ONE passage of the Code at a time (a whole section, or part of a long section, with its heading). Write them in English. Each must be decidable from the passage text alone, state the subject concretely, and set a clear boundary: true_if says what the passage must itself provide; false_if names the near misses (passing mentions, mere cross-references to another section, adjacent subjects). Prefer ONE question; use two only when the question joins two separate conditions (combine "all") or two alternative subjects (combine "any").`;
export type Nouls = { nouls: { name: string; instructions: string; true_if: string; false_if: string }[]; combine: "all" | "any" };
// Caché por texto de la pregunta: la misma pregunta se convierte siempre igual (y comparte barrido entre brazos).
const NCACHE = path.join(CACHE, "nouls.json");
const ncache: Record<string, Nouls> = existsSync(NCACHE) ? JSON.parse(readFileSync(NCACHE, "utf8")) : {};
export async function toNouls(question: string, step: string): Promise<{ n: Nouls; usd: number }> {
  const qk = question.trim().replace(/\s+/g, " ").toLowerCase();
  if (ncache[qk]) return { n: ncache[qk], usd: 0 };
  const res = await toNoulsRaw(question, step); ncache[qk] = res.n; writeFileSync(NCACHE, JSON.stringify(ncache, null, 1)); return res;
}
async function toNoulsRaw(question: string, step: string): Promise<{ n: Nouls; usd: number }> {
  const { r, usd } = await call(`${step}-nouls`, { model: "claude-haiku-5-5", max_tokens: 1500, output_config: { effort: "low", format: jsonSchemaOutputFormat(NOUL_SCHEMA as any) },
    system: CONVERT_SYS, messages: [{ role: "user", content: question }] }, 0.002, "parse");
  return { n: r.parsed_output as Nouls, usd };
}

// ---------------- 2. ventanas ----------------
type Win = { sec: string; k: number; n: number; text: string };
const winCache = new Map<number, Win[]>();
export function windows(W: number): Win[] {
  if (winCache.has(W)) return winCache.get(W)!;
  const bySec = new Map<string, typeof chunks>(); for (const c of chunks) { if (!bySec.has(c.sec)) bySec.set(c.sec, []); bySec.get(c.sec)!.push(c); }
  const out: Win[] = [];
  for (const s of secs) {
    const head = `§ ${s.num}. ${s.heading}`;
    if (s.tokens <= W) { out.push({ sec: s.id, k: 1, n: 1, text: `${head}\n${s.text}` }); continue; }
    const parts: string[] = []; let cur = ""; let curT = 0;
    for (const c of bySec.get(s.id) ?? []) { if (curT && curT + c.tokens > W) { parts.push(cur); cur = ""; curT = 0; } cur += (cur ? "\n" : "") + c.text; curT += c.tokens; }
    if (cur) parts.push(cur);
    parts.forEach((p, i) => out.push({ sec: s.id, k: i + 1, n: parts.length, text: `${head} (part ${i + 1} of ${parts.length})\n${p}` }));
  }
  winCache.set(W, out); return out;
}

// ---------------- 3. barrido ----------------
export type SweepScores = { key: string; nouls: Nouls; window: number; scores: Record<string, number>; calls: number; failed: number; input_tokens: number; jev_usd: number; wall_ms: number; status_429: number };
export async function sweepScores(n: Nouls, W: number, step: string): Promise<SweepScores & { cached: boolean }> {
  const key = createHash("sha256").update(JSON.stringify([n, W])).digest("hex").slice(0, 16);
  const f = path.join(CACHE, `${key}.json`);
  if (existsSync(f)) return { ...JSON.parse(readFileSync(f, "utf8")), cached: true };
  const Q: Record<string, unknown> = {};
  for (const x of n.nouls) Q[x.name] = { type: "noul", instructions: `${x.instructions} (The state is one passage of the U.S. Internal Revenue Code.)`, criteria: { true: x.true_if, false: x.false_if } };
  const ws = windows(W);
  const run = runJev(ws.map((w, i) => ({ id: i, state: w.text, questions: Q })), step, PARAMS.WORKERS, 100_000);
  const scores: Record<string, number> = {};
  ws.forEach((w, i) => {
    const r = run.results[i]; if (!r.ok) return;
    const v = n.nouls.map((x) => +(r.answers?.[x.name]?.noul ?? r.answers?.[x.name] ?? 0));
    const s = n.combine === "all" ? Math.min(...v) : Math.max(...v);
    scores[w.sec] = Math.max(scores[w.sec] ?? 0, s);
  });
  const out: SweepScores = { key, nouls: n, window: W, scores, calls: run.calls, failed: run.failed, input_tokens: run.input_tokens, jev_usd: run.usd, wall_ms: run.wall_ms, status_429: run.status_429 };
  writeFileSync(f, JSON.stringify(out)); return { ...out, cached: false };
}

/** La herramienta que ve el lector. */
export async function sweep(question: string, step: string) {
  const t0 = performance.now();
  if (question.trim().length < 10) return { text: "Error: give the property as a full question.", stats: { ms: 0, jev_usd: 0, claude_usd: 0, total: 0, returned: 0, cached: false } };
  const { n, usd } = await toNouls(question, step);
  const s = await sweepScores(n, PARAMS.WINDOW, `${step}-jev`);
  const hits = Object.entries(s.scores).filter(([, v]) => v >= PARAMS.THRESHOLD).sort((a, b) => b[1] - a[1]);
  const shown = hits.slice(0, PARAMS.MAX_LIST);
  const missing = secs.length - Object.keys(s.scores).length;
  const head = hits.length
    ? `${hits.length} of ${secs.length} sections meet: ${n.nouls.map((x) => `“${x.instructions}”`).join(n.combine === "all" ? " AND " : " OR ")}${hits.length > shown.length ? ` (showing the ${shown.length} with the highest scores; the rest score lower)` : ""}${missing ? ` [${missing} sections could not be checked]` : ""}.`
    : `No section of the Code meets: ${n.nouls.map((x) => `“${x.instructions}”`).join(n.combine === "all" ? " AND " : " OR ")}.`;
  const text = [head, ...shown.map(([id, v]) => `- § ${byId.get(id)!.num} ${byId.get(id)!.heading} (${v.toFixed(2)})`)].join("\n");
  const ms = Math.round(performance.now() - t0);
  return { text, stats: { key: s.key, ms, jev_usd: s.cached ? 0 : s.jev_usd, claude_usd: usd, total: hits.length, returned: shown.length, calls: s.calls, failed: s.failed, status_429: s.status_429, cached: s.cached, jev_wall_ms: s.wall_ms, tokens_out: approxTokens(text) } };
}
