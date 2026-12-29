// doc_search on a folder with files it cannot read (Word, Excel, mail, photos,
// links, a locked subfolder): it has to say so, and never call that list
// complete. Measured on 30-12-2026 with 0.4.0: 40 Word contracts next to 40
// text ones were left out in silence, and the answer was wrong 8 times of 8.
import { chmod, mkdir, readdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { check, done, initialized, startClient, tmpDir } from "./_support.js";

const dir = await tmpDir();
const at = (...p: string[]) => path.join(dir, ...p);
const text = "# Contract\n\nA lock-in clause of 6 months is agreed.\n";
// The first bytes of a zip: what a .docx or .xlsx is.
const zip = Buffer.from("504b0304140000000800", "hex");

await mkdir(at("mixed", "annex"), { recursive: true });
await writeFile(at("mixed", "a.md"), text);
await writeFile(at("mixed", "b.txt"), text);
for (const n of ["c.docx", "d.DOCX", "e.xlsx", "annex/f.docx", "annex/g.eml", "annex/photo.jpg", "annex/README"]) await writeFile(at("mixed", ...n.split("/")), zip);
// Not documents: the lock file of an open Word document and what Windows leaves in a folder.
for (const n of ["~$c.docx", "Thumbs.db", "desktop.ini"]) await writeFile(at("mixed", n), zip);
await writeFile(at("mixed", ".hidden.docx"), zip);
await writeFile(at("mixed", "server.pem"), "PRIVATE");

await mkdir(at("clean"));
await writeFile(at("clean", "a.md"), text);
await writeFile(at("clean", "~$a.docx"), zip);

await mkdir(at("word"));
for (let i = 1; i <= 14; i++) await writeFile(at("word", `contract-${String(i).padStart(2, "0")}.docx`), zip);

await mkdir(at("types"));
await writeFile(at("types", "a.md"), text);
for (let i = 0; i < 13; i++) for (let k = 0; k <= i; k++) await writeFile(at("types", `f${k}.t${i}`), "x");
await writeFile(at("types", `odd.${"x".repeat(80)}`), "x");

const c = startClient(["--offline", "--root", dir]);
await initialized(c);
const j = async (args: Record<string, unknown>) => {
  const r = await c.tool("doc_search", { ...args });
  return { ...r, json: r.isError ? null : JSON.parse(r.text) };
};
const QUERY: Record<string, string> = { bm25: "lock-in clause", regex: "lock-in", term: "lock-in", refers_to: "section 5" };

for (const [mode, query] of Object.entries(QUERY)) {
  const exhaustive = mode === "term" || mode === "refers_to";
  const m = await j({ path: at("mixed"), query, mode });
  const nr = m.json?.not_read;
  check(nr?.total === 7 && nr.types[".docx"] === 3 && nr.types[".xlsx"] === 1 && nr.types[".eml"] === 1 && nr.types[".jpg"] === 1 && nr.types["(no extension)"] === 1, `${mode}: the files it cannot read are counted by type: ${JSON.stringify(nr)}`);
  check(nr?.files.length === 7 && nr.files.every((f: string) => path.isAbsolute(f)) && nr.files.some((f: string) => f.endsWith("f.docx")), `${mode}: and named, those in subfolders too`);
  check(/^7 files .*NOT searched/.test(nr?.note ?? "") && nr.note.includes(".docx 3"), `${mode}: with a note that says so: ${nr?.note}`);
  check(!/hidden|server\.pem|~\$|Thumbs|desktop\.ini/.test(m.text), `${mode}: hidden files, keys and what the system leaves behind are not named`);
  check(m.json?.searched.files === 2 && (mode === "refers_to" || m.json.total_hits === 2), `${mode}: the readable files are searched as before`);
  check(m.text.indexOf('"not_read"') < m.text.indexOf('"results"'), `${mode}: it comes before the results`);
  if (exhaustive) check(m.json?.complete === false, `${mode}: the list is not complete`);

  const clean = await j({ path: at("clean"), query, mode });
  check(clean.json?.not_read === undefined && (!exhaustive || clean.json.complete === true), `${mode}: a folder it reads whole says nothing, and is complete`);

  const word = await j({ path: at("word"), query, mode });
  check(word.json?.searched.files === 0 && word.json.not_read?.total === 14 && word.json.not_read.files.length === 10, `${mode}: a folder with only Word files is not "no matches": 14 counted, 10 named`);
  if (exhaustive) check(word.json?.complete === false, `${mode}: nor is that list complete`);

  const one = await j({ path: at("mixed", "c.docx"), query, mode });
  check(one.isError && /Unsupported file type: .*c\.docx\. Supported: pdf/.test(one.text), `${mode}: a single Word file is an error, not an empty result: ${one.text.slice(0, 120)}`);
}

const types = await j({ path: at("types"), query: "lock-in", mode: "term" });
const seen = types.json?.not_read;
check(seen?.total === 92 && Object.keys(seen.types).length === 11 && Object.keys(seen.types)[0] === ".t12" && seen.types.other === 92 - Array.from({ length: 10 }, (_, i) => 13 - i).reduce((a, b) => a + b), `many types: the ten most frequent, the rest added up: ${JSON.stringify(seen?.types)}`);
check(!types.text.includes("x".repeat(40) + '":'), "a very long extension is not repeated as a type");

// Symbolic links are not followed: that is part of the folder that was not read.
await mkdir(at("links"));
await writeFile(at("links", "a.md"), text);
const linked = await symlink(at("mixed", "b.txt"), at("links", "b.txt")).then(() => true, () => false);
if (linked) {
  for (const mode of ["bm25", "term"]) {
    const l = await j({ path: at("links"), query: "lock-in", mode });
    check(l.json?.skipped?.some((s: string) => s.includes("b.txt") && /symbolic link/.test(s)) && l.json.searched.files === 1, `${mode}: a link that is not followed is reported: ${JSON.stringify(l.json?.skipped)}`);
    if (mode === "term") check(l.json?.complete === false, "and that list is not complete");
  }
} else check(process.platform === "win32", "link test skipped only on Windows without symlink rights");

// A subfolder that cannot be opened was already reported, but the list still said it was complete.
await mkdir(at("locked", "in"), { recursive: true });
await writeFile(at("locked", "a.md"), text);
await writeFile(at("locked", "in", "b.md"), text);
await chmod(at("locked", "in"), 0o000);
const canLock = await readdir(at("locked", "in")).then(() => false, () => true);
if (canLock) {
  const l = await j({ path: at("locked"), query: "lock-in", mode: "term" });
  check(l.json?.skipped?.length === 1 && l.json.complete === false, `a subfolder that cannot be opened leaves the list incomplete: ${JSON.stringify(l.json?.skipped)}`);
}
await chmod(at("locked", "in"), 0o755);

await c.close();
done();
