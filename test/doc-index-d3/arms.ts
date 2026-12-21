/**
 * Fase D3: los cinco brazos sobre el Title 26, con lector Haiku 5.5 o Sonnet 5.5 (esfuerzo medium).
 *   A1  híbrida de un paso: 10 mejores trozos (BM25 + bge-small, RRF) y contestar, sin herramientas
 *   A   híbrida agéntica: search(q) + read(section)                                    (la base)
 *   AJ  A con reordenación de Jev: 30 candidatos, un pasaje por llamada, se sirven los 8 mejores
 *   C   A con la estructura pegada a cada resultado (ruta, etiquetas, definiciones, referencias) + related(section)
 *   D   C + outline(node) + enumerate(by, value)
 * Todos los agénticos: mismas instrucciones, tope de 12 llamadas a herramientas y 60.000 fichas de contexto.
 * Uso:  ROUND=cal1 SET=cal ARMS=A1,A,AJ,C,D READERS=haiku [ONLY=P01,G03] [LIMIT=2] [CONC=6] npx tsx arms.ts
 * Salida acumulativa: results/runs-<ROUND>.jsonl (no repite q|arm|reader ya hechos).
 */
import { appendFileSync, readFileSync } from "node:fs";
import { BM25, DATA, guard, loadChunks, loadSections, R, readJSON, readJSONL, record, type Section } from "./lib/common.js";
import { claude, pool, usageCost } from "./lib/claude.js";
import { runJev } from "./lib/jev.js";

export const MODELS: Record<string, string> = { haiku: "claude-haiku-5-5", sonnet: "claude-sonnet-5-5" };
const CTX_CAP = 60_000, CTX_SOFT = 50_000, MAX_TOOLS = 12;
const JTHR = Number(process.env.JTHR ?? 0.5);
const ROUND = process.env.ROUND ?? "cal1";
// Variantes de calibración (solo C y D; se anotan en HALLAZGOS): V=1 la del diseño.
const V = Number(process.env.V ?? 1);

// ---------------- datos ----------------
export const secs = loadSections(); export const chunks = loadChunks(); export const byId = new Map(secs.map((s) => [s.id, s]));
const chunkBM = new BM25(chunks.map((c) => c.text));
const emb = new Float32Array(readFileSync(DATA("emb.f32")).buffer.slice(0)); const DIM = 384;
const sums: { sec: Record<string, string>; node: Record<string, string> } = readJSON(DATA("sums.json"));
const tags: Record<string, { provision?: string; subject?: string }> = readJSON(DATA("tags.json"));
const defmap: Record<string, { term: string; section: string; unit: string }[]> = readJSON(DATA("defmap.json"));
export const refs: { from: string; to: string; anchor: string }[] = readJSON(DATA("refs.json")).filter((x: any) => byId.has(x.to) && x.from !== x.to);
export const outR = new Map<string, Map<string, string>>(), inR = new Map<string, Set<string>>();
for (const r of refs) { if (!outR.has(r.from)) outR.set(r.from, new Map()); if (!outR.get(r.from)!.has(r.to)) outR.get(r.from)!.set(r.to, r.anchor); if (!inR.has(r.to)) inR.set(r.to, new Set()); inR.get(r.to)!.add(r.from); }
const secTags = new Map<string, string[]>();
for (const c of chunks) { const t = tags[c.id]; if (!secTags.has(c.sec)) secTags.set(c.sec, []); const a = secTags.get(c.sec)!; for (const x of [t?.provision, t?.subject]) if (x && !a.includes(x)) a.push(x); }
const nodeKey = (p: Section["path"], n: number) => p.slice(0, n).map((x) => `${x.level} ${x.num}`).join(" > ");
export const secRef = (id: string) => { const s = byId.get(id)!; return `§ ${s.num} ${s.heading}`; };
export const trim = (t: string, n: number) => (t.length <= n ? t : t.slice(0, n) + " […]");

