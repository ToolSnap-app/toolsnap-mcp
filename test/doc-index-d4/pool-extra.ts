/**
 * Fase D4: adjudicación agrupada (al estilo TREC) para corregir el sesgo del oro en las globales por tema.
 * El oro salió de candidatas de búsqueda; una sección verdadera que ninguna búsqueda trajo no está en él, y si un brazo
 * la cita cuenta en contra de su precisión. Aquí se juntan, de TODOS los brazos y sin decir de cuál viene cada una,
 * las secciones citadas en GT que no están ni en el oro ni en las dudosas; un revisor ciego las juzga con el criterio.
 * El análisis da las dos cifras: con el oro congelado (la que decide) y con la agrupada (informativa).
 *   ./d4.sh pool-extra.ts > eval/pooled-todo.json
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { readJSONL } from "../doc-index-d3/lib/common.js";
import { byId } from "../doc-index-d3/arms.js";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const F = JSON.parse(readFileSync(path.join(HERE, "eval/questions.json"), "utf8"));
const J = readJSONL(path.join(HERE, "results/judged-test.jsonl")).filter((x: any) => x.group === "GT");
const out: Record<string, any> = {};
for (const q of F.theme as any[]) {
  if (F.split[q.id] !== "test") continue;
  const known = new Set([...q.gold, ...q.acceptable]);
  const extra = [...new Set(J.filter((x: any) => x.q === q.id).flatMap((x: any) => x.cited_ids ?? []))].filter((id: any) => !known.has(id)).sort();
  if (extra.length) out[q.id] = { q: q.q, criterion: q.criterion, check: extra.map((id: any) => byId.get(id)!.num) };
}
console.log(JSON.stringify(out, null, 1));
