/**
 * Fase D4: brazos sobre el Title 26 con lector Haiku 5.5 (esfuerzo medium), mismos límites que D3.
 *   AJ  (mejor base de D3)  search con reordenación de Jev + read          → código de D3 tal cual (runOne)
 *   D   (mejor brazo de D3) C + outline + enumerate                         → código de D3 tal cual (runOne)
 *   E   AJ + sweep
 *   EN  E + enumerate por término y por remisión (sin etiquetas ni resúmenes del archivo de D3: devuelve encabezados)
 * Uso: D_LEDGER=… D_CAP_TOTAL=20 ROUND=cal SET=cal GROUPS=GT ARMS=E,EN [ONLY=TH01] [CONC=4] npx tsx run.ts
 *   (o con ./d4.sh, que pone el libro y el techo). Salida acumulativa: results/runs-<ROUND>.jsonl
 */
import { appendFileSync } from "node:fs";
import path from "node:path";
import { readJSON, readJSONL } from "../doc-index-d3/lib/common.js";
import { pool } from "../doc-index-d3/lib/claude.js";
import { agent, byId, hybrid, inR, jevRank, MODELS, read, runOne, secRef, secs, T_READ, T_SEARCH, tool, where, body, type J } from "../doc-index-d3/arms.js";
import { sweep, SWEEP_DESCRIPTION } from "./sweep.js";

if (!process.env.D_LEDGER || process.env.D_CAP_TOTAL !== "20") throw new Error("Falta el libro de D4: usa ./d4.sh (D_LEDGER y D_CAP_TOTAL=20)");
const HERE = path.dirname(new URL(import.meta.url).pathname);
const ROUND = process.env.ROUND ?? "cal";
const MAX_SWEEPS = 2;

