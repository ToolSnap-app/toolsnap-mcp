// Folder escape: four ways out must be refused, and output_path must not
// overwrite without `overwrite`, write hidden files or set the exec bit.
//   npx tsx local/test/escape.ts   (builds nothing: run `npm run build:local` first)
import { mkdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { BUNDLE, check, done, initialized, startClient, tmpDir } from "./_support.js";

const base = await tmpDir();
const root = path.join(base, "shared");
const outside = path.join(base, "secret");
await mkdir(root);
await mkdir(outside);
await writeFile(path.join(root, "ok.csv"), "a,b\n1,2\n");
await writeFile(path.join(outside, "secret.csv"), "token,v\nSECRET,1\n");

let linked = true;
try {
  await symlink(path.join(outside, "secret.csv"), path.join(root, "link.csv"), "file");
} catch (e) {
  linked = false;
  console.error("symlink not allowed here:", (e as Error).message);
}

const c = startClient(["--offline", "--root", root], { cwd: root });
await initialized(c);

const ok = await c.tool("csv_query", { path: path.join(root, "ok.csv") });
check(!ok.isError && ok.text.includes('"a": "1"'), "a file inside the root is read");

const rel = await c.tool("csv_query", { path: "ok.csv" });
check(!rel.isError, "a relative path resolves against the working directory");

if (linked) {
  const r = await c.tool("csv_query", { path: path.join(root, "link.csv") });
  check(r.isError && /outside the allowed folders/.test(r.text) && !r.text.includes("SECRET"), "1/4 symbolic link pointing out is refused");
} else check(process.platform === "win32", "1/4 symbolic link test skipped only on Windows without symlink rights");

const dots = await c.tool("csv_query", { path: path.join(root, "..", "secret", "secret.csv") });
check(dots.isError && /outside the allowed folders/.test(dots.text) && !dots.text.includes("SECRET"), "2/4 `..` out of the root is refused");

const abs = await c.tool("csv_query", { path: path.join(outside, "secret.csv") });
check(abs.isError && /outside the allowed folders/.test(abs.text) && !abs.text.includes("SECRET"), "3/4 absolute path outside the roots is refused");

const out = await c.tool("csv_query", { path: path.join(root, "ok.csv"), output_path: path.join(outside, "stolen.txt") });
let leaked = true;
try {
  await stat(path.join(outside, "stolen.txt"));
} catch {
  leaked = false;
}
check(out.isError && /outside the allowed folders/.test(out.text) && !leaked, "4/4 output_path outside the roots is refused");

const viaDotDot = await c.tool("csv_query", { path: path.join(root, "ok.csv"), output_path: path.join(root, "..", "stolen2.txt") });
check(viaDotDot.isError && !(await stat(path.join(base, "stolen2.txt")).then(() => true, () => false)), "output_path with .. is refused");

// output_path behaviour
const target = path.join(root, "result.json");
const w1 = await c.tool("csv_query", { path: path.join(root, "ok.csv"), output_path: target });
const receipt = JSON.parse(w1.text);
check(!w1.isError && receipt.bytes > 0 && /^[0-9a-f]{64}$/.test(receipt.sha256) && receipt.head.length <= 3, "output_path writes the file and answers a receipt");
check((await readFile(target, "utf8")).includes('"a": "1"'), "the file holds the tool result");
if (process.platform !== "win32") check(((await stat(target)).mode & 0o111) === 0, "the written file has no executable bit");

const w2 = await c.tool("csv_query", { path: path.join(root, "ok.csv"), output_path: target });
check(w2.isError && /already exists/.test(w2.text), "output_path does not overwrite without overwrite");
const w3 = await c.tool("csv_query", { path: path.join(root, "ok.csv"), output_path: target, overwrite: true, limit: 1 });
check(!w3.isError, "overwrite: true replaces the file");

const h1 = await c.tool("csv_query", { path: path.join(root, "ok.csv"), output_path: path.join(root, ".hidden.txt") });
check(h1.isError && /hidden/.test(h1.text), "output_path refuses a hidden file");
await mkdir(path.join(root, ".git"));
const h2 = await c.tool("csv_query", { path: path.join(root, "ok.csv"), output_path: path.join(root, ".git", "x.txt") });
check(h2.isError && /hidden/.test(h2.text), "output_path refuses a hidden folder");

if (linked) {
  await symlink(path.join(outside, "secret.csv"), path.join(root, "evil.txt"), "file");
  const s = await c.tool("csv_query", { path: path.join(root, "ok.csv"), output_path: path.join(root, "evil.txt"), overwrite: true });
  check(s.isError && /symbolic link/.test(s.text) && (await readFile(path.join(outside, "secret.csv"), "utf8")).startsWith("token"), "output_path never writes through a symbolic link");
}

const failed = await c.tool("csv_query", { path: path.join(root, "ok.csv"), select: "nope", output_path: path.join(root, "never.txt") });
check(failed.isError && !(await stat(path.join(root, "never.txt")).then(() => true, () => false)), "a failing tool writes no file");

// Roots announced by the client
await c.close();
const c2 = startClient(["--offline"], { cwd: outside, roots: [root] });
await initialized(c2, true);
const viaClient = await c2.tool("csv_query", { path: path.join(root, "ok.csv") });
const notClient = await c2.tool("csv_query", { path: path.join(outside, "secret.csv") });
check(!viaClient.isError, "a root announced by the client (roots/list) is honoured");
check(notClient.isError, "the working directory is not a root once the client announced others");
await c2.close();
void BUNDLE;
done();
