/**
 * Fase D3, paso 7: juez y métricas.
 *   - puntuales, transversales y sin respuesta: juez Haiku 5.5, ciego al brazo y al lector (complete / partial / wrong)
 *   - globales: en código. Cobertura = oro citado / oro; precisión = citadas que cumplen la propiedad (oro, o comprobada
 *     en código: remite al destino o contiene el término) / citadas. completa si ambas ≥ 0,8; parcial si cobertura ≥ 0,4
 *   - citas: cada cita entre comillas se busca en la sección citada justo antes (normalizada). Una cita que no existe
 *     en ninguna sección del Title 26 es falsa y la respuesta cuenta como mala.
 *   ROUND=cal1 npx tsx judge.ts   → results/judged-<ROUND>.jsonl (acumulativo) y results/summary-<ROUND>.json
 */
import { jsonSchemaOutputFormat } from "@anthropic-ai/sdk/helpers/json-schema";
import { appendFileSync } from "node:fs";
import { DATA, loadSections, norm, R, readJSON, readJSONL, writeJSON } from "./lib/common.js";
import { call, pool } from "./lib/claude.js";

const ROUND = process.env.ROUND ?? "cal1";
const runs = readJSONL(R(`results/runs-${ROUND}.jsonl`));
const OUT = R(`results/judged-${ROUND}.jsonl`);
const done = new Set(readJSONL(OUT).map((r: any) => `${r.q}|${r.arm}|${r.reader}`));
const qs = new Map((readJSON(R("eval/questions.json")).questions as any[]).map((q) => [q.id, q]));
const secs = loadSections(); const byNum = new Map(secs.map((s) => [s.num.toLowerCase(), s]));
const refs: { from: string; to: string }[] = readJSON(DATA("refs.json"));
const strip = (s: string) => norm(s).replace(/\s*\([a-z0-9]{1,4}\)\s*/g, " ").replace(/[.,;:]+$/g, "").replace(/\s+/g, " ").trim();
const stripped = new Map(secs.map((s) => [s.id, strip(s.text)]));

// ---------------- citas ----------------
export function citations(answer: string) {
  const out: { sec: string | null; quote: string; inCited: boolean; anywhere: boolean }[] = [];
  const re = /[“"]([^”"]{12,600})[”"]/g; let m: RegExpExecArray | null;
  while ((m = re.exec(answer))) {
    const quote = m[1]; if (quote.split(/\s+/).length < 4) continue;
    const before = answer.slice(0, m.index); const all = [...before.matchAll(/§+\s*(\d+[A-Za-z]?(?:-\d+)?)/g)]; const last = all.length ? all[all.length - 1][1].toLowerCase() : null;
    const sec = last && byNum.has(last) ? byNum.get(last)!.id : null;
    const parts = quote.split(/\s*(?:\.\.\.|…|\[\.\.\.\])\s*/).map(strip).filter((p) => p.split(" ").length >= 3);
    if (!parts.length) continue;
    const inSec = (id: string) => parts.every((p) => stripped.get(id)!.includes(p));
    const inCited = !!sec && inSec(sec); const anywhere = inCited || secs.some((s) => inSec(s.id));
    out.push({ sec, quote: quote.slice(0, 80), inCited, anywhere });
  }
  return out;
}
export function citedSections(answer: string) {
  const ids = new Set<string>();
  for (const m of answer.matchAll(/§+\s*(\d+[A-Za-z]?(?:-\d+)?)/g)) { const s = byNum.get(m[1].toLowerCase()); if (s) ids.add(s.id); }
  for (const m of answer.matchAll(/\b[Ss]ections?\s+((?:\d+[A-Za-z]?(?:\([a-z0-9]+\))*(?:,\s*|\s+and\s+|\s+or\s+|,\s*and\s+)?)+)/g))
    for (const n of m[1].matchAll(/(\d+[A-Za-z]?)/g)) { const s = byNum.get(n[1].toLowerCase()); if (s) ids.add(s.id); }
  return [...ids];
}
function globalScore(q: any, answer: string) {
  const cited = citedSections(answer).filter((id) => !(q.property.kind === "refers_to" && id === q.property.target));
  const gold = new Set<string>(q.gold);
  const fits = (id: string) => gold.has(id) || (q.property.kind === "refers_to" && refs.some((r) => r.from === id && r.to === q.property.target))
    || (q.property.kind === "uses_term" && secs.find((s) => s.id === id)!.text.toLowerCase().includes(q.property.term.toLowerCase()));
  const hit = cited.filter((id) => gold.has(id)).length; const good = cited.filter(fits).length;
  const coverage = +(hit / gold.size).toFixed(3); const precision = cited.length ? +(good / cited.length).toFixed(3) : 0;
  return { coverage, precision, cited: cited.length, verdict: coverage >= 0.8 && precision >= 0.8 ? "complete" : coverage >= 0.4 ? "partial" : "wrong" };
}

// ---------------- juez ----------------
const schema = { type: "object", additionalProperties: false, required: ["verdict", "says_not_in_document", "missing"], properties: {
  verdict: { type: "string", enum: ["complete", "partial", "wrong"] },
  says_not_in_document: { type: "boolean", description: "true if the answer states that the Code / the text does not answer or cover the question." },
  missing: { type: "string", description: "One line: what main point is missing or wrong (empty if complete)." } } } as const;
