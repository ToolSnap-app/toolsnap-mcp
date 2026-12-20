// Fase D3: 30 veredictos del juez al azar (prueba, Haiku, no globales) para revisión a mano a ciegas.
import { R, readJSON, readJSONL, rng, shuffle, writeJSON } from "./lib/common.js";
const qs = new Map((readJSON(R("eval/questions.json")).questions as any[]).map((q) => [q.id, q]));
const runs = new Map(readJSONL(R("results/runs-test.jsonl")).map((r: any) => [`${r.q}|${r.arm}|${r.reader}`, r]));
const J = readJSONL(R("results/judged-test.jsonl")).filter((x: any) => x.reader === "haiku" && x.category !== "global");
const pick = shuffle(J, rng(3030)).slice(0, 30);
writeJSON(R("eval/review/sample.json"), pick.map((x: any, i: number) => ({ n: i + 1, question: qs.get(x.q).q, reference: qs.get(x.q).answer, answer: runs.get(`${x.q}|${x.arm}|${x.reader}`).answer })));
writeJSON(R("eval/review/key.json"), pick.map((x: any, i: number) => ({ n: i + 1, q: x.q, arm: x.arm, judge: x.raw_verdict })));
