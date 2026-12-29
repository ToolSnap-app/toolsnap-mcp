// doc_outline, doc_search, doc_read through the built companion.
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { check, done, initialized, repo, startClient, tmpDir } from "./_support.js";

const dir = await tmpDir();
await mkdir(path.join(dir, "sub"));
const MD = `# Handbook

Intro paragraph about onboarding and tools.

## Vacation policy

Employees get 25 days of paid vacation per year. Unused vacation carries over until March.

## Expense reports

Submit receipts within 30 days. Reimbursement takes two weeks.

# Security

Rotate passwords every quarter. Lost laptops must be reported at once.
`;
await writeFile(path.join(dir, "handbook.md"), MD);
await writeFile(path.join(dir, "sub", "notes.txt"), "Meeting notes\nThe quarterly budget was approved.\nVacation planning is next week.\n");
await writeFile(path.join(dir, "data.csv"), "id,name,price,when\n1,a,4.5,2026-01-02\n2,b,7,2026-02-03\n3,c,,2026-03-04\n");
await writeFile(path.join(dir, "data.json"), JSON.stringify({ users: [{ id: 1, name: "x", tags: ["a"] }], meta: { count: 1 } }));
await copyFile(path.join(repo, "test/fixtures/pdf/custom-encoding.pdf"), path.join(dir, "doc.pdf"));
await copyFile(path.join(repo, "test/fixtures/pdf/no-text.pdf"), path.join(dir, "scan.pdf"));
await writeFile(path.join(dir, ".hidden.txt"), "vacation secret");

const c = startClient(["--offline", "--root", dir]);
await initialized(c);
const j = async (name: string, args: Record<string, unknown>) => {
  const r = await c.tool(name, { ...args });
  return { ...r, json: r.isError ? null : JSON.parse(r.text) };
};

// outline
let r = await j("doc_outline", { path: path.join(dir, "handbook.md") });
check(r.json.type === "text" && r.json.headings.some((h: { title: string }) => h.title === "Vacation policy"), "outline of markdown lists its headings");
check(r.text.length < 1500, `outline stays small (${r.text.length} chars)`);
r = await j("doc_outline", { path: path.join(dir, "data.csv") });
check(r.json.columns.map((x: { type: string }) => x.type).join() === "integer,text,number,date" && r.json.rows === 3, `outline of a CSV gives columns and types: ${r.text.slice(0, 160)}`);
r = await j("doc_outline", { path: path.join(dir, "data.json") });
check(r.json.type === "json" && r.json.shape.users, "outline of JSON gives its shape");
r = await j("doc_outline", { path: path.join(dir, "doc.pdf") });
check(r.json.type === "pdf" && r.json.pages >= 1, `outline of a PDF gives pages (${r.json?.pages})`);

// search
r = await j("doc_search", { path: dir, query: "vacation days" });
check(r.json.results[0].file.endsWith("handbook.md") && /25 days/.test(r.json.results[0].snippet), "BM25 puts the vacation paragraph first");
check(!r.text.includes("secret"), "hidden files are not searched");
check(r.json.results.every((h: { file: string }) => path.isAbsolute(h.file)), "hits name their file");
r = await j("doc_search", { path: dir, query: "Rotate\\s+passwords", mode: "regex", k: 3 });
check(r.json.results.length === 1 && r.json.results[0].file.endsWith("handbook.md"), "regex mode finds a pattern");
r = await j("doc_search", { path: path.join(dir, "sub", "notes.txt"), query: "budget" });
check(r.json.results.length === 1 && r.json.results[0].line === 1, "search in a single file");
r = await j("doc_search", { path: dir, query: "(" , mode: "regex" });
check(r.isError, "an invalid regex is an error, not a crash");
r = await j("doc_search", { path: dir, query: "zzzzqqqq" });
check(r.json.results.length === 0, "no hit gives an empty list");