export const T_SWEEP = tool("sweep", SWEEP_DESCRIPTION, { question: { type: "string", description: "The property the sections must have, as a question (e.g. the user's question, or a narrower one)." } }, ["question"]);
const T_ENUM_LITE = tool("enumerate", "List EVERY section of the Code that matches, with its heading: by \"term\" (sections whose text contains a word or phrase) or by \"refers_to\" (sections that cross-refer to a given section, e.g. s904).", { by: { type: "string", enum: ["term", "refers_to"] }, value: { type: "string" } }, ["by", "value"]);
function enumerateLite(by: string, value: string) {
  let ids: string[] = []; const v = value.trim();
  if (by === "term") { const t = v.toLowerCase().replace(/[“”"]/g, ""); if (t.length < 4) return "Error: term too short."; ids = secs.filter((s) => s.text.toLowerCase().includes(t)).map((s) => s.id); }
  else if (by === "refers_to") { const id = /^s/i.test(v) ? v.toLowerCase() : `s${v.replace(/^§\s*/, "")}`; if (!byId.has(id)) return `Error: no section ${v}.`; ids = [...(inR.get(id) ?? [])]; }
  else return 'Error: by must be "term" or "refers_to".';
  if (!ids.length) return `No section matches ${by} = ${v}.`;
  return `${ids.length} section(s) with ${by} = ${v}${ids.length > 120 ? " (first 120 shown; narrow the query)" : ""}:\n${ids.slice(0, 120).map((id) => `- ${secRef(id)}`).join("\n")}`;
}

async function runE(q: any, arm: "E" | "EN", reader: string) {
  const model = MODELS[reader]; const step = `d4-${ROUND}-${arm}-${reader}`;
  const j: J = { usd: 0, calls: 0, passed: 0, seen: 0 }; const sw: any[] = []; const t0 = performance.now();
  const tools = arm === "EN" ? [T_SEARCH, T_READ, T_SWEEP, T_ENUM_LITE] : [T_SEARCH, T_READ, T_SWEEP];
  const res = await agent(model, `Question: ${q.q}`, tools, async (name, inp) => {
    if (name === "read") return read(inp.section, inp.subsection);
    if (name === "enumerate") return enumerateLite(String(inp.by ?? ""), String(inp.value ?? ""));
    if (name === "sweep") {
      if (sw.length >= MAX_SWEEPS) return `Error: at most ${MAX_SWEEPS} sweeps per question.`;
      const r = await sweep(String(inp.question ?? ""), `${step}-sweep`); sw.push(r.stats); return r.text;
    }
    const query = String(inp.query ?? "");
    const hits = jevRank(`${query}  (overall question: ${q.q})`, await hybrid(query, 30), j).slice(0, 8);
    if (!hits.length) return "No passage in the Code is relevant to this query.";
    return hits.map((c, i) => `${i + 1}. [${c.id}] ${where(c)}\n    «${body(c)}»`).join("\n");
  }, step, q.id);
  const swUsd = sw.reduce((s, x) => s + x.jev_usd + x.claude_usd, 0);
  return { round: ROUND, q: q.id, category: q.category, group: q.group, arm, reader, ...res, jev_usd: +(j.usd + sw.reduce((s, x) => s + x.jev_usd, 0)).toFixed(6),
    sweep_claude_usd: +sw.reduce((s, x) => s + x.claude_usd, 0).toFixed(6), usd_total: +(res.usd + j.usd + swUsd).toFixed(6),
    jev_calls: j.calls, sweeps: sw, ms: Math.round(performance.now() - t0) };
}

// ---------------- preguntas ----------------
export function loadQuestions(set: string, groups: string[]) {
  const F = readJSON(path.join(HERE, "eval/questions.json"));
  const d3 = new Map((readJSON(path.join(HERE, "../doc-index-d3/eval/questions.json")).questions as any[]).map((q) => [q.id, q]));
  const out: any[] = [];
  for (const q of F.theme) if (F.split[q.id] === set && groups.includes("GT")) out.push({ ...q, group: "GT" });
  for (const [id, v] of Object.entries(F.d3) as [string, any][]) if (v.set === set && groups.includes(v.group)) out.push({ ...d3.get(id), group: v.group });
  return out;
}

if (process.argv[1]?.endsWith("run.ts")) {
  const OUT = path.join(HERE, `results/runs-${ROUND}.jsonl`);
  const done = new Set(readJSONL(OUT).map((r: any) => `${r.q}|${r.arm}|${r.reader}`));
  let qs = loadQuestions(process.env.SET ?? "cal", (process.env.GROUPS ?? "GT").split(","));
  if (process.env.ONLY) qs = qs.filter((q) => process.env.ONLY!.split(",").includes(q.id));
  if (process.env.LIMIT) qs = qs.slice(0, Number(process.env.LIMIT));
  const arms = (process.env.ARMS ?? "E").split(","); const readers = (process.env.READERS ?? "haiku").split(",");
  const jobs = qs.flatMap((q) => readers.flatMap((rd) => arms.map((a) => ({ q, a, rd })))).filter((x) => !done.has(`${x.q.id}|${x.a}|${x.rd}`));
  console.error(`${ROUND}: ${jobs.length} ejecuciones (${qs.length} preguntas)`);
  await hybrid("warm up", 1);
  await pool(jobs, Number(process.env.CONC ?? 3), async ({ q, a, rd }) => {
    try {
      const r: any = a === "E" || a === "EN" ? await runE(q, a, rd)
        : { ...(await runOne(q, a, rd)), round: ROUND, group: q.group };
      if (r.usd_total === undefined) r.usd_total = +(r.usd + (r.jev_usd ?? 0)).toFixed(6);
      appendFileSync(OUT, JSON.stringify(r) + "\n");
      console.error(`${q.id} ${a}: ${r.tool_calls} tools, ${r.input_tokens_processed} fichas, ${r.usd_total} $${r.sweeps?.length ? `, ${r.sweeps.length} barrido(s) ${r.sweeps.map((s: any) => `${s.returned}/${s.total} en ${s.ms} ms`).join(", ")}` : ""}`);
    } catch (e: any) { console.error(`${q.id} ${a} ERROR ${e.message?.slice(0, 300)}`); if (/Techo/.test(e.message ?? "")) throw e; }
  });
}
