/**
 * Fase D3, paso 3: construir lo que sirven los brazos. Cada paso apunta su coste en el libro.
 *   STEP=emb      embeddings locales (bge-small-en-v1.5) de los trozos → data/usc26/emb.f32      (0 $)
 *   STEP=tags     etiquetas de vocabulario cerrado con Jev, un trozo por llamada → data/usc26/tags.json
 *   STEP=tagcheck muestra de 100 trozos para el etiquetado a ciegas → eval/tagcheck/sample.json
 *   STEP=sums     resúmenes con Haiku: una línea por sección y un párrafo por nodo → data/usc26/sums.json
 *   STEP=defs     definiciones aplicables por sección (alcance resuelto en código) → data/usc26/defmap.json
 *   STEP=folder   carpeta navegable data/usc26.index/ (raíz, un .md por sección, terms.md, tags.json, refs.json)
 *   npx tsx build.ts
 */
import { jsonSchemaOutputFormat } from "@anthropic-ai/sdk/helpers/json-schema";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { call, pool } from "./lib/claude.js";
import { runJev } from "./lib/jev.js";
import { DATA, loadChunks, loadSections, R, readJSON, rng, shuffle, writeJSON, type Section } from "./lib/common.js";

const STEP = process.env.STEP ?? "";
const secs = loadSections(); const chunks = loadChunks(); const byId = new Map(secs.map((s) => [s.id, s]));

// ---------- vocabulario cerrado (fijado antes de construir) ----------
export const TYPES = {
  definition: "Defines terms or says what something means or includes.",
  tax_or_obligation: "Imposes a tax, sets a rate, or creates a duty to pay, withhold, file, report or keep records.",
  exclusion_or_deduction: "Excludes an item from income or allows a deduction or an exemption from tax.",
  credit: "Allows a credit against tax or computes the amount of a credit.",
  penalty: "Imposes a penalty, an addition to tax, an excise sanction or a criminal consequence.",
  procedure_or_deadline: "Sets procedure, timing, deadlines, elections, assessment, collection, refunds or administrative powers.",
  effective_or_transition: "Sets effective dates, termination dates, phase-ins or transition rules.",
  coordination: "Coordinates with other provisions: special rules, cross-references, anti-abuse or treatment of items under other sections.",
};
export const SUBJECTS = {
  individual: "Individual taxpayers, families, employees or self-employed persons.",
  corporation: "Corporations, shareholders or corporate groups.",
  partnership: "Partnerships and partners, or pass-through entities.",
  trust_or_estate: "Trusts, estates, decedents, beneficiaries, gifts or generation-skipping transfers.",
  exempt_org: "Tax-exempt organizations, charities, private foundations, retirement plans or governmental entities.",
  foreign: "Nonresident aliens, foreign corporations, foreign income, or international transactions.",
  employer: "Employers, employment taxes, payroll or employee benefit plans run by employers.",
  general: "No particular kind of taxpayer: applies to taxpayers in general, or to goods, fuels, products or transactions.",
};
const choiceQ = (instr: string, crit: Record<string, string>) => ({ type: "choice", instructions: instr, criteria: crit });
const JEV_TAG_Q = {
  provision: choiceQ("What is the main kind of provision in this passage of the U.S. Internal Revenue Code?", TYPES),
  subject: choiceQ("Which kind of taxpayer or subject does this passage of the U.S. Internal Revenue Code mainly concern?", SUBJECTS),
};
export const TAG_MIN_CONF = 0.5;

