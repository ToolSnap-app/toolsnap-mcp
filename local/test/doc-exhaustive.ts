// doc_search exhaustive modes (term, refers_to) through the built companion.
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { check, done, initialized, startClient, tmpDir } from "./_support.js";

const dir = await tmpDir();
await mkdir(path.join(dir, "es"));
const CODE = `Title 26 - Test Code

§ 1001. Statements and entries
Whoever knowingly makes a false statement shall be fined. See also section 1002 and § 1003(a).

§ 1002. Definitions
The term "false statement" means a statement known to be untrue. Rules of § 1001 apply.

§ 1003. Penalties
Penalties under sections 1001 and 1002 are doubled. Also sections 1001, 1002, and 1004.

§ 1004. Unrelated
Nothing here. Section 10011 is a different number. A FALSE  STATEMENT in a Café is covered by section 1001(b).

§ 1005. Self reference
This section is § 1005 itself.
`;
await writeFile(path.join(dir, "code.txt"), CODE);
await writeFile(path.join(dir, "es", "ley.md"), `Artículo 5. Objeto\nEsta ley regula el objeto.\n\nArtículo 6. Remisiones\nSe aplica lo dispuesto en el artículo 5 y en los artículos 7 y 5.\n\nArtículo 7. Otros\nVéase art. 5 y el artículo 50.\nSection 5 of the old law no longer applies here.\n`);
await writeFile(path.join(dir, "plain.txt"), "no headings at all\nbut it mentions a false statement once\n");
// many sections that all contain the same word, to test the cap and the paging
await writeFile(path.join(dir, "many.txt"), Array.from({ length: 120 }, (_, i) => `§ ${2000 + i}. Item ${i}\nCommon phrase here, section 1001 too.\n`).join("\n"));

const c = startClient(["--offline", "--root", dir]);
await initialized(c);
const j = async (args: Record<string, unknown>) => {
  const r = await c.tool("doc_search", { ...args });
  return { ...r, json: r.isError ? null : JSON.parse(r.text) };
};
const secs = (r: { json: { results: { section?: string }[] } }) => r.json.results.map((x) => x.section).join();
const code = path.join(dir, "code.txt");

// term: complete, case/accent/space-insensitive, literal
let r = await j({ path: code, query: "false statement", mode: "term" });
check(r.json.total_hits === 3 && secs(r) === "1001,1002,1004", `term lists every section: ${secs(r)}`);
check(r.json.results[2].matches === 1 && r.json.complete === true && r.json.next_offset === null, "term: counts, complete, no next page");
r = await j({ path: code, query: "cafe", mode: "term" });
check(r.json.total_hits === 1 && r.json.results[0].section === "1004", "term ignores accents and case");
r = await j({ path: code, query: "a.b(", mode: "term" });
check(!r.isError && r.json.total_hits === 0, "term is literal: regex characters do not break it");
r = await j({ path: code, query: "zzzzqqqq", mode: "term" });
check(r.json.total_hits === 0 && r.json.results.length === 0 && r.json.next_offset === null && r.json.complete === true, "term: no match gives an empty complete list");
r = await j({ path: code, query: "a", mode: "term" });
check(r.isError && /too short/.test(r.text), "term: a one-letter query is refused");
r = await j({ path: dir, query: "false statement", mode: "term" });
check(r.json.results.some((x: { file: string; section?: string }) => x.file.endsWith("plain.txt") && x.section === undefined), "term on a folder: a file with no headings is searched per passage");

// refers_to: built-in patterns
r = await j({ path: code, query: "§ 1001", mode: "refers_to" });
check(secs(r) === "1002,1003,1004" && r.json.section === "1001", `refers_to § 1001: ${secs(r)}`);
check(r.json.results.find((x: { section: string }) => x.section === "1003").citations === 2, "citations are counted per section");
r = await j({ path: code, query: "section 1002", mode: "refers_to" });
check(secs(r) === "1001,1003", `refers_to follows lists ("sections 1001, 1002, and 1004") and "and": ${secs(r)}`);
r = await j({ path: code, query: "1004", mode: "refers_to" });
check(secs(r) === "1003", "refers_to 1004 found in a list tail");
r = await j({ path: code, query: "1001", mode: "refers_to" });
check(!secs(r).includes("1005") && !secs(r).includes("1001"), "10011 is not 1001, a section does not cite itself, its heading is not a citation");
r = await j({ path: code, query: "§ 1005", mode: "refers_to" });
check(r.json.total_hits === 0 && !r.json.note, "a section nobody cites gives an empty list, and the target was located");
r = await j({ path: code, query: "§ 9999", mode: "refers_to" });
check(r.json.total_hits === 0 && /No section numbered 9999/.test(r.json.note), "an unknown target is flagged");
r = await j({ path: code, query: "no number here", mode: "refers_to" });
check(r.isError && /section number/.test(r.text), "refers_to without a number is an error");

