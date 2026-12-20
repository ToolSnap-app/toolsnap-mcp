// Fase D3: tercera tanda de semillas transversales, solo remisiones (las de definición salían casi siempre con alcance limitado a su propia sección).
import { DATA, loadChunks, loadSections, R, readJSON, rng, shuffle, writeJSON } from "./lib/common.js";
const r = rng(20261222);
const secs = loadSections(); const chunks = loadChunks(); const byId = new Map(secs.map((s) => [s.id, s]));
const used = new Set([...readJSON(R("eval/seeds/cross-1.json")), ...readJSON(R("eval/seeds/cross-2.json"))].map((x: any) => `${x.sectionA}|${x.sectionB}`));
const chap = (id: string) => byId.get(id)!.path.slice(0, 2).map((x) => x.level + x.num).join("/");
const cut = (t: string, n: number) => (t.length <= n ? t : t.slice(0, n) + " […]");
const refs = readJSON(DATA("refs.json")).filter((x: any) => byId.has(x.to) && x.from !== x.to && /section \w+\(\w+\)/.test(x.anchor));
const out: any[] = [];
for (const x of shuffle(refs, r) as any[]) {
  if (chap(x.from) === chap(x.to) || used.has(`${x.from}|${x.to}`) || out.some((o) => o.sectionA === x.from || o.sectionB === x.to)) continue;
  const label = x.anchor.match(/section \w+\((\w+)\)/)[1]; const b = byId.get(x.to)!; const u = b.units.find((y) => y.label === label); if (!u || u.text.length < 300) continue;
  const ca = chunks.filter((c) => c.sec === x.from).find((c) => c.text.includes(x.anchor.replace(/\(.*/, ""))); if (!ca) continue;
  out.push({ seed: `T${81 + out.length}`, kind: "reference", hook: x.anchor, sectionA: x.from, headingA: byId.get(x.from)!.heading, passageA: cut(ca.text, 4200),
    sectionB: x.to, headingB: b.heading, unitB: label, passageB: cut(`§ ${b.num}. ${b.heading}\n${u.text}`, 4800), style: out.length % 3 === 2 ? "user" : "legal" });
  if (out.length >= 50) break;
}
writeJSON(R("eval/seeds/cross-3.json"), out); console.log(out.length);
