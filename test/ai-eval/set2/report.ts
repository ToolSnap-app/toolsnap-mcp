/**
 * Fase 5 — step 4/5: tables from the measure runs.
 *
 *   npx tsx test/ai-eval/set2/report.ts <results-test-jev.json> [<results-test-haiku.json>]
 *
 * Prints, per tool and judge: first-position and top-3 accuracy (doc_find),
 * correct answers, citations on the right page, no-answer behaviour, Spanish vs
 * English, fields (doc_extract), real tokens and COGS per call (mean, max),
 * latency (p50/p90/max); then the price check max(2 x COGS, floor).
 */
import { readFileSync } from "node:fs";

const FLOOR_USD = 0.02; // src/fal/pricing.ts floor, decision 10 of the plan
const BALANCE_USD = 0.015; // 75 % of the floor
const pct = (a: number, b: number) => (b ? `${a}/${b} (${((100 * a) / b).toFixed(1)}%)` : "n/a");
const q = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : 0; };
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const f = (n: number) => n.toFixed(5);

function costLine(rows: any[]) {
  const c = rows.map((r) => r.cost ?? 0);
  const t = rows.map((r) => r.ms);
  const inT = rows.map((r) => (r.usage?.haiku_input_tokens ?? 0));
  const outT = rows.map((r) => (r.usage?.haiku_output_tokens ?? 0));
  const jev = rows.map((r) => (r.usage?.jev_input_tokens ?? 0));
  const price = (cogs: number) => Math.max(2 * cogs, FLOOR_USD);
  return `COGS mean ${f(mean(c))} max ${f(Math.max(0, ...c))} USD; tokens Haiku in ${Math.round(mean(inT))} out ${Math.round(mean(outT))} (max in ${Math.max(0, ...inT)}), Jev in ${Math.round(mean(jev))}; latency p50 ${q(t, 0.5)} p90 ${q(t, 0.9)} max ${Math.max(0, ...t)} ms; price at max COGS: max(2x ${f(Math.max(0, ...c))}, ${FLOOR_USD}) = ${price(Math.max(0, ...c)).toFixed(3)}; margin on balance price ${BALANCE_USD}: ${(BALANCE_USD / Math.max(1e-9, Math.max(0, ...c))).toFixed(1)}x max COGS, ${(BALANCE_USD / Math.max(1e-9, mean(c))).toFixed(1)}x mean`;
}

for (const file of process.argv.slice(2)) {
  const run = JSON.parse(readFileSync(file, "utf8"));
  const rows: any[] = run.rows;
  const judge = run.tag.includes("haiku") ? "haiku" : "jev";
  console.log(`\n# ${run.tag} (judge ${judge}, ${rows.length} calls, stopped: ${run.stopped ?? "no"})`);

  const find = rows.filter((r) => r.tool === "find");
  if (find.length) {
    const ans = find.filter((r) => !r.no_answer), na = find.filter((r) => r.no_answer);
    console.log(`\n## doc_find (${find.length}; errors ${find.filter((r) => !r.ok).length})`);
    console.log(`answerable (${ans.length}): @1 ${pct(ans.filter((r) => r.at1).length, ans.length)}  @3 ${pct(ans.filter((r) => r.at3).length, ans.length)}  empty ${ans.filter((r) => r.empty).length}`);
    console.log(`no answer (${na.length}): returned nothing ${pct(na.filter((r) => r.empty).length, na.length)}  invented ${na.filter((r) => !r.empty).map((r) => `${r.id}->${r.got}`).join(", ") || "-"}`);
    for (const lang of ["en", "es"]) { const l = ans.filter((r) => r.lang === lang); console.log(`  ${lang}: @1 ${pct(l.filter((r) => r.at1).length, l.length)}  @3 ${pct(l.filter((r) => r.at3).length, l.length)}`); }
    const byDoc: Record<string, any[]> = {};
    for (const r of ans) (byDoc[r.doc] ??= []).push(r);
    console.log("  by document @1: " + Object.entries(byDoc).map(([d, l]) => `${d} ${l.filter((r) => r.at1).length}/${l.length}`).join(", "));
    console.log("  misses: " + ans.filter((r) => !r.at3).map((r) => `${r.id} gold ${r.gold} got ${r.got}`).join("; "));
    console.log(costLine(find));
  }
  const ask = rows.filter((r) => r.tool === "ask");
  if (ask.length) {
    const ans = ask.filter((r) => !r.no_answer), na = ask.filter((r) => r.no_answer);
    console.log(`\n## doc_ask (${ask.length}; errors ${ask.filter((r) => !r.ok).length})`);
    console.log(`answerable (${ans.length}): correct (regex) ${pct(ans.filter((r) => r.correct).length, ans.length)}  said "not found" wrongly ${ans.filter((r) => r.found === false).length}  answer cites a gold page ${pct(ans.filter((r) => r.cite_ok).length, ans.length)}  quotes on gold page ${ans.reduce((s, r) => s + r.quotes_on_gold, 0)} of ${ans.reduce((s, r) => s + r.quotes, 0)}`);
    console.log(`no answer (${na.length}): said so ${pct(na.filter((r) => r.correct).length, na.length)} (without calling the model: ${na.filter((r) => r.found === false).length}); invented ${na.filter((r) => !r.correct).map((r) => r.id).join(", ") || "-"}`);
    for (const lang of ["en", "es"]) { const l = ans.filter((r) => r.lang === lang); console.log(`  ${lang}: correct ${pct(l.filter((r) => r.correct).length, l.length)}`); }
    console.log("  wrong: " + ans.filter((r) => !r.correct).map((r) => `${r.id} [${r.answer.slice(0, 120).replace(/\n/g, " ")}] want [${r.want}]`).join("\n         "));
    console.log(costLine(ask));
  }
  const ex = rows.filter((r) => r.tool === "extract");
  if (ex.length) {
    console.log(`\n## doc_extract (${ex.length}; errors ${ex.filter((r) => !r.ok).length})`);
    console.log(`fields ${pct(ex.reduce((s, r) => s + r.fields_ok, 0), ex.reduce((s, r) => s + r.fields_total, 0))}  documents with all fields ${pct(ex.filter((r) => r.fields_ok === r.fields_total).length, ex.length)}`);
    console.log("  wrong: " + ex.flatMap((r) => r.wrong.map((w: any) => `${r.id}.${w.k} got ${JSON.stringify(w.got)} want ${JSON.stringify(w.want)}`)).join("; "));
    console.log(costLine(ex));
  }
}