// Spanish
const ley = path.join(dir, "es", "ley.md");
r = await j({ path: ley, query: "artículo 5", mode: "refers_to" });
check(secs(r) === "6,7" && r.json.results[0].citations === 2, `artículo N, "artículos 7 y 5", art. 5 (not 50): ${secs(r)}`);
r = await j({ path: ley, query: "artículo 7", mode: "refers_to" });
check(secs(r) === "6", "refers_to artículo 7 through 'artículos 7 y 5'");

// custom pattern
r = await j({ path: code, query: "1001", mode: "refers_to", ref_pattern: "see also section (\\d+)" });
check(secs(r) === "", "a custom pattern replaces the built-in ones");
r = await j({ path: code, query: "1002", mode: "refers_to", ref_pattern: "see also section (\\d+)" });
check(secs(r) === "1001", "a custom pattern finds its own format");
r = await j({ path: code, query: "1001", mode: "refers_to", ref_pattern: "(a+)+$" });
check(r.isError && /nest/i.test(r.text), "a catastrophic pattern is refused");
r = await j({ path: code, query: "1001", mode: "refers_to", ref_pattern: "section \\d+" });
check(r.isError && /capture group/.test(r.text), "a pattern without a capture group is refused");
r = await j({ path: code, query: "1001", mode: "refers_to", ref_pattern: "(" });
check(r.isError && /Invalid/.test(r.text), "an invalid pattern is an error");

// cap and paging: the full list is reachable, nothing is silently dropped
r = await j({ path: path.join(dir, "many.txt"), query: "common phrase", mode: "term", limit: 50 });
check(r.json.total_hits === 120 && r.json.results.length === 50 && r.json.next_offset === 50, "paging: first page of 120 hits");
const seen = new Set<string>(r.json.results.map((x: { section: string }) => x.section));
let next: number | null = r.json.next_offset;
while (next !== null) {
  r = await j({ path: path.join(dir, "many.txt"), query: "common phrase", mode: "term", limit: 50, offset: next });
  r.json.results.forEach((x: { section: string }) => seen.add(x.section));
  next = r.json.next_offset;
}
check(seen.size === 120, `paging reaches all 120 sections (${seen.size})`);
await writeFile(path.join(dir, "huge.txt"), Array.from({ length: 250 }, (_, i) => `§ ${i + 1}. T\nneedle\n`).join("\n"));
r = await j({ path: path.join(dir, "huge.txt"), query: "needle", mode: "term", limit: 9999 });
check(r.json.results.length === 200 && r.json.total_hits === 250 && r.json.next_offset === 200, "limit is capped at 200 and the total and next_offset say what is left");
r = await j({ path: path.join(dir, "many.txt"), query: "common phrase", mode: "term", offset: 500 });
check(r.json.results.length === 0 && r.json.total_hits === 120 && r.json.next_offset === null, "an offset past the end is an empty page with the total");
r = await j({ path: path.join(dir, "many.txt"), query: "1001", mode: "refers_to" });
check(r.json.total_hits === 120, "refers_to totals the whole folder of citations");

// existing modes still work, unknown mode is an error
r = await j({ path: code, query: "false statement" });
check(r.json.mode === "bm25" && r.json.results.length > 0, "bm25 is still the default");
r = await j({ path: code, query: "x", mode: "nope" });
check(r.isError && /Unknown mode/.test(r.text), "an unknown mode is an error");
r = await j({ path: path.dirname(dir), query: "false", mode: "term" });
check(r.isError && /outside the allowed folders/.test(r.text), "exhaustive modes stay inside the roots");

await c.close();
done();
