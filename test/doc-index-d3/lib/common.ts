// Fase D3: rutas, carga del corpus, BM25 y contador de gasto con techo duro.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const R = (...p: string[]) => path.join(ROOT, ...p);
export const readJSON = (p: string) => JSON.parse(readFileSync(p, "utf8"));
export const writeJSON = (p: string, d: unknown) => writeFileSync(p, JSON.stringify(d, null, 1));
export const readJSONL = (p: string) => (existsSync(p) ? readFileSync(p, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
export const approxTokens = (s: string) => Math.ceil(s.length / 4);

// ---------- corpus ----------
export const DATA = (...p: string[]) => R("data/usc26", ...p);
export type Section = { id: string; num: string; heading: string; path: { level: string; num: string; heading: string }[]; text: string; tokens: number; units: { label: string; text: string }[] };
export type Chunk = { id: string; sec: string; label: string; text: string; tokens: number };
export const loadSections = (): Section[] => readJSON(DATA("sections.json"));
export const loadChunks = (): Chunk[] => readJSON(DATA("chunks.json"));
export const norm = (s: string) => s.toLowerCase().replace(/[“”"‘’']/g, "'").replace(/[—–-]/g, "-").replace(/\s+/g, " ").trim();

// ---------- BM25 ----------
const STOP = new Set("a an the of and or to in on for by with is are be was were it its this that what which who whom how does do did can may must will from as at not no any all their there they them than then into about he his him she her we our you your has have had been so such these those one more most other some only also but if would should could upon same much very itself section sections subsection paragraph title".split(" "));
function stem(w: string) { return w.replace(/(ies)$/, "y").replace(/(ing|ed|es|s|ly)$/, ""); }
export function tokenize(s: string): string[] {
  return s.toLowerCase().replace(/[’']/g, "").split(/[^a-z0-9]+/).filter((w) => (w.length > 2 || /^\d+$/.test(w)) && !STOP.has(w)).map((w) => (/^\d/.test(w) ? w : stem(w)));
}
export class BM25 {
  df = new Map<string, number>(); tf: Map<string, number>[] = []; len: number[] = []; avg = 0; post = new Map<string, number[]>();
  constructor(public docs: string[], public k1 = 1.2, public b = 0.75) {
    docs.forEach((d, i) => {
      const toks = tokenize(d); const m = new Map<string, number>();
      for (const t of toks) m.set(t, (m.get(t) ?? 0) + 1);
      this.tf.push(m); this.len.push(toks.length);
      for (const t of m.keys()) { this.df.set(t, (this.df.get(t) ?? 0) + 1); if (!this.post.has(t)) this.post.set(t, []); this.post.get(t)!.push(i); }
    });
    this.avg = this.len.reduce((a, b) => a + b, 0) / Math.max(1, this.len.length);
  }
  search(q: string, k: number) {
    const qt = [...new Set(tokenize(q))]; const N = this.docs.length; const acc = new Map<number, number>();
    for (const t of qt) {
      const df = this.df.get(t); if (!df) continue; const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
      for (const i of this.post.get(t)!) { const f = this.tf[i].get(t)!; acc.set(i, (acc.get(i) ?? 0) + idf * (f * (this.k1 + 1)) / (f + this.k1 * (1 - this.b + this.b * this.len[i] / this.avg))); }
    }
    return [...acc].map(([i, s]) => ({ i, s })).sort((a, b) => b.s - a.s).slice(0, k);
  }
}

// ---------- Contador de gasto con techo ----------
// Precios (20-12-2026, platform.claude.com/docs/en/about-claude/pricing y typesafe.ai/pricing), los mismos que D2:
export const PRICE = {
  jev_in: 0.042 / 1e6,
  "claude-haiku-5-5": { in: 0.10 / 1e6, out: 0.50 / 1e6, in_long: 0.50 / 1e6, out_long: 2.50 / 1e6, cache_read: 0.01 / 1e6 },
  "claude-sonnet-5-5": { in: 2.00 / 1e6, out: 10.00 / 1e6, cache_read: 0.10 / 1e6, cache_write: 2.50 / 1e6 },
} as const;
// Techo duro de D3 aprobado por Unai el 20-12-2026: 75 $ (Anthropic 70, Jev 5). Parada a los 60 $ salvo PAST60=1.
export const CAP = process.env.D_CAP_TOTAL ? { jev: +process.env.D_CAP_TOTAL, anthropic: +process.env.D_CAP_TOTAL, total: +process.env.D_CAP_TOTAL } : { jev: 5.0, anthropic: 70.0, total: 75.0 };
const PAUSE = process.env.PAST60 || process.env.D_CAP_TOTAL ? Infinity : 60;
// D4 reutiliza este módulo con su propio libro y techo (D_LEDGER, D_CAP_TOTAL); sin ellas, D3 tal cual.
const LEDGER = process.env.D_LEDGER ?? R("results/ledger.jsonl");
export function spent() {
  const s = { jev: 0, anthropic: 0, total: 0 };
  for (const r of readJSONL(LEDGER)) { (s as any)[r.api] += r.usd; s.total += r.usd; }
  return s;
}
export class BudgetExceeded extends Error {}
/** Para antes de gastar si la estimación pasaría el techo (o la parada de 60 $). */
export function guard(api: "jev" | "anthropic", estimateUsd: number, what: string) {
  const s = spent();
  if (s[api] + estimateUsd > CAP[api] || s.total + estimateUsd > CAP.total)
    throw new BudgetExceeded(`Techo: ${what} costaría ~${estimateUsd.toFixed(4)} $; gastado ${api} ${s[api].toFixed(4)} / ${CAP[api]} $, total ${s.total.toFixed(4)} / ${CAP.total} $`);
  if (s.total + estimateUsd > PAUSE) throw new BudgetExceeded(`Techo: parada de 60 $ (gastado ${s.total.toFixed(4)} $); hay que preguntar a Unai y relanzar con PAST60=1`);
}
export function record(api: "jev" | "anthropic", step: string, usd: number, extra: Record<string, unknown> = {}) {
  appendFileSync(LEDGER, JSON.stringify({ t: new Date().toISOString(), api, step, usd: +usd.toFixed(6), ...extra }) + "\n");
  const s = spent();
  if (s[api] > CAP[api] || s.total > CAP.total) throw new BudgetExceeded(`Techo pasado tras ${step}: ${JSON.stringify(s)}`);
}

/** Aleatorio con semilla (mulberry32). */
export function rng(seed: number) {
  let a = seed >>> 0;
  return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
export function shuffle<T>(xs: T[], r: () => number) { const a = [...xs]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }
