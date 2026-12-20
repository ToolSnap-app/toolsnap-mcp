// Fase D3: desglose de las globales por tipo y uso de herramientas en D; costes por respuesta completa.
import { R, readJSON, readJSONL } from "./lib/common.js";
const ROUND = process.env.ROUND ?? "test"; const reader = process.env.READER ?? "haiku";
const qs = new Map((readJSON(R("eval/questions.json")).questions as any[]).map((q) => [q.id, q]));
const J = readJSONL(R(`results/judged-${ROUND}.jsonl`)).filter((x: any) => x.reader === reader);
const runs = new Map(readJSONL(R(`results/runs-${ROUND}.jsonl`)).filter((x: any) => x.reader === reader).map((r: any) => [`${r.q}|${r.arm}`, r]));
for (const kind of ["refers_to", "uses_term", "heading_group"]) {
  const row: string[] = [];
  for (const arm of ["A1", "A", "AJ", "C", "D"]) { const a = J.filter((x: any) => x.arm === arm && qs.get(x.q).kind === kind); row.push(`${arm} ${a.filter((x: any) => x.verdict === "complete").length}/${a.length} cov ${(a.reduce((s: number, x: any) => s + x.coverage, 0) / a.length).toFixed(2)}`); }
  console.log(kind.padEnd(14), row.join(" | "));
}
const tools: Record<string, number> = {}; let enumQ = 0;
for (const [k, r] of runs) if (k.endsWith("|D")) { let used = false; for (const c of r.calls) { const n = c.split("(")[0] + (c.startsWith("enumerate") ? ":" + (c.match(/"by":"(\w+)"/)?.[1] ?? "") : ""); tools[n] = (tools[n] ?? 0) + 1; if (c.startsWith("enumerate")) used = true; } if (used) enumQ++; }
console.log("D: llamadas por herramienta", tools, "preguntas con enumerate", enumQ);
const gD = J.filter((x: any) => x.arm === "D" && x.category === "global");
const withE = gD.filter((x: any) => runs.get(`${x.q}|D`).calls.some((c: string) => c.startsWith("enumerate")));
console.log("globales D con enumerate:", withE.length, "completas", withE.filter((x: any) => x.verdict === "complete").length, "; sin enumerate:", gD.length - withE.length, "completas", gD.filter((x: any) => x.verdict === "complete").length - withE.filter((x: any) => x.verdict === "complete").length);
for (const cat of ["global", "cross", "point", "all"]) {
  const row: string[] = [];
  for (const arm of ["A1", "A", "AJ", "C", "D"]) { const a = J.filter((x: any) => x.arm === arm && (cat === "all" || x.category === cat)); const c = a.filter((x: any) => x.verdict === "complete").length / a.length; const usd = a.reduce((s: number, x: any) => s + x.usd + x.jev_usd, 0) / a.length; row.push(`${arm} ${(usd / c * 1000).toFixed(2)} m$`); }
  console.log(`$ por completa ${cat.padEnd(7)}`, row.join(" | "));
}
