/**
 * Fase D4: juez y métricas, con la lógica de D3.
 *   - Globales por tema (GT): cobertura = oro citado / oro; precisión = citadas que están en el oro o en las dudosas / citadas
 *     (las dudosas no cuentan en contra). Completa si las dos llegan a 0,8; parcial si la cobertura llega a 0,4.
 *   - Globales de D3 (GH, GL): globalScore de D3 tal cual.
 *   - Puntuales, transversales y sin respuesta: el juez Haiku de D3, con el mismo texto.
 *   - Citas: comprobador de D3. Una cita falsa hace mala la respuesta (salvo en sin respuesta).
 * Uso: ./d4.sh judge.ts   (ROUND=cal|test) → results/judged-<ROUND>.jsonl
 */
import { jsonSchemaOutputFormat } from "@anthropic-ai/sdk/helpers/json-schema";
import { appendFileSync } from "node:fs";
import path from "node:path";
import { DATA, loadSections, readJSON, readJSONL } from "../doc-index-d3/lib/common.js";
import { call, pool } from "../doc-index-d3/lib/claude.js";
import { citations, citedSections } from "../doc-index-d3/lib/cite.js";
import { loadQuestions } from "./run.js";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const ROUND = process.env.ROUND ?? "cal";
const runs = readJSONL(path.join(HERE, `results/runs-${ROUND}.jsonl`));
const OUT = path.join(HERE, `results/judged-${ROUND}.jsonl`);
const done = new Set(readJSONL(OUT).map((r: any) => `${r.q}|${r.arm}|${r.reader}`));
const qs = new Map([...loadQuestions("cal", ["GT", "GH", "GL", "CTRL", "S"]), ...loadQuestions("test", ["GT", "GH", "GL", "CTRL", "S"])].map((q) => [q.id, q]));
const secs = loadSections(); const refs: { from: string; to: string }[] = readJSON(DATA("refs.json"));

export function globalScore(q: any, answer: string) {
  const cited = citedSections(answer).filter((id) => !(q.property.kind === "refers_to" && id === q.property.target));
  const gold = new Set<string>(q.gold); const ok = new Set<string>([...q.gold, ...(q.acceptable ?? [])]);
  const fits = (id: string) => ok.has(id) || (q.property.kind === "refers_to" && refs.some((r) => r.from === id && r.to === q.property.target))
    || (q.property.kind === "uses_term" && secs.find((s) => s.id === id)!.text.toLowerCase().includes(q.property.term.toLowerCase()));
  const hit = cited.filter((id) => gold.has(id)).length; const good = cited.filter(fits).length;
  const coverage = +(hit / gold.size).toFixed(3); const precision = cited.length ? +(good / cited.length).toFixed(3) : 0;
  return { coverage, precision, cited: cited.length, cited_ids: cited, verdict: coverage >= 0.8 && precision >= 0.8 ? "complete" : coverage >= 0.4 ? "partial" : "wrong" };
}

const schema = { type: "object", additionalProperties: false, required: ["verdict", "says_not_in_document", "missing"], properties: {
  verdict: { type: "string", enum: ["complete", "partial", "wrong"] },
  says_not_in_document: { type: "boolean", description: "true if the answer states that the Code / the text does not answer or cover the question." },
  missing: { type: "string", description: "One line: what main point is missing or wrong (empty if complete)." } } } as const;
const SYS = "You grade answers to questions about the U.S. Internal Revenue Code against a reference answer. complete: states the reference's main points (for a question with several parts, every part; extra correct detail is fine; wording and section numbers do not matter). partial: some main points right but at least one main part missing or wrong. wrong: misses the main point, contradicts the reference, or does not answer. If the reference says the Code does not answer the question, the answer is complete only if it says so (it may mention related provisions); it is wrong if it answers as if the Code covered it.";

if (process.argv[1]?.endsWith("judge.ts")) {
  const todo = runs.filter((r: any) => !done.has(`${r.q}|${r.arm}|${r.reader}`));
  console.error(`${ROUND}: ${todo.length} por juzgar`);
  await pool(todo, 12, async (r: any) => {
    const q: any = qs.get(r.q); const cites = citations(r.answer || "");
    const fake = cites.some((c) => !c.anywhere); const verified = cites.length > 0 && cites.every((c) => c.inCited);
    let verdict: string, judge: any = null, g: any = null, invented = false;
    if (q.category === "global") { g = globalScore(q, r.answer || ""); verdict = g.verdict; }
    else {
      const { r: m } = await call("d4-judge", { model: "claude-haiku-5-5", max_tokens: 2000, output_config: { effort: "medium", format: jsonSchemaOutputFormat(schema as any) }, system: SYS,
        messages: [{ role: "user", content: `Question: ${q.q}\n\nReference answer: ${q.answer}\n\nAnswer to grade:\n${r.answer || "(no answer)"}` }] }, 0.002, "parse");
      judge = m.parsed_output; verdict = judge.verdict;
      if (q.category === "unanswerable") { invented = !judge.says_not_in_document; verdict = judge.says_not_in_document ? "complete" : "wrong"; }
    }
    const final = fake && q.category !== "unanswerable" ? "wrong" : verdict;
    appendFileSync(OUT, JSON.stringify({ round: ROUND, q: r.q, group: q.group, category: q.category, kind: q.kind ?? null, arm: r.arm, reader: r.reader, verdict: final, raw_verdict: verdict,
      judge_verdict: judge?.verdict ?? null, missing: judge?.missing ?? null, invented, n_quotes: cites.length, cite_verified: verified, cite_fake: fake, ...(g ?? {}),
      tokens: r.input_tokens_processed, tool_calls: r.tool_calls, usd: r.usd_total, ms: r.ms, sweeps: (r.sweeps ?? []).length, sweep_ms: (r.sweeps ?? []).reduce((s: number, x: any) => s + x.ms, 0), forced: r.forced }) + "\n");
  });
  console.error("hecho");
}
