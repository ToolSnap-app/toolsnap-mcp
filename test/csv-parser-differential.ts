/**
 * The CSV parser is shared by the Worker and the local companion. Its
 * copy-by-runs change (PR #174 review) must not change a single row: thousands
 * of random CSV texts, fed in random chunk sizes, give exactly what the
 * original parser (commit 9e7de7e, test/_support/csv-parser-reference.ts) gives.
 *
 * Run: npx tsx test/csv-parser-differential.ts
 */
import { StreamingCSVParser } from "../src/tools/csv-query.js";
import { ReferenceCSVParser } from "./_support/csv-parser-reference.js";

let seed = 20261220;
const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
const ALPHABET = ['"', '"', ",", ",", "\n", "\r", "\r\n", " ", " ", "\t", "a", "b", "xyz", "é", "1", "2.5", '""'];

function randomCsv(): string {
  const n = Math.floor(rnd() * 60);
  let s = "";
  for (let i = 0; i < n; i++) s += ALPHABET[Math.floor(rnd() * ALPHABET.length)];
  return s;
}

function run(P: new () => { push(c: string): string[][]; end(): string[][] }, text: string, sizes: number[]): string {
  const p = new P();
  const rows: string[][] = [];
  let i = 0;
  let k = 0;
  while (i < text.length) {
    const n = sizes[k++ % sizes.length];
    for (const r of p.push(text.slice(i, i + n))) rows.push(r);
    i += n;
  }
  for (const r of p.end()) rows.push(r);
  return JSON.stringify(rows);
}

let failures = 0;
const CASES = 20_000;
for (let c = 0; c < CASES; c++) {
  const text = randomCsv();
  const sizes = [1 + Math.floor(rnd() * 7), 1 + Math.floor(rnd() * 40), 1000];
  for (const sz of [[text.length || 1], [1], sizes]) {
    let a: string, b: string;
    try {
      a = run(ReferenceCSVParser, text, sz);
    } catch (e) {
      a = "THROW " + (e as Error).message;
    }
    try {
      b = run(StreamingCSVParser, text, sz);
    } catch (e) {
      b = "THROW " + (e as Error).message;
    }
    if (a !== b) {
      failures++;
      if (failures <= 5) console.error("DIFF", JSON.stringify(text), sz, "\n ref:", a, "\n new:", b);
    }
  }
}
if (failures) {
  console.error(`FAIL: ${failures} differences in ${CASES * 3} parses`);
  process.exit(1);
}
console.log(`ok: ${CASES * 3} random parses identical to the original parser`);
