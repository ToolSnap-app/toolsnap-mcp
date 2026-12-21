/**
 * Fase D4, paso 2: candidatos amplios para el oro de las globales por tema.
 * El oro NO sale de Jev ni de `enumerate`: aquí solo se junta un conjunto amplio de candidatas con
 * semillas del redactor + búsqueda híbrida de D3 (BM25 + bge-small) con la pregunta, el criterio y tres
 * reformulaciones + BM25 sobre encabezados. Después las leen subagentes Sonnet con el criterio escrito.
 * Uso: npx tsx pool.ts <drafts.json> <outdir>
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { BM25, readJSON } from "../doc-index-d3/lib/common.js";
import { byId, chunks, hybrid, secs, trim } from "../doc-index-d3/arms.js";

const [draftsPath, outDir] = process.argv.slice(2);
const drafts = readJSON(draftsPath).questions as any[];
mkdirSync(outDir, { recursive: true });
const headBM = new BM25(secs.map((s) => `${s.heading} ${s.path.map((p) => p.heading).join(" ")}`));
const numToId = new Map(secs.map((s) => [s.num.toLowerCase(), s.id]));
const PER_QUERY = 25, CAP = 110;

const summary: any[] = [];
for (const d of drafts) {
  const order: string[] = []; const add = (id: string) => { if (id && byId.has(id) && !order.includes(id)) order.push(id); };
  for (const n of d.seeds) add(numToId.get(String(n).toLowerCase().replace(/^§\s*/, ""))!);
  const queries = [d.q, d.criterion, ...d.queries];
  const perQ: string[][] = [];
  for (const q of queries) { const ids: string[] = []; for (const c of await hybrid(q, 120)) { if (!ids.includes(c.sec)) ids.push(c.sec); if (ids.length >= PER_QUERY) break; } perQ.push(ids); }
  for (const q of queries) perQ.push(headBM.search(q, 12).map((h) => secs[h.i].id));
  // Intercalar las listas para que ninguna consulta acapare el tope.
  for (let r = 0; r < PER_QUERY && order.length < CAP; r++) for (const l of perQ) if (l[r] && order.length < CAP) add(l[r]);
  // Extracto por candidata: principio de la sección + los 2 trozos que más se parecen al tema (BM25 local).
  const qtext = queries.join(" ");
  const lines: string[] = [`# ${d.id}: ${d.q}`, `Criterion: ${d.criterion}`, `Candidates: ${order.length}`, ""];
  for (const id of order) {
    const s = byId.get(id)!; const cs = chunks.filter((c) => c.sec === id);
    const bm = new BM25(cs.map((c) => c.text)); const best = bm.search(qtext, 2).map((h) => cs[h.i]).filter((c) => c !== cs[0]);
    const flat = (t: string) => t.split("\n").slice(1).join(" ").replace(/\s+/g, " ");
    lines.push(`=== § ${s.num}. ${s.heading}  [${s.path.map((p) => `${p.level} ${p.num}`).join(" > ")}]  (${s.tokens} tokens; full text in text/${s.num}.txt)`);
    lines.push(trim(flat(cs[0]?.text ?? s.text), 900));
    for (const c of best) lines.push(`  …(${c.label}) ${trim(flat(c.text), 700)}`);
    lines.push("");
  }
  writeFileSync(path.join(outDir, `${d.id}.txt`), lines.join("\n"));
  summary.push({ id: d.id, candidates: order.length, seeds: d.seeds.length, chars: lines.join("\n").length });
  console.error(`${d.id}: ${order.length} candidatas`);
}
writeFileSync(path.join(outDir, "_pools.json"), JSON.stringify(summary, null, 1));
