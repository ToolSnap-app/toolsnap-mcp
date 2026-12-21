/**
 * doc_extract: the page of every value is checked in code (src/ai/page-verify.ts),
 * never trusted from the model. Pure logic, no network.
 */
import { textToPages, type DocPage } from "../src/ai/doc-input.js";
import { checkPage } from "../src/ai/page-verify.js";

let failures = 0;
function assert(cond: boolean, msg: string): void {
  if (cond) console.log(`  OK   ${msg}`);
  else {
    console.error(`  FAIL ${msg}`);
    failures++;
  }
}
const eq = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

const pg = (...texts: string[]): DocPage[] => texts.map((text, i) => ({ page: i + 1, text }));
const filler = (tag: string) => `${tag} general obligations of the parties and delivery schedules.\n\n`.repeat(55);

console.log("The reported case: pseudo-pages, value on page 3, model says 4");
{
  const doc = filler("A") + filler("B") + "418 I'm a teapot: the server refuses to brew coffee.\n\n" + filler("C") + filler("D");
  const pages = textToPages(doc);
  const real = pages.find((p) => p.text.includes("teapot"))!.page;
  assert(pages.length >= 4 && real === 3, `the document splits into ${pages.length} pseudo-pages and the teapot is on page ${real}`);
  const c = checkPage("418 I'm a teapot", "string", real + 1, pages);
  assert(eq(c, { page: real, verified: true }), `model says ${real + 1}, the text says ${real}: returned ${real} verified`);
  const ok = checkPage("418 I'm a teapot", "string", real, pages);
  assert(eq(ok, { page: real, verified: true }), "a correct claim stays as it is, verified");
}

console.log("Choosing between pages");
{
  const pages = pg("nothing", "Total due: alpha-77", "nothing", "nothing", "alpha-77 again", "nothing");
  assert(eq(checkPage("alpha-77", "string", 5, pages), { page: 5, verified: true }), "claimed page holds it: kept even if another page also does");
  assert(eq(checkPage("alpha-77", "string", 3, pages), { page: 2, verified: true }), "several pages hold it: the nearest to the claim");
  assert(eq(checkPage("alpha-77", "string", 6, pages), { page: 5, verified: true }), "nearest to the claim, upwards");
  assert(eq(checkPage("alpha-77", "string", null, pages), { page: 2, verified: true }), "no claim: the first page that holds it");
  assert(eq(checkPage("alpha-77", "string", 99, pages), { page: 2, verified: true }), "a page that does not exist counts as no claim");
  assert(eq(checkPage("zzz-unseen", "string", 2, pages), { page: null, verified: false }), "found nowhere: page null, not verified");
  assert(eq(checkPage(null, "string", 2, pages), { page: null, verified: false }), "null value: no page");
}

console.log("Tolerant strings");
{
  const pages = pg("Intro", "INVOICE   No.\nAB-1234  from ACME,\n  Inc.", "Hyphen-\nated com-\nmitment");
  assert(eq(checkPage("invoice no. ab-1234", "string", 1, pages), { page: 2, verified: true }), "case, runs of spaces and line breaks are normalised");
  assert(eq(checkPage("ACME, Inc.", "string", 2, pages), { page: 2, verified: true }), "a value split over two lines matches");
  assert(eq(checkPage("Hyphenated commitment", "string", 3, pages), { page: 3, verified: true }), "a long value broken by hyphenation matches on letters and digits");
}

console.log("Numbers with and without format");
{
  const pages = pg("The price is 3 units.", "Total: € 1.234,50 (VAT incl.)", "Amount: $1,234.50 and 2 500 000 in reserve", "Rate 12,5 % and 1,500 pieces");
  assert(eq(checkPage(1234.5, "number", 1, pages), { page: 2, verified: true }), "1234.5 found as 1.234,50 (European) on page 2");
  assert(eq(checkPage(1234.5, "number", 3, pages), { page: 3, verified: true }), "1234.5 found as $1,234.50 (US) on the claimed page");
  assert(eq(checkPage(2500000, "number", 3, pages), { page: 3, verified: true }), "thousands separated by spaces");
  assert(eq(checkPage(12.5, "number", 4, pages), { page: 4, verified: true }), "decimal comma with a percent sign");
  assert(eq(checkPage(1500, "number", 4, pages), { page: 4, verified: true }), "1,500 read as thousands");
  assert(eq(checkPage(30, "number", 4, pg("In 2030 we", "Item 130 ok")), { page: null, verified: false }), "30 is not found inside 2030 or 130");
  assert(eq(checkPage(999, "number", 2, pages), { page: null, verified: false }), "a number that is nowhere: page null");
}

console.log("Dates the model normalised to YYYY-MM-DD");
{
  const pages = pg(
    "Signed on 15 March 2024 in Madrid.",
    "Due: 31/12/2025.",
    "Vence el 3 de febrero de 2026.",
    "Effective December 1st, 2027 and 2028-06-30.",
    "Mixed 04/05/2029."
  );
  assert(eq(checkPage("2024-03-15", "date", 3, pages), { page: 1, verified: true }), "'15 March 2024' is 2024-03-15");
  assert(eq(checkPage("2025-12-31", "date", 1, pages), { page: 2, verified: true }), "'31/12/2025' (day first) is 2025-12-31");
  assert(eq(checkPage("2026-02-03", "date", 1, pages), { page: 3, verified: true }), "Spanish '3 de febrero de 2026'");
  assert(eq(checkPage("2027-12-01", "date", 4, pages), { page: 4, verified: true }), "'December 1st, 2027'");
  assert(eq(checkPage("2028-06-30", "date", 4, pages), { page: 4, verified: true }), "a literal ISO date");
  assert(checkPage("2029-05-04", "date", 5, pages).verified && checkPage("2029-04-05", "date", 5, pages).verified, "an ambiguous 04/05/2029 is accepted in both readings");
  assert(eq(checkPage("2030-01-01", "date", 2, pages), { page: null, verified: false }), "a date that is nowhere: page null");
}

console.log("Booleans and inferred values cannot be verified literally");
{
  const pages = pg("The contract auto-renews.", "Other.");
  assert(eq(checkPage(true, "boolean", 1, pages), { page: 1, verified: false }), "boolean: the model's page is kept, marked not verified");
  assert(eq(checkPage(false, "boolean", 7, pages), { page: null, verified: false }), "boolean with a page that does not exist: null");
}

if (failures) {
  console.error(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log("\nAll doc_extract page verification tests passed.");
