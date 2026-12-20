/**
 * StreamingCSVParser caps one field, and one row, at 10 MB (MAX_CSV_FIELD_CHARS)
 * so an unclosed quote cannot grow without limit (PR #174 review, finding 5).
 * Valid CSV must parse exactly as before: a 9 MB quoted field with commas,
 * newlines and doubled quotes, fed in odd-sized chunks, comes back intact.
 *
 * Run: npx tsx test/csv-field-cap.ts
 */
import { StreamingCSVParser, MAX_CSV_FIELD_CHARS } from "../src/tools/csv-query.js";

let failures = 0;
function check(cond: boolean, msg: string): void {
  if (!cond) {
    failures++;
    console.error(`FAIL: ${msg}`);
  } else console.log(`ok: ${msg}`);
}

function parse(text: string, chunk: number): string[][] {
  const p = new StreamingCSVParser();
  const rows: string[][] = [];
  for (let i = 0; i < text.length; i += chunk) for (const r of p.push(text.slice(i, i + chunk))) rows.push(r);
  for (const r of p.end()) rows.push(r);
  return rows;
}

const unit = 'say "hi", then\nnext line; ';
const inner = unit.repeat(Math.floor(9_000_000 / unit.length));
const big = `id,body,n\n1,"${inner.replace(/"/g, '""')}",7\n2,short,8\n`;
for (const chunk of [1_000_003, 65_536, 4093]) {
  const rows = parse(big, chunk);
  check(rows.length === 3 && rows[1][1] === inner && rows[1][2] === "7" && rows[2].join() === "2,short,8", `a 9 MB valid field parses intact (chunks of ${chunk})`);
}

const small = "a, b ,c\n\"x, y\", 2 ,\"\"\n\n3,4,5";
check(JSON.stringify(parse(small, 3)) === JSON.stringify([["a", "b", "c"], ["x, y", "2", ""], ["3", "4", "5"]]), "ordinary CSV unchanged");

let threw = "";
try {
  parse('a,b\n1,"' + "x".repeat(MAX_CSV_FIELD_CHARS + 10), 262_144);
} catch (e) {
  threw = (e as Error).message;
}
check(/unclosed quote/.test(threw), "an unclosed quote past 10 MB throws");

threw = "";
try {
  parse("a\n" + ("y".repeat(1_000_000) + ",").repeat(11), 262_144);
} catch (e) {
  threw = (e as Error).message;
}
check(/row larger/.test(threw), "a row past 10 MB throws");

if (failures) {
  console.error(`${failures} failure(s)`);
  process.exit(1);
}