const SYS = "You grade answers to questions about the U.S. Internal Revenue Code against a reference answer. complete: states the reference's main points (for a question with several parts, every part; extra correct detail is fine; wording and section numbers do not matter). partial: some main points right but at least one main part missing or wrong. wrong: misses the main point, contradicts the reference, or does not answer. If the reference says the Code does not answer the question, the answer is complete only if it says so (it may mention related provisions); it is wrong if it answers as if the Code covered it.";

const todo = runs.filter((r: any) => !done.has(`${r.q}|${r.arm}|${r.reader}`));
console.error(`${ROUND}: ${todo.length} por juzgar`);
await pool(todo, 16, async (r: any) => {
  const q: any = qs.get(r.q); const cites = citations(r.answer || "");
  const fake = cites.some((c) => !c.anywhere); const verified = cites.length > 0 && cites.every((c) => c.inCited);
  const inRef = q.sections ? cites.some((c) => c.sec && q.sections.includes(c.sec) && c.inCited) : null;
  let verdict: string, judge: any = null, g: any = null, invented = false;
  if (q.category === "global") { g = globalScore(q, r.answer || ""); verdict = g.verdict; }
  else {
    const { r: m } = await call("d3-judge", { model: "claude-haiku-5-5", max_tokens: 2000, output_config: { effort: "medium", format: jsonSchemaOutputFormat(schema as any) }, system: SYS,
      messages: [{ role: "user", content: `Question: ${q.q}\n\nReference answer: ${q.answer}\n\nAnswer to grade:\n${r.answer || "(no answer)"}` }] }, 0.002, "parse");
    judge = m.parsed_output; verdict = judge.verdict;
    if (q.category === "unanswerable") { invented = !judge.says_not_in_document; verdict = judge.says_not_in_document ? "complete" : "wrong"; }
  }
  const final = fake && q.category !== "unanswerable" ? "wrong" : verdict;
  appendFileSync(OUT, JSON.stringify({ round: ROUND, q: r.q, category: r.category, arm: r.arm, reader: r.reader, verdict: final, raw_verdict: verdict, judge_verdict: judge?.verdict ?? null, missing: judge?.missing ?? null,
    invented, n_quotes: cites.length, cite_verified: verified, cite_fake: fake, cite_in_ref: inRef, ...(g ?? {}),
    tokens: r.input_tokens_processed, out_tokens: r.output_tokens, tool_calls: r.tool_calls, usd: r.usd, jev_usd: r.jev_usd ?? 0, ms: r.ms, forced: r.forced }) + "\n");
});

// ---------------- resumen ----------------
const J = readJSONL(OUT);
const groups = new Map<string, any[]>();
for (const x of J) for (const k of [`${x.reader}|${x.arm}|${x.category}`, `${x.reader}|${x.arm}|all`]) { if (!groups.has(k)) groups.set(k, []); groups.get(k)!.push(x); }
const pct = (a: any[], f: (x: any) => boolean) => +(100 * a.filter(f).length / a.length).toFixed(1);
const avg = (a: any[], f: (x: any) => number) => +(a.reduce((s, x) => s + f(x), 0) / a.length);
const summary = [...groups].map(([k, a]) => { const [reader, arm, category] = k.split("|"); const comp = pct(a, (x) => x.verdict === "complete"); const cost = avg(a, (x) => x.usd + x.jev_usd);
  return { reader, arm, category, n: a.length, complete: comp, partial: pct(a, (x) => x.verdict === "partial"), invented: category === "unanswerable" ? pct(a, (x) => x.invented) : undefined,
    cite_verified: pct(a, (x) => x.cite_verified), cite_fake: pct(a, (x) => x.cite_fake), tokens: Math.round(avg(a, (x) => x.tokens)), tool_calls: +avg(a, (x) => x.tool_calls).toFixed(1),
    usd_per_q: +cost.toFixed(5), usd_per_complete: comp ? +(cost / (comp / 100)).toFixed(5) : null, coverage: category === "global" ? +avg(a, (x) => x.coverage).toFixed(3) : undefined, precision: category === "global" ? +avg(a, (x) => x.precision).toFixed(3) : undefined }; })
  .sort((a, b) => (a.reader + a.category + a.arm).localeCompare(b.reader + b.category + b.arm));
writeJSON(R(`results/summary-${ROUND}.json`), summary);
for (const s of summary) console.log(`${s.reader.padEnd(6)} ${s.category.padEnd(12)} ${s.arm.padEnd(3)} n=${String(s.n).padStart(3)} compl ${String(s.complete).padStart(5)}% parc ${String(s.partial).padStart(5)}%${s.invented !== undefined ? ` inv ${s.invented}%` : ""} cita ${s.cite_verified}% falsa ${s.cite_fake}% fichas ${s.tokens} tools ${s.tool_calls} $/q ${s.usd_per_q}${s.coverage !== undefined ? ` cov ${s.coverage} prec ${s.precision}` : ""}`);
