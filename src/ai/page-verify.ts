// doc_extract: the model says which page each value came from, but it reads
// `[page N]` marks and can be off by one. This checks the claim in code, with
// no extra model call: the value is looked for (tolerantly) in the text of the
// claimed page, then in the others.
//
// Outcome per field:
//   - found in the claimed page            -> that page, verified
//   - not there, found in other pages      -> the only one, or the nearest to the
//                                              claim, verified (the page is corrected)
//   - found nowhere                        -> page null, not verified
//   - boolean (cannot appear literally)    -> the model's page kept, NOT verified
// The extracted value is never changed here.

import type { DocPage } from "./doc-input.js";
import type { FieldType } from "./args.js";

export interface PageCheck {
  page: number | null;
  verified: boolean;
}

const MONTHS: Record<string, number> = {
  // en
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6, july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
  jan: 1, feb: 2, mar: 3, apr: 4, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
  // es
  enero: 1, febrero: 2, marzo: 3, abril: 4, mayo: 5, junio: 6, julio: 7, agosto: 8, septiembre: 9, setiembre: 9, octubre: 10, noviembre: 11, diciembre: 12,
  ene: 1, abr: 4, ago: 8, dic: 12,
  // fr
  janvier: 1, "février": 2, fevrier: 2, mars: 3, avril: 4, mai: 5, juin: 6, juillet: 7, "août": 8, aout: 8, septembre: 9, octobre: 10, novembre: 11, "décembre": 12, decembre: 12,
  // de
  januar: 1, februar: 2, "märz": 3, maerz: 3, juni: 6, juli: 7, oktober: 10, dezember: 12,
};

const squash = (s: string): string => s.normalize("NFKC").replace(/[\u2010-\u2015\u2212]/g, "-").replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').toLowerCase().replace(/\s+/g, " ").trim();
const alnum = (s: string): string => s.replace(/[^\p{L}\p{N}]+/gu, "");

function iso(y: number, m: number, d: number): string | null {
  if (y < 1000 || y > 2999 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCMonth() !== m - 1) return null;
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/** Every date the text writes in a recognisable way, as YYYY-MM-DD (numeric ones in both day-first and month-first readings). */
function datesIn(text: string): Set<string> {
  const out = new Set<string>();
  const add = (v: string | null) => v && out.add(v);
  for (const m of text.matchAll(/(?<!\d)(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?!\d)/g)) add(iso(+m[1], +m[2], +m[3]));
  for (const m of text.matchAll(/(?<!\d)(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})(?!\d)/g)) {
    add(iso(+m[3], +m[2], +m[1]));
    add(iso(+m[3], +m[1], +m[2]));
  }
  const lower = text.normalize("NFKC").toLowerCase();
  const name = "([a-zäéûôâ\u00e0-\u00ff]{3,12})";
  for (const m of lower.matchAll(new RegExp(`(?<!\\d)(\\d{1,2})(?:st|nd|rd|th|º|\\.)?\\s+(?:de\\s+|of\\s+)?${name}\\.?,?\\s+(?:de\\s+)?(\\d{4})(?!\\d)`, "g"))) {
    const mo = MONTHS[m[2]];
    if (mo) add(iso(+m[3], mo, +m[1]));
  }
  for (const m of lower.matchAll(new RegExp(`${name}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})(?!\\d)`, "g"))) {
    const mo = MONTHS[m[1]];
    if (mo) add(iso(+m[3], mo, +m[2]));
  }
  return out;
}

