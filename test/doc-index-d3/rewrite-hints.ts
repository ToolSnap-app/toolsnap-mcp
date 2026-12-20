// Fase D3: para cada transversal rechazada por BM25, las palabras de la pregunta que más empujan a B (para reescribirla).
import { BM25, loadSections, R, readJSON, tokenize, writeJSON } from "./lib/common.js";
const secs = loadSections(); const byId = new Map(secs.map((s) => [s.id, s]));
const bm = new BM25(secs.map((s) => `${s.heading} ${s.text}`));
const N = secs.length; const bIdx = new Map(secs.map((s, i) => [s.id, i]));
for (const f of ["cross-1.json", "cross-2.json"]) {
  const out: any[] = [];
  for (const q of readJSON(R("eval/drafts", f))) {
    const b = q.sections[1]; const top = bm.search(q.q, 10).map((h) => secs[h.i].id); const rank = top.indexOf(b);
    if (rank < 0) continue;
    const bi = bIdx.get(b)!; const words = [...new Set(tokenize(q.q))].filter((t) => bm.tf[bi].get(t)).map((t) => ({ t, idf: +Math.log(1 + (N - bm.df.get(t)! + 0.5) / (bm.df.get(t)! + 0.5)).toFixed(2) })).sort((a, b) => b.idf - a.idf);
    out.push({ id: q.id, rank: rank + 1, B: b, words_shared_with_B: words.slice(0, 6).map((w) => w.t) });
  }
  writeJSON(R("eval/drafts", f.replace(".json", ".bm25-rejects.json")), out); console.log(f, out.length);
}
