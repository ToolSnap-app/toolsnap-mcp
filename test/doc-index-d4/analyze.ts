/**
 * Fase D4: tablas. Une lo juzgado en D4 (results/judged-test.jsonl) con lo ya medido en D3 para AJ y D sobre las
 * mismas preguntas de D3 (../doc-index-d3/results/judged-test.jsonl, lector Haiku). Aplica la regla de FASE-D4.
 *   ./d4.sh analyze.ts [ROUND=test] [POOLED=eval/pooled.json]
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { readJSONL, writeJSON } from "../doc-index-d3/lib/common.js";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const ROUND = process.env.ROUND ?? "test";
const F = JSON.parse(readFileSync(path.join(HERE, "eval/questions.json"), "utf8"));
const d4 = readJSONL(path.join(HERE, `results/judged-${ROUND}.jsonl`)).filter((x: any) => x.reader === "haiku");
const runs = new Map(readJSONL(path.join(HERE, `results/runs-${ROUND}.jsonl`)).map((r: any) => [`${r.q}|${r.arm}`, r]));
const d3 = ROUND === "test" ? readJSONL(path.join(HERE, "../doc-index-d3/results/judged-test.jsonl")).filter((x: any) => x.reader === "haiku" && F.d3[x.q] && ["AJ", "D"].includes(x.arm)) : [];
const d3runs = ROUND === "test" ? new Map(readJSONL(path.join(HERE, "../doc-index-d3/results/runs-test.jsonl")).filter((r: any) => r.reader === "haiku").map((r: any) => [`${r.q}|${r.arm}`, r])) : new Map();
// Un barrido servido desde la caché (misma pregunta convertida igual que en otro brazo) no costó ni tardó en esa ejecución:
// se le suma el coste y la pared reales del barrido original, para comparar coste y latencia como si no hubiera caché.
function real(x: any) {
  const r: any = runs.get(`${x.q}|${x.arm}`); let usd = x.usd, ms = x.ms;
  for (const s of r?.sweeps ?? []) if (s.cached) { const f = path.join(HERE, `results/sweep-cache/${s.key}.json`); if (existsSync(f)) { const c = JSON.parse(readFileSync(f, "utf8")); usd += c.jev_usd; ms += c.wall_ms; } }
  return { usd, ms };
}
const rows = [...d4.map((x: any) => ({ ...x, ...real(x), src: "D4" })),
  ...d3.filter((x: any) => !d4.some((y: any) => y.q === x.q && y.arm === x.arm)).map((x: any) => ({ ...x, group: F.d3[x.q].group, usd: x.usd + (x.jev_usd ?? 0), ms: d3runs.get(`${x.q}|${x.arm}`)?.ms ?? null, sweeps: 0, src: "D3" }))];

// Precisión «agrupada» (opcional): secciones citadas fuera del oro y de las dudosas, juzgadas después a ciegas.
const pooled: Record<string, Record<string, string>> = process.env.POOLED && existsSync(process.env.POOLED) ? JSON.parse(readFileSync(process.env.POOLED, "utf8")) : {};
const theme = new Map((F.theme as any[]).map((q) => [q.id, q]));
function pooledPrecision(x: any) {
  const q = theme.get(x.q); if (!q || !x.cited_ids) return null;
  const ok = (id: string) => q.gold.includes(id) || q.acceptable.includes(id) || ["in", "doubtful"].includes(pooled[x.q]?.[id] ?? "");
  const p = x.cited_ids.length ? x.cited_ids.filter(ok).length / x.cited_ids.length : 0;
  return { p, complete: x.coverage >= 0.8 && p >= 0.8 };
}

const med = (a: number[]) => { const s = a.filter((v) => v != null).sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };
const pct = (a: any[], f: (x: any) => boolean) => (a.length ? +(100 * a.filter(f).length / a.length).toFixed(1) : null);
const avg = (a: any[], f: (x: any) => number) => (a.length ? +(a.reduce((s, x) => s + f(x), 0) / a.length).toFixed(4) : null);
const table: any[] = [];
for (const g of ["GT", "GH", "GL", "CTRL", "S", "ALL"]) for (const arm of ["AJ", "D", "E", "EN"]) {
  const a = rows.filter((x: any) => x.arm === arm && (g === "ALL" || x.group === g)); if (!a.length) continue;
  const pp = a.map(pooledPrecision).filter(Boolean) as any[];
  table.push({ group: g, arm, n: a.length, src: [...new Set(a.map((x: any) => x.src))].join("+"), complete: pct(a, (x) => x.verdict === "complete"), partial: pct(a, (x) => x.verdict === "partial"),
    coverage: g.startsWith("G") ? avg(a, (x) => x.coverage) : undefined, precision: g.startsWith("G") ? avg(a, (x) => x.precision) : undefined,
    complete_pooled: Object.keys(pooled).length && g === "GT" ? pct(pp, (x) => x.complete) : undefined,
    invented: g === "S" ? pct(a, (x) => x.invented) : undefined, cite_fake: pct(a, (x) => x.cite_fake), usd_q: avg(a, (x) => x.usd), ms_p50: med(a.map((x: any) => x.ms)),
    sweeps_q: avg(a, (x) => x.sweeps ?? 0), tokens: Math.round(avg(a, (x) => x.tokens) ?? 0) });
}
writeJSON(path.join(HERE, `results/summary-${ROUND}.json`), table);
for (const t of table) console.log(`${t.group.padEnd(4)} ${t.arm.padEnd(2)} n=${String(t.n).padStart(3)} ${t.src.padEnd(5)} compl ${String(t.complete).padStart(5)}% parc ${String(t.partial).padStart(5)}%${t.coverage != null ? ` cov ${t.coverage} prec ${t.precision}` : ""}${t.complete_pooled != null ? ` compl(agrup) ${t.complete_pooled}%` : ""}${t.invented != null ? ` inv ${t.invented}%` : ""} falsa ${t.cite_fake}% $/q ${t.usd_q} p50 ${t.ms_p50 ? (t.ms_p50 / 1000).toFixed(0) + "s" : "-"} barridos/q ${t.sweeps_q} fichas ${t.tokens}`);

// Barrido solo (sin lector) en GT: P y R del primer barrido de E con el umbral congelado, contra el oro.
const thr = Number(process.env.SWEEP_THR ?? 0.5); const sw: any[] = [];
for (const q of F.theme as any[]) for (const arm of ["E", "EN"]) {
  const r: any = runs.get(`${q.id}|${arm}`); const k = r?.sweeps?.[0]?.key; if (!k) continue;
  const f = path.join(HERE, `results/sweep-cache/${k}.json`); if (!existsSync(f)) continue;
  const s = JSON.parse(readFileSync(f, "utf8")); const hit = Object.entries(s.scores).filter(([, v]: any) => v >= thr).map(([id]) => id).filter((id) => !q.acceptable.includes(id));
  const tp = hit.filter((id) => q.gold.includes(id)).length; sw.push({ q: q.id, arm, returned: hit.length, p: hit.length ? tp / hit.length : 0, r: tp / q.gold.length, usd: s.jev_usd, wall: s.wall_ms });
}
if (sw.length) console.log(`\nBarrido solo (GT, primer barrido, umbral ${thr}): n=${sw.length} P media ${avg(sw, (x) => x.p)} R media ${avg(sw, (x) => x.r)} devueltas mediana ${med(sw.map((x) => x.returned))}; Jev ${avg(sw, (x) => x.usd)} $/barrido, pared mediana ${((med(sw.map((x) => x.wall)) ?? 0) / 1000).toFixed(0)} s`);