// ---------------- búsqueda híbrida ----------------
let ext: any = null;
async function qvec(q: string) {
  if (!ext) { const { pipeline, env } = await import("@huggingface/transformers"); env.cacheDir = R(".hf-cache"); ext = await pipeline("feature-extraction", "Xenova/bge-small-en-v1.5", { dtype: "q8" } as any); }
  return (await ext([`Represent this sentence for searching relevant passages: ${q}`], { pooling: "cls", normalize: true })).tolist()[0] as number[];
}
export async function hybrid(q: string, k: number) {
  const bm = chunkBM.search(q, 60).map((h) => h.i);
  const v = await qvec(q); const sc: { i: number; s: number }[] = [];
  for (let i = 0; i < chunks.length; i++) { let s = 0; const o = i * DIM; for (let d = 0; d < DIM; d++) s += emb[o + d] * v[d]; sc.push({ i, s }); }
  const ev = sc.sort((a, b) => b.s - a.s).slice(0, 60).map((x) => x.i);
  const rrf = new Map<number, number>(); bm.forEach((i, r) => rrf.set(i, (rrf.get(i) ?? 0) + 1 / (60 + r))); ev.forEach((i, r) => rrf.set(i, (rrf.get(i) ?? 0) + 1 / (60 + r)));
  return [...rrf].sort((a, b) => b[1] - a[1]).slice(0, k).map(([i]) => chunks[i]);
}
export const where = (c: (typeof chunks)[0]) => `${secRef(c.sec)}${c.label ? ` (subsection ${c.label.split(",")[0]}${c.label.includes(",") ? "…" : ""})` : ""}`;
export const body = (c: (typeof chunks)[0], n = 900) => trim(c.text.split("\n").slice(1).join(" ").replace(/\s+/g, " "), n);

