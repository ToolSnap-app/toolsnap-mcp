// doc_outline on a folder. The instructions say to start there with a folder,
// and until 0.5.0 it answered "Unsupported file type": measured on 30-12-2026,
// a small model stopped at that error and asked the user for the folder.
import { mkdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { check, done, initialized, startClient, tmpDir } from "./_support.js";

const dir = await tmpDir();
const at = (...p: string[]) => path.join(dir, ...p);
const put = async (p: string, text = "# Contract\n\nA lock-in clause of 6 months is agreed.\n") => {
  await mkdir(path.dirname(at(p)), { recursive: true });
  await writeFile(at(p), text);
};

for (const n of ["b.md", "a.txt", "annex/c.md", "annex/deep/d.md", "2024/e.csv", "old.doc", "annex/slides.pptx"]) await put(`mixed/${n}`);
for (const n of [".hidden.md", "server.pem", "~$a.doc", ".git/config.md"]) await put(`mixed/${n}`);
for (let i = 1; i <= 90; i++) await put(`many/contract-${i}.md`);
for (let i = 1; i <= 40; i++) await put(`forty/${i}.md`);
for (let i = 1; i <= 310; i++) await put(`huge/${i <= 160 ? "x" : "y"}/n${i}.md`);
for (let i = 1; i <= 25; i++) await put(`wide/s${String(i).padStart(2, "0")}/a.md`);
for (let i = 1; i <= 30; i++) await put(`long/${"n".repeat(150)}${i}.md`);
await put("only-old/a.doc");
await mkdir(at("empty"));
// Folders whose name looks like that of a file.
await put("2024.pdf/a.md");
await put("sales.csv/a.md");

const c = startClient(["--offline", "--root", dir]);
await initialized(c);
const j = async (name: string, args: Record<string, unknown>) => {
  const r = await c.tool(name, { ...args });
  return { ...r, json: r.isError ? null : JSON.parse(r.text) };
};
const outline = (p: string) => j("doc_outline", { path: p });

const m = await outline(at("mixed"));
check(m.json?.type === "folder" && m.json.folder === at("mixed") && m.json.files_total === 5, `a folder is described, not refused: ${m.text.slice(0, 160)}`);
check(m.json?.types[".md"] === 3 && m.json.types[".txt"] === 1 && m.json.types[".csv"] === 1, `files by type: ${JSON.stringify(m.json?.types)}`);
check(m.json?.subfolders.annex === 2 && m.json.subfolders["2024"] === 1, `and by subfolder, whatever is below added to it: ${JSON.stringify(m.json?.subfolders)}`);
check(JSON.stringify(m.json?.files.slice(0, 2)) === JSON.stringify(["a.txt", "b.md"]) && m.json.files.length === 5, `its own files first: ${JSON.stringify(m.json?.files)}`);
check(m.json?.not_read.total === 2 && m.json.not_read.types[".doc"] === 1 && m.json.not_read.files.includes("old.doc"), `the types that are not read are counted apart: ${JSON.stringify(m.json?.not_read)}`);
check(!/hidden|server\.pem|~\$|\.git/.test(m.text), "hidden files, keys and lock files are not named");
check(/doc_search/.test(m.json?.next) && /listed, not opened/.test(m.json.next), "it says how to go on, and that nothing was opened");

// Each name, joined to `folder`, is a path that the other tools take.
for (const f of m.json?.files ?? []) check(!(await j("doc_read", { path: path.join(m.json.folder, f) })).isError, `folder + name can be read: ${f}`);
// The shared folder itself, and a folder relative to it.
check((await outline(".")).json?.folder === dir, 'the shared folder, as "."');
check((await outline("mixed/annex")).json?.files.join() === ["c.md", path.join("deep", "d.md")].join(), "a relative folder, with a trailing part of its own");
check((await outline(at("mixed") + path.sep)).json?.files_total === 5, "a path that ends in a separator");
for (const n of ["2024.pdf", "sales.csv"]) check((await outline(at(n))).json?.type === "folder", `a folder called ${n} is a folder`);

const many = await outline(at("many"));
check(many.json?.files_total === 90 && many.json.types[".md"] === 90 && many.json.files === undefined, "90 files: all counted, and no `files` that could pass for the whole list");
check(many.json?.first_files.length === 30 && many.json.first_files[0] === "contract-1.md" && many.json.last_files.length === 10 && many.json.last_files[9] === "contract-90.md" && many.json.files_not_shown === 50, `the first and the last ones, in the order of their numbers: ${many.json?.first_files[29]} … ${many.json?.last_files[0]}`);
const forty = await outline(at("forty"));
check(forty.json?.files?.length === 40 && forty.json.first_files === undefined, "40 files are all named");
check(many.text.length < 2500, `and it stays small (${many.text.length} characters)`);
check(!/per call/.test(many.json?.next), "with no word about the limit of a search that takes them all");
const long = await outline(at("long"));
const ends = [...(long.json?.first_files ?? []), ...(long.json?.last_files ?? [])];
check(ends.length >= 15 && ends.length + long.json.files_not_shown === 30 && new Set(ends).size === ends.length && ends.every((f: string) => /^n{150}\d+\.md$/.test(f)), `very long names: fewer of them, none cut, none twice (${ends.length})`);
const huge = await outline(at("huge"));
check(huge.json?.files_total === 310 && huge.json.subfolders.x === 160 && /300 files per call: search one subfolder at a time/.test(huge.json.next), `more files than a search reads: ${huge.json?.next}`);
const wide = await outline(at("wide"));
check(Object.keys(wide.json?.subfolders ?? {}).length === 20 && wide.json.subfolders_total === 25, "many subfolders: 20 named, all counted");

const none = await outline(at("empty"));
check(none.json?.files_total === 0 && /no file here/.test(none.json.note) && none.json.next === undefined, `an empty folder: ${none.text}`);
const old = await outline(at("only-old"));
check(old.json?.files_total === 0 && /no file here/.test(old.json.note) && old.json.not_read.total === 1, `a folder with nothing it can read: ${old.text}`);

const linked = await symlink(at("mixed", "b.md"), at("empty", "b.md")).then(() => true, () => false);
if (linked) check((await outline(at("empty"))).json?.skipped?.some((s: string) => /b\.md \(symbolic link/.test(s)), "a link that is not followed is reported");
else check(process.platform === "win32", "link test skipped only on Windows without symlink rights");

// What it answered before to anything that is not a folder stays the same.
const one = await outline(at("mixed", "old.doc"));
check(one.isError && /Unsupported file type: .*old\.doc/.test(one.text), "an unsupported file is still an error");
const gone = await outline(at("nothing-here"));
check(gone.isError && /File not found/.test(gone.text), `a path that does not exist: ${gone.text}`);
const out = await outline(path.dirname(dir));
check(out.isError && /outside the allowed folders/.test(out.text) && !out.text.includes("files_total"), "a folder that was not shared is not listed");
check((await outline(at("mixed", ".git"))).isError, "nor a hidden one");

const read = await j("doc_read", { path: at("mixed") });
check(read.isError && /This is a folder.*doc_outline.*doc_search/.test(read.text), `doc_read says what to use for a folder: ${read.text}`);
check(/Unsupported file type/.test((await j("doc_read", { path: at("mixed", "old.doc") })).text), "and still refuses a type it does not read");

await c.close?.();
done();
