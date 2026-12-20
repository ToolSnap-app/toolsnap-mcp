/**
 * Fase D3, paso 2b: comprueba los borradores en código, elige los cupos, parte y congela.
 *   - puntuales y transversales: cada cita literal existe en su sección (espacios, comillas y guiones normalizados)
 *   - transversales: la sección B no sale entre las 10 primeras de BM25 (por sección) con el texto de la pregunta
 *   - globales: oro de 4 a 16 secciones existentes
 *   - sin respuesta: ningún término ausente aparece en el cuerpo del Title 26
 * Cupos 48/48/40/24; partición estratificada con semilla 20261221: calibración 12/12/10/6, prueba 36/36/30/18.
 *   npx tsx freeze.ts [--dry]   → eval/questions.json, eval/split.json, eval/freeze-report.json
 * Solo imprime recuentos: quien construye el archivo no lee las preguntas de prueba.
 */
import { existsSync } from "node:fs";
import { BM25, loadSections, norm, R, readJSON, rng, shuffle, writeJSON } from "./lib/common.js";

const secs = loadSections(); const byId = new Map(secs.map((s) => [s.id, s]));
const bm = new BM25(secs.map((s) => `${s.heading} ${s.text}`));
const corpusNorm = secs.map((s) => norm(s.text));
const strip = (s: string) => norm(s).replace(/\s*\([a-z0-9]{1,4}\)\s*/g, " ").replace(/\s+/g, " ").trim();
const inSec = (id: string, quote: string) => { const s = byId.get(id); return !!s && strip(s.text).includes(strip(quote)); };

const load = (f: string) => (existsSync(R("eval/drafts", f)) ? readJSON(R("eval/drafts", f)) : []);
const report: any = { rejected: {} as Record<string, string[]> };
const reject = (id: string, why: string) => { (report.rejected[why] ??= []).push(id); };

const gseeds = readJSON(R("eval/seeds/global.json"));
const ok: Record<string, any[]> = { point: [], cross: [], global: [], unanswerable: [] };
for (const q of load("point.json")) {
  if (!byId.has(q.sections?.[0])) { reject(q.id, "point: sección inexistente"); continue; }
  if (!q.quotes?.length || !q.quotes.every((x: any) => inSec(x.section, x.text))) { reject(q.id, "point: cita no literal"); continue; }
  ok.point.push(q);
}
for (const q of [...load("cross-1.json"), ...load("cross-2.json"), ...load("cross-3.json")]) {
  const [a, b] = q.sections ?? [];
  if (!byId.has(a) || !byId.has(b)) { reject(q.id, "cross: sección inexistente"); continue; }
  if (!q.quotes?.length || !q.quotes.every((x: any) => inSec(x.section, x.text)) || !q.quotes.some((x: any) => x.section === b)) { reject(q.id, "cross: cita no literal o sin cita de B"); continue; }
  const top = bm.search(q.q, 10).map((h) => secs[h.i].id);
  if (top.includes(b)) { reject(q.id, "cross: B en el top-10 de BM25"); continue; }
  if (new RegExp(`\\b(section|§)\\s*${byId.get(b)!.num}\\b`, "i").test(q.q)) { reject(q.id, "cross: nombra B"); continue; }
  ok.cross.push(q);
}
for (const q of load("global.json")) {
  const g = (q.gold ?? []).filter((id: string) => byId.has(id));
  if (g.length !== (q.gold ?? []).length || g.length < 4 || g.length > 16) { reject(q.id, "global: oro fuera de 4-16 o inexistente"); continue; }
  // propiedad comprobable en código (para la precisión): la semilla cuyo conjunto de candidatas contiene todo el oro
  const pool = gseeds[q.kind] ?? [];
  const seed = pool.find((s: any) => g.every((id: string) => s.candidates.some((c: any) => c.section === id)));
  if (!seed) { reject(q.id, "global: sin semilla que contenga el oro"); continue; }
  q.property = q.kind === "refers_to" ? { kind: "refers_to", target: seed.target } : q.kind === "uses_term" ? { kind: "uses_term", term: seed.term } : { kind: "heading_group", phrase: seed.phrase };
  q.candidates = seed.candidates.map((c: any) => c.section);
  ok.global.push(q);
}
for (const q of load("unanswerable.json")) {
  const hit = (q.absent_terms ?? []).filter((t: string) => corpusNorm.some((c) => c.includes(norm(t))));
  if (!q.absent_terms?.length || hit.length) { reject(q.id, "unanswerable: término presente en el corpus"); continue; }
  ok.unanswerable.push(q);
}

const QUOTA = { point: 48, cross: 48, global: 40, unanswerable: 24 } as const;
const CAL = { point: 12, cross: 12, global: 10, unanswerable: 6 } as const;
const r = rng(20261221);
const questions: any[] = []; const split: Record<string, "cal" | "test"> = {};
report.available = Object.fromEntries(Object.entries(ok).map(([k, v]) => [k, v.length]));
for (const cat of Object.keys(QUOTA) as (keyof typeof QUOTA)[]) {
  // estratificar también por estilo (o tipo, en globales) para que calibración y prueba se parezcan
  const key = (q: any) => (cat === "global" ? q.kind : q.style);
  const chosen = shuffle(ok[cat], r).slice(0, QUOTA[cat]);
  const groups = new Map<string, any[]>(); for (const q of chosen) { if (!groups.has(key(q))) groups.set(key(q), []); groups.get(key(q))!.push(q); }
  let calLeft = CAL[cat]; const order = [...groups.values()].flatMap((g) => g); // alternar grupos
  const inter: any[] = []; const gs = [...groups.values()]; for (let i = 0; inter.length < order.length; i++) for (const g of gs) if (g[i]) inter.push(g[i]);
  inter.forEach((q, i) => { const id = `${cat[0].toUpperCase()}${String(i + 1).padStart(2, "0")}`; q.id = id; questions.push(q); split[id] = calLeft > 0 && i % Math.round(QUOTA[cat] / CAL[cat]) === 0 ? (calLeft--, "cal") : "test"; });
  // completar calibración si el redondeo se quedó corto
  for (const q of inter) { if (calLeft <= 0) break; if (split[q.id] === "test") { split[q.id] = "cal"; calLeft--; } }
}
report.chosen = Object.fromEntries(Object.keys(QUOTA).map((c) => [c, questions.filter((q) => q.category === c).length]));
report.split = Object.fromEntries(Object.keys(QUOTA).map((c) => [c, { cal: questions.filter((q) => q.category === c && split[q.id] === "cal").length, test: questions.filter((q) => q.category === c && split[q.id] === "test").length }]));
report.short = Object.fromEntries(Object.entries(QUOTA).filter(([c, n]) => ok[c].length < n).map(([c, n]) => [c, n - ok[c].length]));
console.log(JSON.stringify({ ...report, rejected: Object.fromEntries(Object.entries(report.rejected).map(([k, v]: any) => [k, v.length])) }, null, 1));
if (!process.argv.includes("--dry")) {
  if (Object.keys(report.short).length) { console.error("Faltan preguntas: no se congela."); process.exit(1); }
  writeJSON(R("eval/questions.json"), { frozen: new Date().toISOString(), seed: 20261221, questions });
  writeJSON(R("eval/split.json"), { split });
  writeJSON(R("eval/freeze-report.json"), report);
}