// read
r = await j("doc_read", { path: path.join(dir, "handbook.md"), section: "Expense" });
check(/Submit receipts/.test(r.json.text) && !/Rotate/.test(r.json.text) && !/vacation/i.test(r.json.text), "a section is read up to the next heading of its level");
r = await j("doc_read", { path: path.join(dir, "handbook.md"), offset: 2, length: 20 });
check(r.json.text === MD.slice(2, 22) && r.json.next_offset === 22 && r.json.total_chars === MD.length, "a character window with next_offset");
r = await j("doc_read", { path: path.join(dir, "doc.pdf"), pages: "1" });
check(r.json.text.startsWith("[Page 1]"), "PDF pages are read by number");
r = await j("doc_read", { path: path.join(dir, "doc.pdf"), pages: "999" });
check(r.isError && /out of range/.test(r.text), "a page beyond the end is an error");
r = await j("doc_read", { path: path.join(dir, "handbook.md"), section: "nonexistent" });
check(r.isError, "an unknown section is an error");
r = await j("doc_read", { path: path.join(dir, "..", "x.md") });
check(r.isError && /outside the allowed folders/.test(r.text), "doc_read stays inside the roots");
r = await j("doc_search", { path: path.dirname(dir), query: "vacation" });
check(r.isError && /outside the allowed folders/.test(r.text), "doc_search on a folder above the root is refused");

// the listing carries `path` and `output_path`
const list = await c.call("tools/list");
const csv = list.result.tools.find((t: { name: string }) => t.name === "csv_query");
check(csv.inputSchema.properties.path && csv.inputSchema.properties.output_path && csv.inputSchema.properties.overwrite, "tools/list advertises path and output_path");
// A PDF with no text says which tool reads it (here there is one: pdf_ocr), and a PDF with text does not.
{
  const says = (t: string) => /pdf_ocr reads it on this machine/.test(t);
  const scan = path.join(dir, "scan.pdf"), full = path.join(dir, "doc.pdf");
  const whole = await c.tool("pdf_text_extract", { path: scan });
  check(!whole.isError && whole.text.startsWith("(No readable text found.") && says(whole.text), `pdf_text_extract of a scan suggests pdf_ocr: ${whole.text}`);
  const one = await c.tool("pdf_text_extract", { path: scan, pages: "1" });
  check(!one.isError && /no text on this page/.test(one.text) && says(one.text), "and page by page too");
  const read = await j("doc_read", { path: scan });
  check(says(read.json.note ?? "") && read.json.text.startsWith("(No readable text found."), `so does doc_read: ${read.json?.note}`);
  const paged = await c.tool("doc_read", { path: scan, pages: "1" });
  check(paged.isError && says(paged.text), `doc_read asked for a page of it as well: ${paged.text}`);
  const outline = await j("doc_outline", { path: scan });
  check(says(outline.json.note ?? ""), "and doc_outline");
  // A search cannot see into a scan: it says so, and never calls that list complete.
  const folder = path.join(dir, "mixed");
  await mkdir(folder);
  await copyFile(scan, path.join(folder, "scan.pdf"));
  await writeFile(path.join(folder, "note.md"), "# Lease\n\nThe monthly rent is due on the first.\n");
  for (const mode of ["bm25", "regex", "term"]) {
    const s = await j("doc_search", { path: folder, query: "rent", mode });
    check(s.json.total_hits === 1 && s.json.no_text?.length === 1 && s.json.no_text[0].endsWith("scan.pdf") && says(s.json.no_text_note), `doc_search ${mode} names the scan it could not read: ${s.text}`);
    check(mode !== "term" || s.json.complete === false, "and a term list with a scan in the folder is not complete");
    const own = await j("doc_search", { path: scan, query: "readable", mode });
    check(own.json.total_hits === 0 && !own.json.hint && own.json.no_text?.length === 1, `doc_search ${mode} does not find our own notice in a scan: ${own.text}`);
    const none = await j("doc_search", { path: path.join(folder, "note.md"), query: "alquiler", mode });
    check(none.json.total_hits === 0 && /words, not meaning/.test(none.json.hint ?? "") && !none.json.no_text, `no match in ${mode} says to try the words of the document: ${none.text}`);
    check(!(await j("doc_search", { path: path.join(folder, "note.md"), query: "rent", mode })).json.hint, `and a match in ${mode} says nothing`);
  }
  const texts = await Promise.all([c.tool("pdf_text_extract", { path: full }), c.tool("pdf_text_extract", { path: full, pages: "1" }), c.tool("doc_read", { path: full }), c.tool("doc_read", { path: full, pages: "1" })]);
  check(texts.every((t) => !t.isError && !/pdf_ocr/.test(t.text)), "a PDF with text gets no such line");
}

await c.close();
done();