if (STEP === "emb") {
  const { pipeline, env } = await import("@huggingface/transformers");
  env.cacheDir = R(".hf-cache");
  const ext: any = await pipeline("feature-extraction", "Xenova/bge-small-en-v1.5", { dtype: "q8" } as any);
  const dim = 384; const out = new Float32Array(chunks.length * dim); const t0 = Date.now();
  for (let i = 0; i < chunks.length; i += 16) {
    const batch = chunks.slice(i, i + 16).map((c) => c.text);
    const v = (await ext(batch, { pooling: "cls", normalize: true })).tolist() as number[][];
    v.forEach((x, j) => out.set(x, (i + j) * dim));
    if (i % 800 === 0) console.error(`emb ${i}/${chunks.length} ${Math.round((Date.now() - t0) / 1000)} s`);
  }
  writeFileSync(DATA("emb.f32"), Buffer.from(out.buffer));
  console.log({ chunks: chunks.length, dim, seconds: Math.round((Date.now() - t0) / 1000) });
}

if (STEP === "tags") {
  const tasks = chunks.map((c, i) => ({ id: i, state: `Passage from the U.S. Internal Revenue Code (${c.id}):\n${c.text.slice(0, 6000)}`, questions: JEV_TAG_Q }));
  const run = runJev(tasks, "d3-build-tags", 60, 800);
  const tags: Record<string, { provision?: string; subject?: string; conf: [number, number] }> = {};
  run.results.forEach((r, i) => {
    const p = r.answers?.provision, s = r.answers?.subject;
    tags[chunks[i].id] = { provision: p && +p.confidence >= TAG_MIN_CONF ? p.choice : undefined, subject: s && +s.confidence >= TAG_MIN_CONF ? s.choice : undefined, conf: [+(p?.confidence ?? 0), +(s?.confidence ?? 0)] };
  });
  writeJSON(DATA("tags.json"), tags);
  console.log({ usd: run.usd, calls: run.calls, failed: run.failed, wall_s: Math.round(run.wall_ms / 1000), untagged: Object.values(tags).filter((t) => !t.provision).length });
}

if (STEP === "tagcheck") {
  mkdirSync(R("eval/tagcheck"), { recursive: true });
  const sample = shuffle(chunks, rng(4242)).slice(0, 100).map((c) => ({ id: c.id, text: c.text.slice(0, 3000) }));
  writeJSON(R("eval/tagcheck/sample.json"), { provision: TYPES, subject: SUBJECTS, passages: sample });
  if (existsSync(R("eval/tagcheck/blind.json"))) {
    const blind: Record<string, { provision: string; subject: string }> = Object.fromEntries(readJSON(R("eval/tagcheck/blind.json")).map((x: any) => [x.id, x]));
    const tags = readJSON(DATA("tags.json"));
    const agree = (ax: "provision" | "subject") => { const ids = Object.keys(blind).filter((id) => tags[id]?.[ax]); return { n: ids.length, agree: +(ids.filter((id) => tags[id][ax] === blind[id][ax]).length / ids.length).toFixed(3), untagged: Object.keys(blind).length - ids.length }; };
    const res = { provision: agree("provision"), subject: agree("subject") };
    writeJSON(R("eval/tagcheck/result.json"), res); console.log(res);
  }
}

