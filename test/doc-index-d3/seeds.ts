/**
 * Fase D3, paso 2a: semillas para los redactores a ciegas (sin coste de API).
 * El código elige, con semilla fija 20261221, los pasajes y conjuntos; los redactores escriben las preguntas.
 *   npx tsx seeds.ts   → eval/seeds/{point,cross-1,cross-2,global,unanswerable}.json
 */
import { mkdirSync } from "node:fs";
import { DATA, loadChunks, loadSections, R, readJSON, rng, shuffle, writeJSON } from "./lib/common.js";

const r = rng(20261221);
const secs = loadSections(); const chunks = loadChunks();
const byId = new Map(secs.map((s) => [s.id, s]));
const refs: { from: string; to: string; anchor: string }[] = readJSON(DATA("refs.json")).filter((x: any) => byId.has(x.to));
const defs: { term: string; section: string; unit: string; scope: string }[] = readJSON(DATA("defs.json"));
const chap = (id: string) => { const p = byId.get(id)!.path; return p.slice(0, 2).map((x) => x.level + x.num).join("/"); };
const cut = (t: string, n: number) => (t.length <= n ? t : t.slice(0, n) + " […]");
mkdirSync(R("eval/seeds"), { recursive: true });

// ---- Puntuales: 64 trozos al azar de secciones distintas (de 250 fichas o más) ----
const point = shuffle(chunks.filter((c) => c.tokens >= 250), r).filter((c, i, a) => a.findIndex((x) => x.sec === c.sec) === i).slice(0, 64)
  .map((c, i) => ({ seed: `P${String(i + 1).padStart(2, "0")}`, section: c.sec, heading: byId.get(c.sec)!.heading, passage: cut(c.text, 4200), style: i % 3 === 2 ? "user" : "legal" }));
writeJSON(R("eval/seeds/point.json"), point);

