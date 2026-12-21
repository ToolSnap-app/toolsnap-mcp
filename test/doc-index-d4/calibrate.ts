/**
 * Fase D4, calibración de sweep, SOLO con las 10 globales por tema de calibración.
 * Barre cada pregunta (nouls de Haiku a partir del texto de la pregunta) con la ventana W y mide, contra el oro,
 * precisión y cobertura del barrido solo (sin lector) a varios umbrales. Las dudosas no cuentan ni a favor ni en contra.
 * Uso: ./d4.sh calibrate.ts [W] [ONLY=TH03,…]   → results/calibration.jsonl (acumulativo)
 */
import { appendFileSync } from "node:fs";
import path from "node:path";
import { readJSONL } from "../doc-index-d3/lib/common.js";
import { loadQuestions } from "./run.js";
import { sweepScores, toNouls } from "./sweep.js";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const W = Number(process.argv[2] ?? 4000);
const OUT = path.join(HERE, "results/calibration.jsonl");
const done = new Set(readJSONL(OUT).map((r: any) => `${r.q}|${r.window}`));
let qs = loadQuestions("cal", ["GT"]); if (process.env.ONLY) qs = qs.filter((q) => process.env.ONLY!.split(",").includes(q.id));
const THR = [0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9];
for (const q of qs) {
  if (done.has(`${q.id}|${W}`)) continue;
  const t0 = performance.now();
  // Mismos nouls para todas las ventanas: se reutilizan los de la primera ejecución de esa pregunta.
  const prev = readJSONL(OUT).find((r: any) => r.q === q.id);
  const n = prev ? prev.nouls : (await toNouls(q.q, "d4-cal")).n;
  const s = await sweepScores(n, W, "d4-cal-jev");
  const gold = new Set<string>(q.gold), acc = new Set<string>(q.acceptable);
  const at = THR.map((t) => {
    const hit = Object.entries(s.scores).filter(([, v]) => v >= t).map(([id]) => id).filter((id) => !acc.has(id));
    const tp = hit.filter((id) => gold.has(id)).length;
    return { t, returned: hit.length, precision: hit.length ? +(tp / hit.length).toFixed(3) : 0, recall: +(tp / gold.size).toFixed(3) };
  });
  const goldRank = [...gold].map((id) => s.scores[id] ?? -1).sort((a, b) => b - a);
  appendFileSync(OUT, JSON.stringify({ q: q.id, window: W, nouls: n, calls: s.calls, failed: s.failed, status_429: s.status_429, jev_usd: s.jev_usd, wall_ms: s.wall_ms, ms: Math.round(performance.now() - t0), gold_scores: goldRank, at }) + "\n");
  console.log(`${q.id} W=${W}: ${s.calls} llamadas, ${s.failed} fallos, ${s.status_429} 429, ${s.jev_usd} $, ${(s.wall_ms / 1000).toFixed(0)} s | ${at.map((a) => `${a.t}: ${a.returned} P${a.precision} R${a.recall}`).join(" | ")}`);
}