// ---------------- estructura pegada (C, D) ----------------
function structure(c: (typeof chunks)[0]) {
  const s = byId.get(c.sec)!; const low = c.text.toLowerCase();
  const ds = (defmap[s.id] ?? []).filter((d) => low.includes(d.term.toLowerCase())).slice(0, 3);
  const outs = [...(outR.get(s.id) ?? new Map())].filter(([, a]) => low.includes(a.replace(/\(.*/, "").toLowerCase())).slice(0, 3);
  const ins = [...(inR.get(s.id) ?? [])];
  const lines = [`    path: ${s.path.map((p) => `${p.level} ${p.num} ${p.heading}`).join(" > ")}`, `    section summary: ${sums.sec[s.id]}`];
  const tg = secTags.get(s.id) ?? []; if (tg.length) lines.push(`    tags: ${tg.join(", ")}`);
  if (ds.length) lines.push(`    terms used here are defined in: ${ds.map((d) => `“${d.term}” → ${secRef(d.section)}${d.unit ? `(${d.unit})` : ""}`).join("; ")}`);
  if (outs.length) lines.push(...outs.map(([to]) => `    → refers to ${secRef(to)}: ${sums.sec[to]}`));
  if (ins.length) lines.push(`    ← referred to by ${ins.length} section(s), e.g. ${ins.slice(0, 3).map((id) => `§ ${byId.get(id)!.num}`).join(", ")}`);
  return lines.join("\n");
}
function defSentence(d: { term: string; section: string; unit: string }) {
  const s = byId.get(d.section)!; const u = s.units.find((x) => x.label === d.unit.split("/")[0]) ?? s.units[0];
  const i = u.text.indexOf(`“${d.term}”`); return i < 0 ? "" : trim(u.text.slice(Math.max(0, i - 20), i + 260).replace(/\s+/g, " "), 280);
}
function related(id: string) {
  const s = byId.get(id); if (!s) return `Error: no section ${id}. Use ids like s501.`;
  const ds = (defmap[id] ?? []).slice(0, 15).map((d) => `- “${d.term}” defined in ${secRef(d.section)}${d.unit ? `(${d.unit})` : ""}: ${defSentence(d)}`);
  const outs = [...(outR.get(id) ?? new Map())].slice(0, 25).map(([to, a]) => `- refers to ${secRef(to)} (as “${a}”): ${sums.sec[to]}`);
  const ins = [...(inR.get(id) ?? [])];
  return [`${secRef(id)}. Path: ${s.path.map((p) => `${p.level} ${p.num} ${p.heading}`).join(" > ")}`, `Summary: ${sums.sec[id]}`,
    ds.length ? `Definitions that apply here (from other sections):\n${ds.join("\n")}` : "No definitions from other sections detected.",
    outs.length ? `Cross-references from this section:\n${outs.join("\n")}` : "No cross-references from this section.",
    ins.length ? `Referred to by ${ins.length} section(s):\n${ins.slice(0, 25).map((x) => `- ${secRef(x)}: ${sums.sec[x]}`).join("\n")}${ins.length > 25 ? `\n(and ${ins.length - 25} more)` : ""}` : "No other section refers to it."].join("\n");
}
function outline(node: string) {
  const want = node.trim().toLowerCase().replace(/\s+/g, " ").replace(/^root$/, "");
  const depth = want ? want.split(" > ").length : 0;
  const kids = new Map<string, string>();
  for (const s of secs) {
    if (depth && nodeKey(s.path, depth).toLowerCase() !== want) continue;
    if (s.path.length > depth) { const k = nodeKey(s.path, depth + 1); const p = s.path[depth]; if (!kids.has(k)) kids.set(k, `- [${k}] ${p.heading}: ${sums.node[k] ?? ""}`); }
    else kids.set(s.id, `- ${secRef(s.id)} (${s.id}): ${sums.sec[s.id]}`);
  }
  if (!kids.size) return `Error: no node "${node}". Use "root" or a path like "subtitle A > chapter 1 > subchapter B".`;
  return `${want ? `Node: ${want}${sums.node[nodeKey(secs.find((s) => nodeKey(s.path, depth).toLowerCase() === want)!.path, depth)] ? `\nSummary: ${sums.node[nodeKey(secs.find((s) => nodeKey(s.path, depth).toLowerCase() === want)!.path, depth)]}` : ""}\n` : ""}Children:\n${[...kids.values()].join("\n")}`;
}
export function enumerate(by: string, value: string) {
  let ids: string[] = []; const v = value.trim();
  if (by === "tag") ids = secs.filter((s) => (secTags.get(s.id) ?? []).includes(v)).map((s) => s.id);
  else if (by === "term") { const t = v.toLowerCase().replace(/[“”"]/g, ""); if (t.length < 4) return "Error: term too short."; ids = secs.filter((s) => s.text.toLowerCase().includes(t)).map((s) => s.id); }
  else if (by === "refers_to") { const id = /^s/i.test(v) ? v.toLowerCase().replace(/^s/, "s") : `s${v.replace(/^§\s*/, "")}`; if (!byId.has(id)) return `Error: no section ${v}.`; ids = [...(inR.get(id) ?? [])]; }
  else return 'Error: by must be "tag", "term" or "refers_to".';
  if (!ids.length) return `No section matches ${by} = ${v}.`;
  return `${ids.length} section(s) with ${by} = ${v}${ids.length > 80 ? " (first 80 shown; narrow the query)" : ""}:\n${ids.slice(0, 80).map((id) => `- ${secRef(id)} (${id}): ${sums.sec[id]}`).join("\n")}`;
}
export function read(section: string, sub?: string) {
  let id = String(section ?? "").trim().replace(/^§\s*/, ""); let unit = sub ? String(sub).replace(/[()]/g, "").trim() : "";
  const m = id.match(/^s?([0-9]+[A-Za-z]?(?:-\d+)?)(?:\(([a-z0-9]+)\))?/); if (m) { id = `s${m[1]}`; unit = unit || (m[2] ?? ""); }
  const s = byId.get(id); if (!s) return `Error: no section ${section}. Use ids like s501 or 501.`;
  if (unit) { const u = s.units.find((x) => x.label.toLowerCase() === unit.toLowerCase()); if (u) return `${secRef(id)}, subsection (${u.label}):\n${trim(u.text, 24000)}`; }
  if (s.text.length <= 16000) return `${secRef(id)}:\n${s.text}`;
  return `${secRef(id)} is long (${s.tokens} tokens). Subsections: ${s.units.map((u) => `(${u.label}) ${u.text.split("\n").slice(0, 2).join(" ").slice(0, 70)}`).join(" | ")}\nRead one with read(section, subsection). Beginning:\n${trim(s.text, 8000)}`;
}

// ---------------- Jev: reordenación ----------------
export type J = { usd: number; calls: number; passed: number; seen: number };
export function jevRank(q: string, items: (typeof chunks)[0][], j: J) {
  const Q = { relevant: { type: "noul", instructions: "Does this passage of the U.S. Internal Revenue Code contain information that helps answer the question (even partly)?",
    criteria: { true: "The passage states a rule, definition, amount, condition or exception that a good answer would use.", false: "The passage only shares words with the question, or is about something else." } } };
  const run = runJev(items.map((c, i) => ({ id: i, state: `Question: ${q}\n\nPassage (${c.id}):\n${trim(c.text, 4000)}`, questions: Q })), "d3-jev-rank", 30);
  j.usd += run.usd; j.calls += run.calls; j.seen += items.length;
  const scored = items.map((c, i) => ({ c, s: run.results[i].ok ? +run.results[i].answers.relevant.noul : 0 })).filter((x) => x.s >= JTHR).sort((a, b) => b.s - a.s);
  j.passed += scored.length; return scored.map((x) => x.c);
}

// ---------------- herramientas ----------------
export const tool = (name: string, description: string, props: Record<string, any>, req: string[]) => ({ name, description, input_schema: { type: "object", additionalProperties: false, required: req, properties: props } });
export const T_SEARCH = tool("search", "Hybrid search (keywords + meaning) over the full text of the Code, split into passages. Returns up to 8 passages: where each is and its text.", { query: { type: "string" } }, ["query"]);
const T_SEARCH_C = tool("search", "Hybrid search (keywords + meaning) over the full text of the Code, split into passages. Returns up to 8 passages: where each is, its text, and its structure (path, section summary, tags, where the terms it uses are defined, what it refers to and what refers to it).", { query: { type: "string" } }, ["query"]);
export const T_READ = tool("read", "Read a section of the Code (e.g. section \"s501\" or \"501\"), or one of its subsections (subsection \"c\").", { section: { type: "string" }, subsection: { type: "string" } }, ["section"]);
const T_REL = tool("related", "For one section: the definitions from other sections that apply to it, every cross-reference from it and every section that refers to it, each with a one-line summary.", { section: { type: "string", description: "Section id, e.g. s501." } }, ["section"]);
const T_OUT = tool("outline", "Browse the Code's hierarchy with summaries: \"root\" lists the subtitles; a path like \"subtitle A > chapter 1 > subchapter B\" lists its children down to the sections.", { node: { type: "string" } }, ["node"]);
const T_ENUM = tool("enumerate", "List EVERY section of the Code that matches, with a one-line summary each: by \"term\" (sections whose text contains a word or phrase), by \"refers_to\" (sections that cross-refer to a given section, e.g. s904), or by \"tag\" (one of: definition, tax_or_obligation, exclusion_or_deduction, credit, penalty, procedure_or_deadline, effective_or_transition, coordination, individual, corporation, partnership, trust_or_estate, exempt_org, foreign, employer, general).", { by: { type: "string", enum: ["term", "refers_to", "tag"] }, value: { type: "string" } }, ["by", "value"]);

export const SYS = `You answer questions about the U.S. Internal Revenue Code (Title 26 of the U.S. Code, statutory text current through December 2026), using only what you read through your tools or what you are given; do not rely on memory. The Code is about 2.7 million tokens, far too large to read whole; your context is limited to 60,000 tokens and 12 tool calls, so search and read selectively. When a question concerns several provisions, find and cover each. When it asks which sections have some property, try to find every one and list them all by number. If the Code does not answer the question, say so plainly instead of guessing. Final answer: at most 200 words (a list of sections may be longer). Support each claim by citing the section as § <number> (with subsection, e.g. § 501(c)(3)) followed by a short verbatim quote from that section in double quotes.`;

export async function agent(model: string, first: string, tools: any[], handle: (name: string, input: any) => Promise<string>, step: string, qid: string) {
  const messages: any[] = [{ role: "user", content: first }];
  let turns = 0, toolCalls = 0, inProc = 0, outTok = 0, usd = 0, ctx = 0, forced = false, answer = ""; const calls: string[] = [];
  while (true) {
    turns++; guard("anthropic", model.includes("sonnet") ? 0.15 : 0.01, step);
    const final = forced || toolCalls >= MAX_TOOLS || !tools.length;
    const r: any = await claude().messages.create({ model, max_tokens: 6000, system: SYS, ...(tools.length ? { tools, tool_choice: final ? { type: "none" } : { type: "auto" } } : {}),
      messages, output_config: { effort: "medium" }, cache_control: { type: "ephemeral" } } as any);
    const u = r.usage; const c = usageCost(model, u); usd += c;
    ctx = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0); inProc += ctx; outTok += u.output_tokens ?? 0;
    record("anthropic", step, c, { q: qid, turn: turns, ctx, out: u.output_tokens, stop: r.stop_reason, model: r.model });
    messages.push({ role: "assistant", content: r.content });
    if (r.stop_reason !== "tool_use" || turns > MAX_TOOLS + 3) { answer = r.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n").trim(); break; }
    const results: any[] = [];
    for (const b of r.content.filter((b: any) => b.type === "tool_use")) {
      toolCalls++; calls.push(`${b.name}(${JSON.stringify(b.input).slice(0, 120)})`);
      let out: string;
      if (toolCalls > MAX_TOOLS) out = "[Not run: the 12-tool-call budget is used up.]";
      else { try { out = await handle(b.name, b.input); } catch (e: any) { if (/Techo/.test(e.message)) throw e; out = `Error: ${e.message}`; } }
      results.push({ type: "tool_result", tool_use_id: b.id, content: out });
    }
    const pending = results.reduce((s: number, x: any) => s + Math.ceil(x.content.length / 3.5), 0);
    if (ctx + pending > CTX_SOFT || toolCalls >= MAX_TOOLS) {
      forced = true;
      if (ctx + pending > CTX_CAP) results.forEach((x: any) => (x.content = "[Not shown: the 60,000-token context budget would be exceeded.]"));
      results.push({ type: "text", text: "Budget nearly exhausted. Answer now with what you have read; no more tool calls." });
    }
    messages.push({ role: "user", content: results });
  }
  return { answer, turns, tool_calls: toolCalls, input_tokens_processed: inProc, final_context: ctx, output_tokens: outTok, usd: +usd.toFixed(5), forced, calls };
}

export async function runOne(q: any, arm: string, reader: string) {
  const model = MODELS[reader]; const step = `d3-${ROUND}-${arm}-${reader}`;
  const j: J = { usd: 0, calls: 0, passed: 0, seen: 0 }; const t0 = performance.now();
  const first = `Question: ${q.q}`;
  let res: any;
  if (arm === "A1") {
    const hits = await hybrid(q.q, 10);
    res = await agent(model, `Passages retrieved from the Code:\n${hits.map((c) => `<passage where="${where(c)}">\n${c.text}\n</passage>`).join("\n")}\n\n${first}`, [], async () => "", step, q.id);
  } else if (arm === "A" || arm === "AJ") {
    res = await agent(model, first, [T_SEARCH, T_READ], async (name, inp) => {
      if (name === "read") return read(inp.section, inp.subsection);
      const query = String(inp.query ?? "");
      let hits = await hybrid(query, arm === "AJ" ? 30 : 8);
      if (arm === "AJ") { hits = jevRank(`${query}  (overall question: ${q.q})`, hits, j).slice(0, 8); if (!hits.length) return "No passage in the Code is relevant to this query."; }
      return hits.map((c, i) => `${i + 1}. [${c.id}] ${where(c)}\n    «${body(c)}»`).join("\n");
    }, step, q.id);
  } else if (arm === "C" || arm === "D") {
    const tools = arm === "D" ? [T_SEARCH_C, T_READ, T_REL, T_OUT, T_ENUM] : [T_SEARCH_C, T_READ, T_REL];
    res = await agent(model, first, tools, async (name, inp) => {
      if (name === "read") return read(inp.section, inp.subsection);
      if (name === "related") return related(String(inp.section ?? "").replace(/^§\s*/, "").replace(/^(\d)/, "s$1"));
      if (name === "outline") return outline(String(inp.node ?? "root"));
      if (name === "enumerate") return enumerate(String(inp.by ?? ""), String(inp.value ?? ""));
      const query = String(inp.query ?? ""); const hits = await hybrid(query, 8);
      return hits.map((c, i) => `${i + 1}. [${c.id}] ${where(c)}\n    «${body(c, 700)}»\n${structure(c)}`).join("\n");
    }, step, q.id);
  } else throw new Error(`Brazo desconocido ${arm}`);
  return { round: ROUND, v: V, q: q.id, category: q.category, arm, reader, ...res, jev_usd: +j.usd.toFixed(6), jev_calls: j.calls, jev_seen: j.seen, jev_passed: j.passed, ms: Math.round(performance.now() - t0) };
}

// ---------------- main ----------------
// Solo al ejecutar arms.ts directamente (D4 importa las piezas de arriba).
if (process.argv[1]?.endsWith("arms.ts")) {
const OUT = R(`results/runs-${ROUND}.jsonl`);
const done = new Set(readJSONL(OUT).map((r: any) => `${r.q}|${r.arm}|${r.reader}`));
const split: Record<string, string> = readJSON(R("eval/split.json")).split; const SET = process.env.SET ?? "cal";
let qs = (readJSON(R("eval/questions.json")).questions as any[]).filter((q) => split[q.id] === SET && (!process.env.ONLY || process.env.ONLY.split(",").includes(q.id)));
if (process.env.LIMIT) { const n = Number(process.env.LIMIT); qs = ["point", "cross", "global", "unanswerable"].flatMap((c) => qs.filter((q) => q.category === c).slice(0, n)); }
const arms = (process.env.ARMS ?? "A1,A,AJ,C,D").split(","); const readers = (process.env.READERS ?? "haiku").split(",");
const jobs = qs.flatMap((q) => readers.flatMap((rd) => arms.map((a) => ({ q, a, rd })))).filter((x) => !done.has(`${x.q.id}|${x.a}|${x.rd}`));
console.error(`${ROUND}: ${jobs.length} ejecuciones (${qs.length} preguntas)`);
await qvec("warm up");
await pool(jobs, Number(process.env.CONC ?? 6), async ({ q, a, rd }) => {
  try {
    const r = await runOne(q, a, rd); appendFileSync(OUT, JSON.stringify(r) + "\n");
    console.error(`${q.id} ${a} ${rd}: ${r.tool_calls} tools, ${r.input_tokens_processed} fichas, ${r.usd} $${r.jev_calls ? ` + Jev ${r.jev_usd}` : ""}${r.forced ? " (forzado)" : ""}`);
  } catch (e: any) { console.error(`${q.id} ${a} ${rd} ERROR ${e.message?.slice(0, 300)}`); if (/Techo/.test(e.message ?? "")) throw e; }
});
}
