// Fase D3: ¿sale la sección B entre las 10 primeras de BM25 (por sección) con el texto de la pregunta?  npx tsx check-q.ts "<pregunta>" s121
import { BM25, loadSections } from "./lib/common.js";
const secs = loadSections(); const bm = new BM25(secs.map((s) => `${s.heading} ${s.text}`));
const [q, b] = process.argv.slice(2); const top = bm.search(q, 10).map((h) => secs[h.i].id); const r = top.indexOf(b);
console.log(r < 0 ? `OK: ${b} not in top 10` : `REJECT: ${b} is rank ${r + 1} in top 10`);