// ---------- resúmenes con Haiku ----------
const sumSchema = { type: "object", additionalProperties: false, required: ["line"], properties: { line: { type: "string", description: "One line, at most 30 words." } } } as const;
const nodeKey = (p: Section["path"], n: number) => p.slice(0, n).map((x) => `${x.level} ${x.num}`).join(" > ");
if (STEP === "sums") {
  const path = DATA("sums.json"); const sums: { sec: Record<string, string>; node: Record<string, string> } = existsSync(path) ? readJSON(path) : { sec: {}, node: {} };
  const todo = secs.filter((s) => !sums.sec[s.id]);
  let n = 0;
  await pool(todo, 12, async (s) => {
    const { r } = await call("d3-build-sums", { model: "claude-haiku-5-5", max_tokens: 1200, output_config: { format: jsonSchemaOutputFormat(sumSchema as any) },
      system: "Summarize a section of the U.S. Internal Revenue Code in one plain line (at most 30 words): what it does, for whom, and its key rule. No preamble.",
      messages: [{ role: "user", content: `§ ${s.num}. ${s.heading}\n${s.text.slice(0, 24000)}` }] }, 0.003, "parse");
    sums.sec[s.id] = r.parsed_output?.line ?? r.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join(" ").replace(/^\{"line":\s*"?|"?\}$/g, "").slice(0, 300) ?? `§ ${s.num} ${s.heading}`; if (++n % 100 === 0) { writeJSON(path, sums); console.error(`sums ${n}/${todo.length}`); }
  });
  writeJSON(path, sums);
  // nodos, de abajo arriba: subpart, part, subchapter, chapter, subtitle
  for (let depth = 5; depth >= 1; depth--) {
    const nodes = new Map<string, { head: string; kids: string[] }>();
    for (const s of secs) {
      if (s.path.length < depth) continue; const k = nodeKey(s.path, depth); const last = s.path[depth - 1];
      if (!nodes.has(k)) nodes.set(k, { head: `${last.level} ${last.num}. ${last.heading}`, kids: [] });
      const childKey = s.path.length > depth ? nodeKey(s.path, depth + 1) : null;
      const line = childKey ? `${s.path[depth].level} ${s.path[depth].num} ${s.path[depth].heading}: ${sums.node[childKey] ?? ""}` : `§ ${s.num} ${s.heading}: ${sums.sec[s.id]}`;
      if (!nodes.get(k)!.kids.includes(line)) nodes.get(k)!.kids.push(line);
    }
    const todoN = [...nodes].filter(([k]) => !sums.node[k]);
    await pool(todoN, 12, async ([k, v]) => {
      const { r } = await call("d3-build-sums-node", { model: "claude-haiku-5-5", max_tokens: 1500, output_config: { format: jsonSchemaOutputFormat({ type: "object", additionalProperties: false, required: ["line"], properties: { line: { type: "string", description: "2-3 sentences, at most 70 words." } } } as any) },
        system: "Summarize a division of the U.S. Internal Revenue Code from the summaries of its parts, in 2-3 plain sentences (at most 70 words): what it covers and its main rules.",
        messages: [{ role: "user", content: `${v.head}\n${v.kids.join("\n").slice(0, 30000)}` }] }, 0.004, "parse");
      sums.node[k] = r.parsed_output?.line ?? r.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join(" ").slice(0, 500);
    });
    writeJSON(path, sums); console.error(`nodos nivel ${depth}: ${todoN.length}`);
  }
  console.log({ sections: Object.keys(sums.sec).length, nodes: Object.keys(sums.node).length });
}

// ---------- definiciones aplicables, con su alcance resuelto en código ----------
if (STEP === "defs") {
  const defs: { term: string; section: string; unit: string; scope: string }[] = readJSON(DATA("defs.json"));
  const LV: Record<string, number> = { subtitle: 1, chapter: 2, subchapter: 3, part: 4, subpart: 5 };
  function covers(d: (typeof defs)[0], s: Section) {
    const src = byId.get(d.section)!; const sc = d.scope.toLowerCase();
    if (d.section === "s7701" || /this title|title 26|this code/.test(sc)) return true;
    const m = sc.match(/this (subtitle|chapter|subchapter|part|subpart)\b/);
    if (m) { const n = LV[m[1]]; return nodeKey(src.path, n) === nodeKey(s.path, n) && src.path.length >= n; }
    return s.id === d.section; // «this section», o alcance no reconocido: solo su sección
  }
  const defmap: Record<string, { term: string; section: string; unit: string }[]> = {};
  const byTerm = new Map<string, typeof defs>(); for (const d of defs) { const k = d.term.toLowerCase(); if (!byTerm.has(k)) byTerm.set(k, []); byTerm.get(k)!.push(d); }
  for (const s of secs) {
    const low = s.text.toLowerCase(); const got: any[] = [];
    for (const [k, ds] of byTerm) {
      if (k.length < 4 || !low.includes(k)) continue;
      const d = ds.find((x) => x.section !== s.id && covers(x, s)); if (d) got.push({ term: d.term, section: d.section, unit: d.unit });
    }
    defmap[s.id] = got.sort((a, b) => b.term.length - a.term.length).slice(0, 40);
  }
  writeJSON(DATA("defmap.json"), defmap);
  const n = Object.values(defmap).map((v) => v.length);
  console.log({ sections_with_external_defs: n.filter((x) => x > 0).length, avg: +(n.reduce((a, b) => a + b, 0) / n.length).toFixed(1) });
}