// ---- Transversales: parejas (A usa una regla o un término de B, en otro capítulo) ----
function unitText(id: string, label: string) {
  const s = byId.get(id)!; const u = s.units.find((x) => x.label === label) ?? s.units.find((x) => label.startsWith(x.label + "/")) ?? s.units[0];
  return { label: u.label, text: cut(`§ ${s.num}. ${s.heading}\n${u.text}`, 4800) };
}
function chunkWith(secId: string, needle: string) {
  const cs = chunks.filter((c) => c.sec === secId); return cs.find((c) => c.text.toLowerCase().includes(needle.toLowerCase())) ?? cs[0];
}
const crossCands: any[] = [];
for (const x of shuffle(refs, r)) {
  if (chap(x.from) === chap(x.to)) continue;
  const m = x.anchor.match(/section (\w+)\((\w+)\)/); const label = m ? m[2] : "";
  crossCands.push({ kind: "reference", a: x.from, b: x.to, bUnit: label, hook: x.anchor });
  if (crossCands.length >= 45) break;
}
const termUse = new Map<string, string[]>();
const goodDefs = shuffle(defs.filter((d) => d.term.split(" ").length >= 2 && d.term.length <= 50), r);
for (const d of goodDefs) {
  if (crossCands.filter((c) => c.kind === "definition").length >= 45) break;
  const users = secs.filter((s) => s.id !== d.section && chap(s.id) !== chap(d.section) && s.text.toLowerCase().includes(d.term.toLowerCase()));
  if (users.length < 1 || users.length > 40) continue;
  const a = users[Math.floor(r() * users.length)];
  if (crossCands.some((c) => c.a === a.id || c.b === d.section)) continue;
  crossCands.push({ kind: "definition", a: a.id, b: d.section, bUnit: d.unit.split("/")[0], hook: d.term });
}
const cross = shuffle(crossCands, r).slice(0, 80).map((c, i) => {
  const ca = chunkWith(c.a, c.kind === "reference" ? c.hook.replace(/\(.*/, "") : c.hook); const ub = unitText(c.b, c.bUnit);
  return { seed: `T${String(i + 1).padStart(2, "0")}`, kind: c.kind, hook: c.hook, sectionA: c.a, headingA: byId.get(c.a)!.heading, passageA: cut(ca.text, 4200),
    sectionB: c.b, headingB: byId.get(c.b)!.heading, unitB: ub.label, passageB: ub.text, style: i % 3 === 2 ? "user" : "legal" };
});
writeJSON(R("eval/seeds/cross-1.json"), cross.slice(0, 40));
writeJSON(R("eval/seeds/cross-2.json"), cross.slice(40));

// ---- Globales: conjuntos sacados en código ----
const lineOf = (s: { num: string; heading: string }) => `§ ${s.num}. ${s.heading}`;
function ctx(id: string, needle: string) {
  const t = byId.get(id)!.text; const i = t.toLowerCase().indexOf(needle.toLowerCase()); return i < 0 ? "" : t.slice(Math.max(0, i - 160), i + needle.length + 160).replace(/\s+/g, " ");
}
// (a) secciones que remiten a una sección dada (entre 6 y 18 secciones de origen)
const inbound = new Map<string, Set<string>>();
for (const x of refs) { if (!inbound.has(x.to)) inbound.set(x.to, new Set()); inbound.get(x.to)!.add(x.from); }
const gRefs = shuffle([...inbound].filter(([, v]) => v.size >= 6 && v.size <= 18), r).slice(0, 24).map(([to, v]) => ({
  kind: "refers_to", target: to, targetLine: lineOf(byId.get(to)!),
  candidates: [...v].map((f) => ({ section: f, line: lineOf(byId.get(f)!), context: ctx(f, `section ${byId.get(to)!.num}`) })) }));
// (b) secciones que usan un término definido (fuera de donde se define; entre 5 y 16)
const seenT = new Set<string>();
const gTerms: any[] = [];
for (const d of shuffle(defs.filter((d) => d.term.split(" ").length >= 2 && d.term.length <= 45), r)) {
  const k = d.term.toLowerCase(); if (seenT.has(k)) continue; seenT.add(k);
  const users = secs.filter((s) => s.id !== d.section && s.text.toLowerCase().includes(k));
  if (users.length < 5 || users.length > 16) continue;
  gTerms.push({ kind: "uses_term", term: d.term, definedIn: d.section, definedLine: lineOf(byId.get(d.section)!), candidates: users.map((u) => ({ section: u.id, line: lineOf(u), context: ctx(u.id, d.term) })) });
  if (gTerms.length >= 24) break;
}
// (c) grupos por encabezado: secciones cuyo encabezado contiene un par de palabras (entre 5 y 16)
const grams = new Map<string, Set<string>>();
for (const s of secs) {
  const w = s.heading.toLowerCase().replace(/[^a-z ]/g, " ").split(/\s+/).filter((x) => x.length > 2 && !["the", "and", "for", "with", "certain", "from", "other", "under"].includes(x));
  for (let i = 0; i + 1 < w.length; i++) { const g = `${w[i]} ${w[i + 1]}`; if (!grams.has(g)) grams.set(g, new Set()); grams.get(g)!.add(s.id); }
}
const gHead = shuffle([...grams].filter(([, v]) => v.size >= 5 && v.size <= 16), r).slice(0, 30).map(([g, v]) => ({
  kind: "heading_group", phrase: g, candidates: [...v].map((id) => ({ section: id, line: lineOf(byId.get(id)!), path: byId.get(id)!.path.map((p) => `${p.level} ${p.num}`).join(" > ") })) }));
writeJSON(R("eval/seeds/global.json"), { refers_to: gRefs, uses_term: gTerms, heading_group: gHead });

// ---- Sin respuesta: solo la tabla de contenidos para inspirarse ----
const toc = [...new Map(secs.map((s) => [s.path.slice(0, 3).map((p) => `${p.level} ${p.num} ${p.heading}`).join(" > "), 1])).keys()];
writeJSON(R("eval/seeds/unanswerable.json"), { toc });
console.log({ point: point.length, cross: cross.length, crossKinds: { ref: cross.filter((c) => c.kind === "reference").length, def: cross.filter((c) => c.kind === "definition").length },
  global: { refers_to: gRefs.length, uses_term: gTerms.length, heading_group: gHead.length }, toc: toc.length });