/** Every number the text writes, read both ways when a lone separator is ambiguous (1,500 is 1500 or 1.5). */
function numbersIn(text: string): number[] {
  const out: number[] = [];
  const re = /(?<![\d.,])\d{1,3}(?:[ \u00a0\u202f.,']\d{3})+(?:[.,]\d+)?(?![\d])|(?<![\d.,])\d+(?:[.,]\d+)?/g;
  for (const m of text.matchAll(re)) {
    const tok = m[0];
    const seps = tok.match(/[.,]/g) ?? [];
    const pushes: string[] = [];
    const plain = tok.replace(/[ \u00a0\u202f']/g, "");
    const lastDot = plain.lastIndexOf("."), lastComma = plain.lastIndexOf(",");
    if (lastDot >= 0 && lastComma >= 0) {
      // Both present: the last one is the decimal mark.
      const dec = lastDot > lastComma ? "." : ",";
      const th = dec === "." ? "," : ".";
      pushes.push(plain.split(th).join("").replace(dec, "."));
    } else if (seps.length === 0) {
      pushes.push(plain);
    } else {
      const sep = lastDot >= 0 ? "." : ",";
      const parts = plain.split(sep);
      if (parts.length > 2) pushes.push(parts.join("")); // 1.234.567
      else {
        pushes.push(`${parts[0]}.${parts[1]}`); // decimal reading
        if (parts[1].length === 3) pushes.push(parts.join("")); // thousands reading
      }
    }
    for (const p of pushes) {
      const n = Number(p);
      if (Number.isFinite(n)) out.push(n);
    }
  }
  return out;
}

const sameNumber = (a: number, b: number): boolean => Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b)) + 1e-9;

/** Lazy per-page caches so 30 fields over a long document do not rescan every page 30 times. */
class PageIndex {
  private squashed = new Map<number, string>();
  private alnums = new Map<number, string>();
  private nums = new Map<number, number[]>();
  private dates = new Map<number, Set<string>>();
  constructor(readonly pages: DocPage[]) {}
  squashedOf(p: DocPage): string {
    let v = this.squashed.get(p.page);
    if (v === undefined) this.squashed.set(p.page, (v = squash(p.text)));
    return v;
  }
  alnumOf(p: DocPage): string {
    let v = this.alnums.get(p.page);
    if (v === undefined) this.alnums.set(p.page, (v = alnum(this.squashedOf(p))));
    return v;
  }
  numsOf(p: DocPage): number[] {
    let v = this.nums.get(p.page);
    if (v === undefined) this.nums.set(p.page, (v = numbersIn(p.text)));
    return v;
  }
  datesOf(p: DocPage): Set<string> {
    let v = this.dates.get(p.page);
    if (v === undefined) this.dates.set(p.page, (v = datesIn(p.text)));
    return v;
  }
}

function appears(value: unknown, type: FieldType, p: DocPage, idx: PageIndex): boolean {
  if (type === "number" && typeof value === "number") return idx.numsOf(p).some((n) => sameNumber(n, value));
  if (type === "date" && typeof value === "string") {
    const d = value.match(/^(\d{4}-\d{2}-\d{2})(?:$|[T ])/);
    if (d) return idx.datesOf(p).has(d[1]);
  }
  const s = typeof value === "string" ? value : typeof value === "number" ? String(value) : null;
  if (s === null) return false;
  const needle = squash(s);
  if (!needle) return false;
  if (idx.squashedOf(p).includes(needle)) return true;
  // Hyphenation and line breaks inside a long value: compare letters and digits only.
  const flat = alnum(needle);
  return flat.length >= 6 && idx.alnumOf(p).includes(flat);
}

/**
 * Checks `claimed` (what the model said) against the page texts.
 * Pure and synchronous: no model call.
 */
export function checkPage(value: unknown, type: FieldType, claimed: number | null, pages: DocPage[], index: PageIndex = new PageIndex(pages)): PageCheck {
  if (value === null || value === undefined) return { page: null, verified: false };
  const known = new Set(pages.map((p) => p.page));
  const claim = typeof claimed === "number" && known.has(claimed) ? claimed : null;
  // A boolean (or any inferred value) never appears literally: keep the claim, say it is unchecked.
  if (type === "boolean" || typeof value === "boolean") return { page: claim, verified: false };
  const hits = pages.filter((p) => appears(value, type, p, index)).map((p) => p.page);
  if (hits.length === 0) return { page: null, verified: false };
  if (claim !== null && hits.includes(claim)) return { page: claim, verified: true };
  if (claim === null) return { page: hits[0], verified: true };
  const nearest = hits.reduce((best, h) => (Math.abs(h - claim) < Math.abs(best - claim) ? h : best));
  return { page: nearest, verified: true };
}

export { PageIndex };
