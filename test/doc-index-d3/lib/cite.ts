// Fase D3: comprobación de citas y secciones citadas en una respuesta.
import { loadSections, norm } from "./common.js";
const secs = loadSections(); const byNum = new Map(secs.map((s) => [s.num.toLowerCase(), s]));
const strip = (s: string) => norm(s.replace(/\u00ad/g, "")).replace(/\[(\w*)\]/g, "$1").replace(/\s*\([a-z0-9]{1,4}\)\s*/g, " ").replace(/[^a-z0-9$%]+/g, " ").replace(/\s+/g, " ").trim();
const stripped = new Map(secs.map((s) => [s.id, strip(s.text)]));

// ---------------- citas ----------------
export function citations(answer: string) {
  const out: { sec: string | null; quote: string; full: string; inCited: boolean; anywhere: boolean }[] = [];
  const re = /(?<=^|[\s(:—\-*])[“"]([^“”"\n]{12,600})[”"](?=$|[\s.,;:)\]—\-*])/gm; let m: RegExpExecArray | null;
  while ((m = re.exec(answer))) {
    const quote = m[1]; if (quote.split(/\s+/).length < 4) continue;
    const before = answer.slice(0, m.index); const all = [...before.matchAll(/§+\s*(\d+[A-Za-z]?(?:-\d+)?)/g)]; const last = all.length ? all[all.length - 1][1].toLowerCase() : null;
    const sec = last && byNum.has(last) ? byNum.get(last)!.id : null;
    const parts = quote.replace(/\[([A-Za-z])\]/g, "$1").split(/\s*(?:\.\.\.|…|\[[^\]]*\])\s*/).map(strip).filter((p) => p.split(" ").length >= 3);
    if (!parts.length) continue;
    const inSec = (id: string) => parts.every((p) => stripped.get(id)!.includes(p));
    const inCited = !!sec && inSec(sec);
    // «falsa» = inventada: menos del 80 % de sus tramos de 4 palabras está en una misma sección (una palabra mal copiada no la hace falsa)
    const sh = parts.flatMap((p) => { const w = p.split(" "); return w.length < 4 ? [p] : Array.from({ length: w.length - 3 }, (_, i) => w.slice(i, i + 4).join(" ")); });
    const near = (id: string) => { const t = stripped.get(id)!; return sh.filter((x) => t.includes(x)).length / sh.length >= 0.8; };
    const anywhere = inCited || (!!sec && near(sec)) || secs.some((s) => near(s.id));
    out.push({ sec, quote: quote.slice(0, 80), full: quote, inCited, anywhere });
  }
  return out;
}
export function citedSections(raw: string) {
  const answer = raw.replace(/[“"][^”"]{12,600}[”"]/g, " "); // lo citado entre comillas no cuenta como sección listada
  const ids = new Set<string>();
  for (const m of answer.matchAll(/§+\s*(\d+[A-Za-z]?(?:-\d+)?)/g)) { const s = byNum.get(m[1].toLowerCase()); if (s) ids.add(s.id); }
  for (const m of answer.matchAll(/\b[Ss]ections?\s+((?:\d+[A-Za-z]?(?:\([a-z0-9]+\))*(?:,\s*|\s+and\s+|\s+or\s+|,\s*and\s+)?)+)/g))
    for (const n of m[1].matchAll(/(\d+[A-Za-z]?)/g)) { const s = byNum.get(n[1].toLowerCase()); if (s) ids.add(s.id); }
  return [...ids];
}