// ---------- la carpeta navegable ----------
if (STEP === "folder") {
  const out = R("data/usc26.index"); mkdirSync(`${out}/sections`, { recursive: true });
  const sums = readJSON(DATA("sums.json")); const tags = readJSON(DATA("tags.json")); const defmap = readJSON(DATA("defmap.json"));
  const refs: { from: string; to: string; anchor: string }[] = readJSON(DATA("refs.json")).filter((x: any) => byId.has(x.to));
  const secTags = (id: string) => { const t = new Set<string>(); for (const c of chunks) if (c.sec === id) { const x = tags[c.id]; if (x?.provision) t.add(x.provision); if (x?.subject) t.add(x.subject); } return [...t]; };
  const tagIndex: Record<string, string[]> = {};
  for (const s of secs) {
    const tg = secTags(s.id); for (const t of tg) (tagIndex[t] ??= []).push(s.id);
    const outR = [...new Set(refs.filter((r) => r.from === s.id).map((r) => r.to))]; const inR = [...new Set(refs.filter((r) => r.to === s.id).map((r) => r.from))];
    const md = [`# § ${s.num}. ${s.heading}`, "", `Path: ${s.path.map((p) => `${p.level} ${p.num} (${p.heading})`).join(" > ")}`, `Summary: ${sums.sec[s.id]}`, `Tags: ${tg.join(", ") || "none"}`,
      `Definitions used here: ${(defmap[s.id] ?? []).map((d: any) => `“${d.term}” → [§ ${byId.get(d.section)!.num}](${d.section}.md)`).join("; ") || "none"}`,
      `Refers to: ${outR.map((id) => `[§ ${byId.get(id)!.num}](${id}.md)`).join(", ") || "none"}`, `Referred to by: ${inR.map((id) => `[§ ${byId.get(id)!.num}](${id}.md)`).join(", ") || "none"}`, "", "## Text", "", s.text].join("\n");
    writeFileSync(`${out}/sections/${s.id}.md`, md);
  }
  const tree: string[] = ["# Internal Revenue Code (Title 26), navigable index", ""]; let prev: string[] = [];
  for (const s of secs) {
    s.path.forEach((p, i) => { const k = nodeKey(s.path, i + 1); if (prev[i] !== k) { tree.push(`${"  ".repeat(i)}- **${p.level} ${p.num}. ${p.heading}**: ${sums.node[k] ?? ""}`); prev = [...prev.slice(0, i), k]; } });
    tree.push(`${"  ".repeat(s.path.length)}- [§ ${s.num}. ${s.heading}](sections/${s.id}.md): ${sums.sec[s.id]}`);
  }
  writeFileSync(`${out}/index.md`, tree.join("\n"));
  const defs = readJSON(DATA("defs.json"));
  writeFileSync(`${out}/terms.md`, ["# Defined terms", "", ...defs.map((d: any) => `- “${d.term}”: [§ ${byId.get(d.section)!.num}](sections/${d.section}.md)${d.unit ? `(${d.unit})` : ""}${d.scope ? ` (for purposes of ${d.scope})` : ""}`)].join("\n"));
  writeJSON(`${out}/tags.json`, tagIndex); writeJSON(`${out}/refs.json`, refs);
  console.log({ sections: secs.length, tags: Object.fromEntries(Object.entries(tagIndex).map(([k, v]) => [k, v.length])) });
}
