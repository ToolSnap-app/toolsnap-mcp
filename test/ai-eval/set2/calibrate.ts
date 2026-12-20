/**
 * Fase 5 — step 3: threshold and candidate-count sweep, from the traces of
 * `run.ts` in calibrate mode (judge scores of every candidate, threshold 0),
 * on the CALIBRATION questions only.
 *
 *   npx tsx test/ai-eval/set2/calibrate.ts <results-calibrate-*.json> [...]
 *
 * Each file is one (judge, K) run. For every file and threshold t it prints:
 *   find_ok   answerable find: best page above t is a gold page; no-answer
 *             find: nothing above t                        (what doc_find returns)
 *   ask_ok    answerable ask: a gold page is among the (up to 5) passages
 *             above t that doc_ask would read; no-answer ask: none above t
 *   acc       (find_ok + ask_ok) / questions
 *   judged    candidates judged per call (the cost lever: Jev tokens)
 * Choice rule: highest acc; on a tie, fewest candidates, then the higher t.
 */
import { readFileSync } from "node:fs";

const THRESHOLDS = [0.2, 0.3, 0.4, 0.5, 0.6];
const ASK_PASSAGES = 5;
for (const file of process.argv.slice(2)) {
  const run = JSON.parse(readFileSync(file, "utf8"));
  const rows = (run.rows as any[]).filter((r) => r.ok && r.trace);
  console.log(`\n## ${run.tag}  (${rows.length} questions with trace)`);
  console.log("t     find_ok        ask_ok         acc     no-answer rejected   gold kept (answerable)   judged/call");
  for (const t of THRESHOLDS) {
    let fo = 0, fn = 0, ao = 0, an = 0, rejN = 0, rejT = 0, keptN = 0, keptT = 0, judged = 0;
    for (const r of rows) {
      const scores: [number, number | null][] = r.trace;
      judged += scores.length;
      const above = scores.filter(([, s]) => s !== null && s >= t).sort((a, b) => (b[1] as number) - (a[1] as number));
      const top = above[0]?.[0];
      if (r.src_tool === "find") {
        fn++;
        if (r.no_answer ? above.length === 0 : top !== undefined && r.gold.includes(top)) fo++;
      } else {
        an++;
        const chosen = above.slice(0, ASK_PASSAGES).map((x) => x[0]);
        if (r.no_answer ? chosen.length === 0 : chosen.some((p) => r.gold.includes(p))) ao++;
      }
      if (r.no_answer) { rejT++; if (above.length === 0) rejN++; }
      else { keptT++; if (above.some(([p]) => r.gold.includes(p))) keptN++; }
    }
    const pct = (a: number, b: number) => `${a}/${b}`.padEnd(7) + `${((100 * a) / (b || 1)).toFixed(1)}%`.padStart(7);
    console.log(`${t.toFixed(1)}   ${pct(fo, fn)}   ${pct(ao, an)}   ${(((fo + ao) * 100) / (fn + an || 1)).toFixed(1).padStart(5)}%   ${`${rejN}/${rejT}`.padEnd(8)}             ${`${keptN}/${keptT}`.padEnd(8)}                ${(judged / rows.length).toFixed(1)}`);
  }
}
