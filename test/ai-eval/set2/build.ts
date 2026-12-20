/**
 * Fase 5 — step 2: merge the per-document question files written blind by the
 * question writer, check the quotas, and split calibration (40 %) / test (60 %)
 * with a fixed seed. The output (cases.json) is committed BEFORE anything is run.
 *
 *   npx tsx test/ai-eval/set2/build.ts <dir with <doc>.json files>
 *
 * Quotas (120 cases): doc_find 60, doc_ask 40, doc_extract 20; 12 questions
 * without an answer in the document (6 find + 6 ask); at least 12 in Spanish.
 * Split: stratified by tool, with the no-answer questions pooled and the rest by (document, language), exactly
 * 40 % calibration per tool, seed 20261220.
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = process.argv[2];
if (!dir) throw new Error("usage: build.ts <dir>");
const DOCS = ["airmf", "sp80063b", "bitcoin", "attention", "rfc6455", "constitucion"];
const SEED = 20261220;

function mulberry32(a: number) {
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = mulberry32(SEED);

type Case = Record<string, any> & { id: string; tool: "find" | "ask" | "extract"; doc: string; split?: string };
const all: Case[] = [];
for (const doc of DOCS) {
  const f = JSON.parse(readFileSync(path.join(dir, `${doc}.json`), "utf8"));
  for (const tool of ["find", "ask", "extract"] as const) for (const c of f[tool] ?? []) all.push({ ...c, tool, doc });
}

// ---- quotas ---------------------------------------------------------------
const count = (p: (c: Case) => boolean) => all.filter(p).length;
const report = {
  total: all.length,
  find: count((c) => c.tool === "find"),
  ask: count((c) => c.tool === "ask"),
  extract: count((c) => c.tool === "extract"),
  no_answer: count((c) => !!c.no_answer),
  no_answer_find: count((c) => c.tool === "find" && !!c.no_answer),
  no_answer_ask: count((c) => c.tool === "ask" && !!c.no_answer),
  spanish: count((c) => c.lang === "es"),
};
console.error(JSON.stringify(report));
const expect = { total: 120, find: 60, ask: 40, extract: 20, no_answer: 12 };
const bad = Object.entries(expect).filter(([k, v]) => (report as any)[k] !== v);
if (bad.length || report.spanish < 12) {
  console.error("QUOTA MISMATCH", bad, "spanish", report.spanish);
  if (!process.env.ALLOW_MISMATCH) process.exit(1);
}
const ids = new Set(all.map((c) => c.id));
if (ids.size !== all.length) throw new Error("duplicate ids");

// ---- split ----------------------------------------------------------------
for (const tool of ["find", "ask", "extract"] as const) {
  const cs = all.filter((c) => c.tool === tool);
  const target = Math.round(0.4 * cs.length);
  const groups = new Map<string, Case[]>();
  for (const c of cs) {
    const k = c.no_answer ? "1" : `0|${c.doc}|${c.lang ?? ""}`;
    groups.set(k, [...(groups.get(k) ?? []), c]);
  }
  const keys = [...groups.keys()].sort();
  let calib = 0;
  const left: Case[] = [];
  for (const k of keys) {
    const g = groups.get(k)!;
    for (let i = g.length - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1));
      [g[i], g[j]] = [g[j], g[i]];
    }
    const n = Math.floor(0.4 * g.length);
    g.slice(0, n).forEach((c) => (c.split = "calibration"));
    g.slice(n).forEach((c) => left.push(c));
    calib += n;
  }
  for (let i = left.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [left[i], left[j]] = [left[j], left[i]];
  }
  left.forEach((c, i) => (c.split = calib + i < target ? "calibration" : "test"));
}
const splitCounts: Record<string, number> = {};
for (const c of all) {
  for (const k of [`${c.tool}/${c.split}`, `all/${c.split}`, ...(c.no_answer ? [`no_answer/${c.split}`] : []), ...(c.lang === "es" ? [`spanish/${c.split}`] : [])]) splitCounts[k] = (splitCounts[k] ?? 0) + 1;
}
console.error(JSON.stringify(splitCounts, null, 1));
writeFileSync(path.join(here, "cases.json"), JSON.stringify({ seed: SEED, quotas: report, split_counts: splitCounts, cases: all }, null, 1) + "\n");
