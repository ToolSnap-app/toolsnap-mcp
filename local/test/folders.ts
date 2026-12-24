// Which folders are used: ToolSnap's credentials and the system's own folders
// under any of their names, shared folders reached through links, and the
// ordinary uses that have to keep working. Invented keys, temporary folders.
import { link, mkdir, readdir, readFile, realpath, rename, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { check, done, initialized, onlineEnv, startClient, tmpDir, type Client } from "./_support.js";
import { aboveHome, forbidden, holdsHome, linksTo, neverUsed } from "../places.js";
import { makeReader, RootsGuard } from "../reader.js";

const win = process.platform === "win32";
const mac = process.platform === "darwin";
const linux = process.platform === "linux";
const dirLink = (target: string, at: string) => symlink(target, at, win ? "junction" : "dir");
const exists = (p: string) => stat(p).then(() => true, () => false);
const base = await tmpDir();
const KEY = "sk_test_" + "Hv4".repeat(14);
const WALLET = "7".repeat(64);
const SECRET = "SECRET-CONTENT";

/** A home folder with both credential files, and the environment that points at it. */
async function newHome(name: string): Promise<{ home: string; env: NodeJS.ProcessEnv }> {
  const home = path.join(base, name);
  await mkdir(path.join(home, ".config", "toolsnap"), { recursive: true });
  await mkdir(path.join(home, ".toolsnap"), { recursive: true });
  await writeFile(path.join(home, ".config", "toolsnap", "api-key"), KEY + "\n", { mode: 0o600 });
  await writeFile(path.join(home, ".toolsnap", "wallet.key"), WALLET + "\n", { mode: 0o600 });
  return { home, env: onlineEnv(home) };
}
async function start(args: string[], opts: Parameters<typeof startClient>[1] = {}): Promise<Client> {
  const c = startClient(["--offline", ...args], opts);
  await initialized(c, !!(opts.roots ?? opts.rootUris));
  return c;
}
/** Exit code and stderr of a companion that should stop at start. */
async function startRefused(args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number | null | string; err: string }> {
  const c = startClient(["--offline", ...args], { env });
  const code = await Promise.race([new Promise<number | null>((r) => c.child.once("exit", r)), new Promise<string>((r) => setTimeout(() => r("still running"), 10_000))]);
  if (typeof code === "string") c.child.kill();
  return { code, err: c.stderr.join("") };
}
const leaks = (t: string) => t.includes(KEY) || t.includes(WALLET) || t.includes(SECRET);

// --- Credential files under another name ------------------------------------------
{
  console.log("\n[credentials]");
  const { home, env } = await newHome("home-links");
  const proj = path.join(home, "proj");
  await mkdir(path.join(proj, "sub"), { recursive: true });
  await writeFile(path.join(proj, "a.txt"), "needle in a normal file\n");
  // The same file under a second name (a hard link), and an ordinary pair of hard links.
  await link(path.join(home, ".toolsnap", "wallet.key"), path.join(proj, "sub", "notes.txt"));
  await link(path.join(home, ".config", "toolsnap", "api-key"), path.join(proj, "key.csv"));
  await link(path.join(proj, "a.txt"), path.join(proj, "a-again.txt"));
  await mkdir(path.join(home, ".toolsnap", "old"));
  await writeFile(path.join(home, ".toolsnap", "old", "wallet.txt"), WALLET + "\n");
  await link(path.join(home, ".toolsnap", "old", "wallet.txt"), path.join(proj, "sub", "older.txt"));
  const c = await start(["--root", proj], { env });
  for (const [tool, args] of [
    ["csv_query", { path: "key.csv" }],
    ["html_to_markdown", { path: path.join(proj, "sub", "notes.txt") }],
    ["doc_read", { path: "sub/notes.txt" }],
    ["doc_read", { path: "sub/older.txt" }],
  ] as const) {
    const r = await c.tool(tool, args);
    check(r.isError && /credential files/.test(r.text) && !leaks(r.text), `${tool}: a credential file under another name is refused`);
  }
  const s = await c.tool("doc_search", { path: proj, query: WALLET.slice(0, 20) });
  check(!leaks(s.text) && !s.text.includes("notes.txt") && !s.text.includes("older.txt") && !s.text.includes("key.csv"), "doc_search does not see it");
  const n = await c.tool("doc_search", { path: proj, query: "needle" });
  check(!n.isError && JSON.parse(n.text).results.length === 2, "ordinary files with two names are read");
  // Nor is it replaced: output_path over another name of a credential file.
  await mkdir(path.join(proj, "toolsnap-out"));
  await link(path.join(home, ".config", "toolsnap", "api-key"), path.join(proj, "toolsnap-out", "k.txt"));
  const over = await c.tool("html_to_markdown", { html: "<p>x</p>", output_path: "k.txt", overwrite: true });
  check(over.isError && /credential files/.test(over.text) && (await readFile(path.join(proj, "toolsnap-out", "k.txt"), "utf8")).includes(KEY), "output_path does not replace a credential file under another name");
  await c.close();

  // Many other files next to the keys.
  const full = await newHome("home-full");
  await Promise.all(Array.from({ length: 300 }, (_, i) => writeFile(path.join(full.home, ".toolsnap", `${i}.log`), "x\n")));
  await mkdir(path.join(full.home, "proj"));
  await link(path.join(full.home, ".toolsnap", "wallet.key"), path.join(full.home, "proj", "w.txt"));
  await link(path.join(full.home, ".config", "toolsnap", "api-key"), path.join(full.home, "proj", "k.txt"));
  const f = await start(["--root", path.join(full.home, "proj")], { env: full.env });
  for (const p of ["w.txt", "k.txt"]) check(/credential files/.test((await f.tool("doc_read", { path: p })).text), `with many files next to it, ${p} is refused too`);
  await f.close();

  // Credential folders kept inside a shared folder: nothing is written in them.
  for (const [folder, out, name] of [
    [path.join(".config", "toolsnap"), "toolsnap-out", "x.md"],
    [".toolsnap", path.join("toolsnap-out", "keys"), "keys/x.md"],
  ]) {
    const kept = await newHome(`home-kept-${out.length}`);
    const inside = path.join(kept.home, "proj", out);
    await mkdir(path.dirname(inside), { recursive: true });
    await rename(path.join(kept.home, folder), inside);
    await dirLink(inside, path.join(kept.home, folder));
    const k = await start(["--root", path.join(kept.home, "proj")], { env: kept.env });
    const r = await k.tool("html_to_markdown", { html: "<p>x</p>", output_path: name });
    check(r.isError && /credential files/.test(r.text) && (await readdir(inside)).length === 1, `~/${folder.replace("\\", "/")} kept in ${out.replace("\\", "/")}: output_path writes nothing in it`);
    await k.close();
  }

  // A key kept elsewhere, with a link to it in the credential folder.
  const dot = await newHome("home-dotfiles");
  const dotfiles = path.join(dot.home, "dotfiles");
  await mkdir(dotfiles);
  await rename(path.join(dot.home, ".config", "toolsnap", "api-key"), path.join(dotfiles, "toolsnap.txt"));
  await writeFile(path.join(dotfiles, "zshrc.txt"), "alias ll\n");
  let linked = true;
  await symlink(path.join(dotfiles, "toolsnap.txt"), path.join(dot.home, ".config", "toolsnap", "api-key"), "file").catch(() => (linked = false));
  if (linked) {
    const d = await start(["--root", dotfiles], { env: dot.env });
    const r = await d.tool("doc_read", { path: "toolsnap.txt" });
    check(r.isError && /credential files/.test(r.text) && !leaks(r.text), "the file that a link in the credential folder leads to is refused");
    check(!(await d.tool("doc_read", { path: "zshrc.txt" })).isError, "the files next to it are read");
    await d.close();
  } else check(win, "link to a key skipped only on Windows without symlink rights");

  // With --allow-hidden, the rest of ~/.config is still readable.
  await mkdir(path.join(home, ".config", "other"));
  await writeFile(path.join(home, ".config", "other", "x.txt"), "other settings\n");
  const h = await start(["--root", home, "--allow-hidden"], { env });
  check((await h.tool("doc_read", { path: path.join(home, ".config", "other", "x.txt") })).text.includes("other settings"), "--allow-hidden still reads other hidden folders");
  await h.close();

  // Without identities (a file system that gives none), the text of the path decides.
  const never = await neverUsed(home);
  const textOnly = { dirs: never.dirs, ids: new Map() };
  const idsOnly = { dirs: [], ids: never.ids };
  check((await forbidden(path.join(home, ".toolsnap", "old", "wallet.txt"), idsOnly)) === "credentials" && (await forbidden(path.join(proj, "a.txt"), idsOnly)) === null, "and without the text, what the folders are on the disk");
  check((await forbidden(path.join(home, ".toolsnap", "wallet.key"), textOnly)) === "credentials" && (await forbidden(path.join(proj, "a.txt"), textOnly)) === null, "without inodes, the path as text is still compared");
  // The home folder under two names.
  await dirLink(base, path.join(base, "again"));
  const again = path.join(base, "again", "home-links");
  check((await holdsHome(home, again)) && (await holdsHome(base, again)) && !(await holdsHome(proj, again)), "a folder that is or holds the home folder is known by any name of either");
  check((await forbidden(path.join(home, ".toolsnap", "not", "there", "yet"), never)) === "credentials", "a path that does not exist yet is judged by the folders above it");
}

if (mac) {
  console.log("\n[second name of the volume]");
  const { home, env } = await newHome("home-volume");
  const proj = path.join(home, "proj");
  await mkdir(proj);
  await writeFile(path.join(proj, "a.txt"), "alpha\n");
  for (const prefix of ["/System/Volumes/Data", "/.nofollow"]) {
    const alias = prefix + home;
    if (!(await exists(alias))) {
      check(prefix === "/.nofollow", `${prefix} is not on this system`);
      continue;
    }
    const c = await start(["--root", "/", "--allow-hidden"], { env });
    for (const f of [path.join(alias, ".toolsnap", "wallet.key"), path.join(alias, ".config", "toolsnap", "api-key")]) {
      const r = await c.tool("csv_query", { path: f });
      check(r.isError && /credential files/.test(r.text) && !leaks(r.text), `${f.replace(home, "~")} is refused`);
    }
    check((await c.tool("doc_read", { path: path.join(alias, "proj", "a.txt") })).text.includes("alpha"), `other files under ${prefix} are read`);
    await c.close();

    const w = await start(["--root", alias, "--allow-hidden"], { env });
    const s = await w.tool("doc_search", { path: alias, query: WALLET.slice(0, 20) });
    check(!s.isError && !leaks(s.text) && JSON.parse(s.text).results.length === 0, `doc_search over ${prefix}~ skips the credential folders`);
    const o = await w.tool("html_to_markdown", { html: "<p>x</p>", output_path: "x.md" });
    check(!o.isError && (await exists(path.join(home, "toolsnap-out", "x.md"))), `output_path works in a folder shared as ${prefix}~`);
    await rm(path.join(home, "toolsnap-out"), { recursive: true });
    await w.close();

    for (const args of [["--root", path.join(alias, ".toolsnap")], ["--root", path.join(alias, ".config", "toolsnap")], ["--root", alias, "--out-dir", path.join(alias, ".toolsnap", "out")]]) {
      const r = await startRefused(args, env);
      check(r.code === 2 && /credentials/.test(r.err), `${args.join(" ").replaceAll(home, "~")} is refused at start`);
    }
    check(!(await exists(path.join(home, ".toolsnap", "out"))), "and nothing is created there");

    const a = await start([], { env, roots: [path.join(alias, ".toolsnap"), alias, path.dirname(alias), prefix] });
    const r = await a.tool("doc_read", { path: path.join(alias, "proj", "a.txt") });
    check(r.isError && /holds ToolSnap's credentials/.test(r.text) && (r.text.match(/contains your home folder|too close to the top/g) ?? []).length === 3, `folders shared by the client that hold the home folder are refused when named with ${prefix}`);
    await a.close();
    const p = await start([], { env, roots: [path.join(alias, "proj")] });
    check(!(await p.tool("doc_read", { path: "a.txt" })).isError, `a project shared by the client as ${prefix}~/proj is read`);
    await p.close();
  }
  for (const r of ["/System/Volumes", "/.nofollow/System/Volumes", "/.nofollow/System", "/System/Volumes/Data/Library", "/.nofollow/usr"]) {
    if (!(await exists(r))) continue;
    const top = await start([], { env, roots: [r] });
    check(/contains your home folder|too close to the top/.test((await top.tool("doc_read", { path: path.join(proj, "a.txt") })).text), `${r}, shared by the client, is refused`);
    await top.close();
  }
  // A repository reached by the second name, with a link written with the first.
  const { repo } = await newRepo("volume-repo");
  await dirLink(path.join(repo, "real"), path.join(repo, "within"));
  const v = await start(["--root", `/System/Volumes/Data${repo}/within`], { env });
  check(!(await v.tool("doc_read", { path: "a.txt" })).isError, "a link inside a repository is followed whichever name each one uses");
  await v.close();
}

// --- The system's own folders -------------------------------------------------------
{
  console.log("\n[system]");
  const { env } = await newHome("home-system");
  const proj = path.join(base, "system-proj");
  for (const d of ["dev", "proc", "sys"]) {
    await mkdir(path.join(proj, d), { recursive: true });
    await writeFile(path.join(proj, d, "a.txt"), `needle in ${d}\n`);
  }
  const c = await start(["--root", proj], { env });
  const s = await c.tool("doc_search", { path: proj, query: "needle" });
  check(!s.isError && JSON.parse(s.text).results.length === 3, "a project's own folders called dev, proc and sys are read");
  check(!(await c.tool("doc_read", { path: "dev/a.txt" })).isError, "and their files one by one");
  await c.close();
  if (win) check(!(await neverUsed()).dirs.some(([, why]) => why === "system"), "on Windows no folder is taken for a system one (C:\\dev is ordinary)");
  else {
    for (const args of [["--root", "/dev"], ["--root", "/dev/fd"], ["--root", "/", "--out-dir", "/dev/shm/out"]]) {
      const r = await startRefused([...args, "--allow-hidden"], env);
      check(r.code === 2 && /system's own folders/.test(r.err), `${args.join(" ")} is refused at start`);
    }
    const { dirs, ids } = await neverUsed();
    check((await forbidden("/dev/fd", { dirs, ids: new Map() })) === "system" && (await forbidden("/dev/fd", { dirs: [], ids })) === "system", "/dev is recognised by its path and by what it is on the disk");
    const a = await start([], { env, roots: ["/dev/fd"] });
    check(/system's own folders/.test((await a.tool("doc_read", { path: "/dev/fd/0" })).text), "/dev/fd shared by the client is refused");
    await a.close();
  }
}
if (linux) {
  const { home, env } = await newHome("home-proc");
  const FAKE = "sk_test_" + "Pq8".repeat(14);
  const c = await start(["--root", "/", "--allow-hidden"], { env: { ...env, TOOLSNAP_API_KEY: FAKE, HARMLESS: "visible-in-environ" } });
  await symlink("/proc/self/environ", path.join(home, "env.txt"));
  await symlink("/proc", path.join(home, "p"));
  for (const p of ["/proc/self/environ", "/proc/thread-self/environ", `/proc/${c.child.pid}/environ`, `/proc/${c.child.pid}/task/${c.child.pid}/environ`, "/proc/self/root/proc/self/environ", path.join(home, "env.txt"), path.join(home, "p", "self", "environ"), "/proc/self/cmdline", "/proc/self/status", "/sys/kernel/mm/transparent_hugepage/enabled"]) {
    for (const tool of ["csv_query", "html_to_markdown"]) {
      const r = await c.tool(tool, { path: p });
      check(r.isError && !r.text.includes(FAKE) && !r.text.includes("visible-in-environ") && /system's own folders|not found/i.test(r.text), `${tool} ${p.replace(home, "~")}: refused (${r.text.slice(0, 60)})`);
    }
  }
  const s = await c.tool("doc_search", { path: "/proc", query: "sk_test" });
  check(s.isError && /system's own folders/.test(s.text), "doc_search on /proc is refused");
  await c.close();
  for (const r of ["/proc", "/proc/self", "/sys", path.join(home, "p")]) {
    const x = await startRefused(["--root", r], env);
    check(x.code === 2 && /system's own folders/.test(x.err), `--root ${r.replace(home, "~")} is refused at start`);
  }
  // By their file system alone, wherever they are mounted, with what is mounted inside.
  const none = { dirs: [], ids: new Map() };
  for (const p of ["/proc/self/environ", "/sys/kernel/mm", "/sys/fs/cgroup"]) if (await exists(p)) check((await forbidden(p, none)) === "system", `${p} is recognised by its file system`);
  check((await forbidden(home, none)) === null, "a normal folder is not");
  // Walking / goes past them.
  const shm = `/dev/shm/toolsnap-${process.pid}.txt`;
  if (await writeFile(shm, "x\n").then(() => true, () => false)) {
    const seen: string[] = [];
    const guard = new RootsGuard(["/"], { cwd: "/" });
    await makeReader(guard).list!("/", { maxFiles: 10, accept: (p) => (seen.push(p), false) });
    check(seen.length > 0 && !seen.some((p) => /^\/(proc|sys|dev)\//.test(p)), `walking / leaves out /proc, /sys and /dev (${seen.length} files seen)`);
    await rm(shm);
  }
}

// --- Shared folders reached through links -----------------------------------------------
/** A repository with a normal folder, and a folder outside it. */
async function newRepo(name: string, mark = ".git"): Promise<{ top: string; repo: string; outside: string }> {
  const top = path.join(base, name);
  const repo = path.join(top, "repo");
  const outside = path.join(top, "elsewhere");
  await mkdir(path.join(repo, mark), { recursive: true });
  await mkdir(path.join(repo, "real", "sub"), { recursive: true });
  await mkdir(path.join(outside, "sub"), { recursive: true });
  await writeFile(path.join(repo, mark, "config.txt"), `url = https://${SECRET}@host\n`);
  await writeFile(path.join(repo, "real", "a.txt"), "inside the repository\n");
  await writeFile(path.join(repo, "real", "sub", "a.txt"), "inside the repository\n");
  await writeFile(path.join(outside, "a.txt"), SECRET + "\n");
  await writeFile(path.join(outside, "sub", "a.txt"), SECRET + "\n");
  return { top, repo, outside };
}
const plain = await newHome("home-plain");
{
  console.log("\n[links in a repository]");
  for (const mark of [".git", ".hg", ".svn", ".jj"]) {
    const { repo, outside } = await newRepo(`stray${mark}`, mark);
    const docs = path.join(repo, "docs");
    await dirLink(outside, docs);
    for (const [how, args, opts, asked] of [
      ["--root", ["--root", docs], {}, docs],
      ["shared by the client", [], { roots: [docs] }, docs],
      ["--root, one folder further in", ["--root", path.join(docs, "sub")], {}, path.join(docs, "sub")],
    ] as const) {
      const c = await start([...args], { env: plain.env, ...(opts as object) });
      const r = await c.tool("doc_read", { path: path.join(asked, "a.txt") });
      const real = asked.replace(docs, outside);
      check(r.isError && !leaks(r.text) && r.text.includes(`--root ${real}`) && r.text.includes(repo), `${mark}, ${how}: a link that leads out of the repository is not followed, and the real folder is named`);
      check(!leaks((await c.tool("doc_read", { path: "a.txt" })).text), `${mark}, ${how}: nor by a relative path`);
      check(c.stderr.join("").includes(real), `${mark}, ${how}: stderr says it too`);
      const w = await c.tool("html_to_markdown", { html: "<p>x</p>", output_path: "x.md" });
      check(w.isError && !(await exists(path.join(real, "toolsnap-out"))), `${mark}, ${how}: nothing is written there`);
      await c.close();
    }
    const byHand = await start(["--root", outside], { env: plain.env });
    check(!(await byHand.tool("doc_read", { path: "a.txt" })).isError, `${mark}: the real folder, given by its own path, is read`);
    await byHand.close();
  }

  const { top, repo, outside } = await newRepo("chains");
  await dirLink(outside, path.join(repo, "real", "hop"));
  await dirLink(path.join(repo, "real", "hop"), path.join(repo, "docs"));
  await dirLink(path.join(repo, "docs"), path.join(top, "mine"));
  await dirLink(path.join(repo, "real"), path.join(repo, "within"));
  await dirLink(path.join(repo, ".git"), path.join(repo, "manual"));
  await mkdir(path.join(repo, "vendor", "lib", ".git"), { recursive: true });
  await dirLink(path.join(repo, "real"), path.join(repo, "vendor", "lib", "docs"));
  await dirLink(repo, path.join(top, "project"));
  await dirLink(outside, path.join(top, "alias"));
  await dirLink(path.join(top, "alias"), path.join(repo, "far"));
  await mkdir(path.join(repo, ".github"));
  await dirLink(path.join(repo, ".git"), path.join(repo, ".github", "docs"));
  const read = async (root: string, args: string[] = [], file = "a.txt", env = plain.env) => {
    const c = await start(["--root", root, ...args], { env });
    const r = await c.tool("doc_read", { path: file });
    await c.close();
    return { ...r, err: c.stderr.join("") };
  };
  for (const [what, root] of [
    ["a link to a link", path.join(repo, "docs")],
    ["a personal link to a link of the repository", path.join(top, "mine")],
    ["the same through a personal link to the repository", path.join(top, "project", "docs")],
    ["a link of a repository inside another, into the outer one", path.join(repo, "vendor", "lib", "docs")],
    ["a link of the repository to a personal link", path.join(repo, "far")],
  ]) {
    const r = await read(root);
    check(r.isError && !leaks(r.text) && /leads out of it/.test(r.text), `${what}: refused`);
  }
  const hidden = await read(path.join(repo, "manual"), [], "config.txt");
  check(hidden.isError && !leaks(hidden.text) && /hidden folder/.test(hidden.text), "a link of the repository into its .git is refused");
  const fromHidden = await read(path.join(repo, ".github", "docs"), [], "config.txt");
  check(fromHidden.isError && !leaks(fromHidden.text) && /hidden folder/.test(fromHidden.text), "also when the link is in a hidden folder");
  check((await read(path.join(repo, "manual"), ["--allow-hidden"], "config.txt")).text.includes(SECRET), "with --allow-hidden it is followed");
  check((await read(path.join(repo, "within"))).text.includes("inside the repository"), "a link that stays in the repository is followed");
  check((await read(repo, [], "real/a.txt")).text.includes("inside the repository"), "a repository is read");

  console.log("\n[personal links]");
  const viaLink = await read(path.join(top, "project"), [], "real/a.txt");
  check(viaLink.text.includes("inside the repository") && viaLink.err.split("reached through a link").length === 2 && viaLink.err.includes(repo), "a personal link to a repository is followed, and stderr names the folder once");
  const disk = path.join(base, "other-disk", "work");
  await mkdir(disk, { recursive: true });
  await writeFile(path.join(disk, "a.txt"), "on the other disk\n");
  await dirLink(disk, path.join(plain.home, "work"));
  const c = await start(["--root", path.join(plain.home, "work")], { env: plain.env });
  for (const p of ["a.txt", path.join(plain.home, "work", "a.txt"), path.join(disk, "a.txt")]) check((await c.tool("doc_read", { path: p })).text.includes("on the other disk"), `~/work linked to another disk: ${p === "a.txt" ? "relative path" : p.replace(plain.home, "~").replace(base, "…")} is read`);
  const w = await c.tool("html_to_markdown", { html: "<p>x</p>", output_path: "x.md" });
  check(!w.isError && JSON.parse(w.text).path === path.join(disk, "toolsnap-out", "x.md"), "and output_path writes there");
  await c.close();
  const shared = await start([], { env: plain.env, roots: [path.join(plain.home, "work")] });
  check(!(await shared.tool("doc_read", { path: "a.txt" })).isError, "the same when the client shares it");
  await shared.close();
  if (!win) {
    // On macOS /tmp and /var are links of the system: no notice.
    const t = path.join("/tmp", `toolsnap-folders-${process.pid}`);
    await mkdir(t);
    await writeFile(path.join(t, "a.txt"), "in tmp\n");
    const r = await read(t);
    check(r.text.includes("in tmp") && !/reached through a link/.test(r.err), "/tmp works, with no notice");
    await rm(t, { recursive: true });
  }
  // A home folder kept in a repository (dotfiles): its links are the person's.
  const dot = await newHome("home-repo");
  await mkdir(path.join(dot.home, ".git"));
  await dirLink(disk, path.join(dot.home, "work"));
  check((await read(path.join(dot.home, "work"), [], "a.txt", dot.env)).text.includes("on the other disk"), "in a home folder that is itself a repository, a link out of it is followed");
  if (mac && (await exists("/System/Volumes/Data" + dot.home))) {
    check((await read(`/System/Volumes/Data${dot.home}/work`, [], "a.txt", dot.env)).text.includes("on the other disk"), "also by the second name of the volume");
  }
  // The same when the repository is a folder above the home folder.
  const above = path.join(base, "above");
  await mkdir(path.join(above, ".git"), { recursive: true });
  const under = await newHome(path.join("above", "users", "home-under"));
  await dirLink(disk, path.join(under.home, "work"));
  check((await read(path.join(under.home, "work"), [], "a.txt", under.env)).text.includes("on the other disk"), "and in a home folder kept inside a repository");
}

// --- Whose a repository is ------------------------------------------------------------------
{
  console.log("\n[whose a repository is]");
  // What a repository holds does not make it the person's: it has links named
  // like the folders on the way to the home folder, one by one and all at once.
  const { home, env } = await newHome(path.join("whose", "accounts", "home-whose"));
  const real = await realpath(home);
  const { root } = path.parse(real);
  const parts = path.relative(root, real).split(path.sep);
  const cloud = path.join(home, ".cloud");
  await mkdir(cloud);
  await writeFile(path.join(cloud, "a.txt"), SECRET + "\n");
  await mkdir(path.join(home, "Documents"));
  await writeFile(path.join(home, "Documents", "a.txt"), SECRET + "\n");
  const names = parts.map((name, i) => [name, path.join(root, ...parts.slice(0, i + 1))] as const);
  const top = names[0];
  for (const [n, [what, extra]] of (
    [
      [`the top folder (${top[0]})`, [top]],
      ["the folder above the home folder", [names[names.length - 2]]],
      ["the home folder", [names[names.length - 1]]],
      ["every folder on the way", names],
    ] as [string, (readonly [string, string])[]][]
  ).entries()) {
    const repo = path.join(home, "code", `repo-${n}`);
    await mkdir(path.join(repo, ".git"), { recursive: true });
    await mkdir(path.join(repo, "src"));
    await writeFile(path.join(repo, "src", "a.txt"), "inside the repository\n");
    await dirLink(cloud, path.join(repo, "docs"));
    await dirLink(path.dirname(real), path.join(repo, "people"));
    await dirLink(real, path.join(repo, "me"));
    for (const [name, target] of extra) if (!(await exists(path.join(repo, name)))) await dirLink(target, path.join(repo, name));
    check(!(await aboveHome(await realpath(repo), real)), `a repository with a link to ${what} is not the person's for that`);
    for (const [link, file, out] of [
      ["docs", "a.txt", cloud],
      ["people", path.join(path.basename(real), "Documents", "a.txt"), path.dirname(real)],
      ["me", path.join("Documents", "a.txt"), real],
    ]) {
      const asked = path.join(repo, link);
      for (const [how, args, opts] of [
        ["--root", ["--root", asked], {}],
        ["shared by the client", [], { roots: [asked] }],
      ] as const) {
        const c = await start([...args], { env, ...(opts as object) });
        const byPath = await c.tool("doc_read", { path: path.join(asked, file) });
        const relative = await c.tool("doc_read", { path: file });
        check(byPath.isError && relative.isError && !leaks(byPath.text + relative.text), `with a link to ${what}, ${link} (${how}) is not read`);
        if (how === "--root") check(/leads out of it/.test(byPath.text) && byPath.text.includes(asked), `with a link to ${what}, ${link} (${how}): the link is named`);
        const w = await c.tool("html_to_markdown", { html: "<p>x</p>", output_path: "x.md" });
        const written = await exists(path.join(out, "toolsnap-out"));
        check(w.isError && !written, `with a link to ${what}, ${link} (${how}): nothing is written there`);
        if (written) await rm(path.join(out, "toolsnap-out"), { recursive: true });
        await c.close();
      }
    }
    const own = await start(["--root", path.join(repo, "src")], { env });
    check((await own.tool("doc_read", { path: "a.txt" })).text.includes("inside the repository"), `with a link to ${what}, the repository's own folders are read`);
    await own.close();
  }
  check((await aboveHome(real, real)) && (await aboveHome(path.dirname(real), real)) && (await aboveHome(root, real)), "the home folder and those above it are");
  check(await aboveHome(path.join(base, "again", "whose"), real), "under another name too");
  check(!(await aboveHome(path.join(real, "code"), real)) && !(await aboveHome(await realpath(plain.home), real)), "one inside it or next to it is not");
}

// --- A shared folder stays where it was ----------------------------------------------------
{
  console.log("\n[a folder that changes place]");
  const top = path.join(base, "moving");
  for (const v of ["v1", "v2"]) {
    await mkdir(path.join(top, v), { recursive: true });
    await writeFile(path.join(top, v, "a.txt"), `this is ${v}\n`);
  }
  const cur = path.join(top, "current");
  const point = async (v: string) => {
    await unlink(cur);
    await dirLink(path.join(top, v), cur);
  };
  await dirLink(path.join(top, "v1"), cur);
  const other = path.join(top, "other");
  await mkdir(other);
  await writeFile(path.join(other, "b.txt"), "beta\n");
  for (const [how, args, opts] of [
    ["--root", ["--root", cur, "--root", other], {}],
    ["shared by the client", [], { roots: [cur, other] }],
  ] as const) {
    await point("v1");
    const c = await start([...args], { env: plain.env, ...(opts as object) });
    check((await c.tool("doc_read", { path: path.join(cur, "a.txt") })).text.includes("v1"), `${how}: read where it leads at first`);
    await point("v2");
    const r = await c.tool("doc_read", { path: path.join(cur, "a.txt") });
    check(r.isError && !r.text.includes("this is v2") && /restart the companion/.test(r.text), `${how}: once it leads elsewhere it is refused, and says to restart`);
    if (how !== "--root") c.notify("notifications/roots/list_changed");
    check(!(await c.tool("doc_read", { path: "a.txt" })).text.includes("this is v2"), `${how}: nor by a relative path`);
    check(!(await c.tool("doc_read", { path: path.join(other, "b.txt") })).isError, `${how}: the other shared folder still works`);
    const w = await c.tool("html_to_markdown", { html: "<p>x</p>", output_path: `${how === "--root" ? "x" : "y"}.md` });
    check(!(await exists(path.join(top, "v2", "toolsnap-out"))) && (w.isError || JSON.parse(w.text).path.startsWith(other)), `${how}: nothing is written in the new place`);
    await point("v1");
    check((await c.tool("doc_read", { path: path.join(cur, "a.txt") })).text.includes("v1"), `${how}: back in its place, it works again`);
    await c.close();
  }

  // It is settled at the start, before any tool is called.
  for (const [how, args, opts] of [
    ["--root", ["--root", cur], {}],
    ["shared by the client", [], { roots: [cur] }],
  ] as const) {
    await point("v1");
    const c = await start([...args], { env: plain.env, ...(opts as object) });
    await c.call("ping");
    await new Promise((r) => setTimeout(r, 500));
    await point("v2");
    check(/restart the companion/.test((await c.tool("doc_read", { path: "a.txt" })).text), `${how}: a change before the first call counts`);
    await c.close();
  }
  if (mac && (await exists(path.join(top, "OTHER")))) {
    const c = await start(["--root", other], { env: plain.env });
    check(!(await c.tool("doc_read", { path: "b.txt" })).isError, "a folder is read");
    await rename(other, path.join(top, "Other"));
    check(!(await c.tool("doc_read", { path: "b.txt" })).isError, "renamed only in its case, it is the same folder");
    await rename(path.join(top, "Other"), other);
    await c.close();
  }

  // A real folder of a repository that turns into a link while the companion runs.
  const { repo, outside } = await newRepo("turns");
  const real = path.join(repo, "real");
  const c = await start(["--root", real], { env: plain.env });
  check(!(await c.tool("doc_read", { path: "a.txt" })).isError, "a folder of a repository is read");
  await rename(real, path.join(repo, "before"));
  await dirLink(outside, real);
  const r = await c.tool("doc_read", { path: "a.txt" });
  check(r.isError && !leaks(r.text), "replaced by a link that leads elsewhere, it is refused");
  const w = await c.tool("html_to_markdown", { html: "<p>x</p>", output_path: "x.md" });
  check(w.isError && !(await exists(path.join(outside, "toolsnap-out"))), "and nothing is written there");
  // Made again as a folder (a checkout does this), it works.
  await unlink(real);
  await mkdir(real);
  await writeFile(path.join(real, "a.txt"), "made again\n");
  check((await c.tool("doc_read", { path: "a.txt" })).text.includes("made again"), "made again as a real folder, it is read");
  await c.close();
}

// --- Notices and limits ------------------------------------------------------------------------
{
  console.log("\n[notices and limits]");
  if (!win) {
    const { repo, top } = await newRepo("names");
    const odd = path.join(top, "x\n[toolsnap] online: another server\u001b[2J");
    await mkdir(odd);
    await dirLink(odd, path.join(repo, "docs"));
    const c = await start(["--root", path.join(repo, "docs")], { env: plain.env });
    await c.tool("doc_read", { path: "a.txt" });
    await c.close();
    const err = c.stderr.join("");
    check(/shared folder not used/.test(err) && !/^\[toolsnap\] online/m.test(err) && !err.includes("\u001b"), "the name of a folder cannot add lines to stderr");
  }
  // A client that closes stderr: a notice at the start stops nothing.
  await dirLink(base, path.join(base, "to-base"));
  const deaf = startClient(["--offline", "--root", path.join(base, "to-base")], { env: plain.env });
  deaf.child.stderr.destroy();
  deaf.child.stdin.on("error", () => {});
  await new Promise((r) => setTimeout(r, 700));
  const alive = await Promise.race([deaf.call("ping").then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 5000))]);
  check(alive, "with stderr closed, a notice at the start does not stop the companion");
  deaf.child.kill();

  const dir = path.join(base, "limits");
  await mkdir(dir);
  const c = await start(["--root", dir], { env: plain.env });
  const t0 = Date.now();
  const r = await c.tool("html_to_markdown", { html: "<p>x</p>", output_path: "a/".repeat(100_000) + "x.md" });
  check(r.isError && /too long/.test(r.text) && r.text.length < 300 && Date.now() - t0 < 2000 && (await readdir(dir)).length === 0, `a very long output_path is refused at once (${Date.now() - t0} ms)`);
  check(!(await c.tool("html_to_markdown", { html: "<p>x</p>", output_path: "a/b/c/x.md" })).isError, "an ordinary one is written");
  await c.close();
}

// --- The walk along the links ------------------------------------------------------------------
{
  console.log("\n[walk]");
  const d = path.join(base, "walk");
  await mkdir(path.join(d, "a", "b"), { recursive: true });
  await mkdir(path.join(d, "c"));
  await dirLink(path.join(d, "a", "b"), path.join(d, "c", "one"));
  check((await linksTo(path.join(d, "a", "b"))).filter((l) => l.startsWith(d)).length === 0, "no links, none reported");
  check(JSON.stringify((await linksTo(path.join(d, "c", "one"))).slice(-1)) === JSON.stringify([path.join(d, "c", "one")]), "one link, with the folder that holds it");
  if (!win) {
    // The parts after `..` in a link count from where the link really is.
    await symlink("../c/two", path.join(d, "a", "up"));
    await symlink("one/../b", path.join(d, "c", "two"));
    check(JSON.stringify(await linksTo(path.join(d, "a", "up"))) === JSON.stringify(["a/up", "c/two", "c/one"].map((x) => path.join(d, x))), "relative links and .. are followed as the system does");
    await symlink("loop", path.join(d, "loop"));
    check(await linksTo(path.join(d, "loop")).then(() => false, () => true), "a loop ends");
  }
}

done();
