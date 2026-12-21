/**
 * Fase D4, paso 2: congelar las globales por tema y elegir las preguntas de D3 que entran.
 *   - Tema (GT): borradores del redactor ciego + etiquetas de los lectores del oro + revisión.
 *     gold = "in" tras la revisión; acceptable = "doubtful" (no puntúan en contra de nadie).
 *     Se quedan las que tienen entre 3 y 40 secciones en el oro.
 *   - De D3, tal cual: GH (globales por encabezado), GL (remiten a / usan el término), control P/T (12+12 al azar),
 *     S (sin respuesta). Solo las de prueba de D3, más las 2 de encabezado de calibración para la calibración.
 * Uso: npx tsx freeze.ts <drafts.json> <labels-dir> <review.json>
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { readJSON, rng, shuffle, writeJSON } from "../doc-index-d3/lib/common.js";
import { byId } from "../doc-index-d3/arms.js";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const [draftsPath, labelsDir, reviewPath] = process.argv.slice(2);
const SEED = 20261222;
const drafts = readJSON(draftsPath).questions as any[];
const review: Record<string, { in_to_doubt?: string[]; out_to_doubt?: string[]; doubt_to_in?: string[]; doubt_to_out?: string[] }> = existsSync(reviewPath) ? readJSON(reviewPath) : {};
const id = (n: string) => `s${String(n).replace(/^§\s*/, "").replace(/^s/, "")}`;

const theme: any[] = []; const dropped: any[] = [];
// Solo entran las revisadas (_plan.json): fuera las que el propio redactor marcó como delatadas por el encabezado
// (TH10, TH12, TH13, TH47, TH49, TH50), las demasiado amplias (TH37, TH42, TH45) y las de oro fuera de 3-30.
const reviewed = new Set(Object.keys(readJSON(path.join(path.dirname(reviewPath), "review/_plan.json"))));
for (const d of drafts) {
  if (!reviewed.has(d.id)) { dropped.push({ id: d.id, why: "fuera de la revisión (encabezado delator, demasiado amplia u oro fuera de 3-30)" }); continue; }
  const p = path.join(labelsDir, `${d.id}.json`); if (!existsSync(p)) { dropped.push({ id: d.id, why: "sin etiquetas" }); continue; }
  const L = JSON.parse(readFileSync(p, "utf8"));
  const gold = new Set<string>((L.in ?? []).map(id)); const acc = new Set<string>((L.doubtful ?? []).map(id));
  const r = review[d.id] ?? {};
  for (const x of r.in_to_doubt ?? []) { gold.delete(id(x)); acc.add(id(x)); }
  for (const x of r.out_to_doubt ?? []) acc.add(id(x));
  for (const x of r.doubt_to_in ?? []) { acc.delete(id(x)); gold.add(id(x)); }
  for (const x of r.doubt_to_out ?? []) acc.delete(id(x));
  for (const x of gold) acc.delete(x);
  const bad = [...gold, ...acc].filter((x) => !byId.has(x)); if (bad.length) throw new Error(`${d.id}: secciones inexistentes ${bad}`);
  if (gold.size < 3 || gold.size > 40) { dropped.push({ id: d.id, why: `oro de ${gold.size}` }); continue; }
  theme.push({ id: d.id, category: "global", kind: "theme", group: "GT", style: d.style, q: d.q, criterion: d.criterion, answer: `Sections meeting: ${d.criterion}`,
    gold: [...gold].sort(), acceptable: [...acc].sort(), property: { kind: "theme" }, label_note: L.note ?? "", added_by_labeler: (L.added ?? []).map(id) });
}
const r = rng(SEED); const sh = shuffle(theme, r);
const nCal = Math.min(10, Math.round(sh.length / 4));
const split: Record<string, string> = {}; sh.forEach((q, i) => (split[q.id] = i < nCal ? "cal" : "test"));

// Preguntas de D3 que entran (solo prueba, salvo las 2 GH de calibración para calibrar).
const d3 = readJSON(path.join(HERE, "../doc-index-d3/eval/questions.json")).questions as any[];
const d3split: Record<string, string> = readJSON(path.join(HERE, "../doc-index-d3/eval/split.json")).split;
const d3pick: Record<string, { group: string; set: string }> = {};
for (const q of d3) {
  const s = d3split[q.id];
  if (q.category === "global" && q.kind === "heading_group") d3pick[q.id] = { group: "GH", set: s };
  else if (q.category === "global" && s === "test") d3pick[q.id] = { group: "GL", set: "test" };
  else if (q.category === "unanswerable" && s === "test") d3pick[q.id] = { group: "S", set: "test" };
}
for (const cat of ["point", "cross"]) for (const q of shuffle(d3.filter((x) => x.category === cat && d3split[x.id] === "test"), rng(SEED + (cat === "point" ? 1 : 2))).slice(0, 12)) d3pick[q.id] = { group: "CTRL", set: "test" };

writeJSON(path.join(HERE, "eval/questions.json"), { frozen: new Date().toISOString(), seed: SEED, note: "GT nuevas; las de D3 se leen de ../doc-index-d3/eval/questions.json por id", theme, d3: d3pick, split, dropped });
const sizes = theme.map((q) => q.gold.length).sort((a, b) => a - b);
console.log(`GT: ${theme.length} (cal ${nCal}, prueba ${theme.length - nCal}); descartadas ${dropped.length}; oro mediana ${sizes[Math.floor(sizes.length / 2)]}, ${sizes[0]}-${sizes.at(-1)}; dudosas en total ${theme.reduce((s, q) => s + q.acceptable.length, 0)}`);
console.log(`D3: ${Object.entries(d3pick).reduce((m: any, [, v]) => ((m[`${v.group}/${v.set}`] = (m[`${v.group}/${v.set}`] ?? 0) + 1), m), {}) && JSON.stringify(Object.values(d3pick).reduce((m: any, v) => ((m[`${v.group}/${v.set}`] = (m[`${v.group}/${v.set}`] ?? 0) + 1), m), {}))}`);
