// Which folders the companion may use. A folder is recognised by what it is on
// the disk (its device and inode), not only by how its path is written: one
// folder can have several paths (a second name of the same volume on macOS, a
// bind mount on Linux, another case) and one file several names (hard links).
// The text of the path is compared as well, and is what is left on a file
// system that gives no usable inode.

import { lstat, readdir, readlink, realpath, stat, statfs } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const win = process.platform === "win32";
const mac = process.platform === "darwin";

/** True when `p` is `folder` or inside it, by the text of two absolute paths. */
export function within(p: string, folder: string): boolean {
  const rel = path.relative(folder, p);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}

/** The text of a path as the system compares it. */
export const sameCase = (p: string) => (win || mac ? p.toLowerCase() : p);

/** Device and inode of a file or folder, or null when the system gives none. */
type Id = string;
export function idOfStat(st: { dev: bigint; ino: bigint }): Id | null {
  if (st.ino === 0n) return null;
  // Windows gives the volume number with 32 or 64 bits, depending on the call Node makes.
  return `${win ? BigInt.asUintN(32, st.dev) : st.dev}:${st.ino}`;
}
export const idOf = (p: string): Promise<Id | null> => stat(p, { bigint: true }).then(idOfStat, () => null);

/** `p` and the folders above it, up to `from` (left out) or the top. */
function upwards(p: string, from?: string): string[] {
  const out: string[] = [];
  for (let q = p; q !== from; q = path.dirname(q)) {
    out.push(q);
    if (path.dirname(q) === q) break;
  }
  return out;
}

// --- What is never read or written -------------------------------------------

export type Forbidden = "credentials" | "system";

export const FORBIDDEN: Readonly<Record<Forbidden, string>> = {
  credentials: "ToolSnap's credential files (~/.toolsnap, ~/.config/toolsnap) are never read or written by the companion, with any option.",
  system: "the system's own folders (/proc, /sys, /dev) are never read or written by the companion, with any option.",
};

/** The folders that are never used, with any option (--allow-hidden included), and never a root. */
export interface Never {
  /** As written and resolved. */
  dirs: [string, Forbidden][];
  /** What they are on the disk. For the credentials, also what they hold: a file under any other name, and the file a link there leads to. */
  ids: Map<Id, Forbidden>;
}

/** Other entries of the credential folders that are identified one by one; they usually hold a key each. */
const MAX_CREDENTIAL_ENTRIES = 256;

/** Processes, kernel and devices: not documents. None on Windows, where C:\dev is an ordinary folder. */
const SYSTEM_DIRS = win ? [] : ["/proc", "/sys", "/dev"];
/** statfs types of proc and sysfs, which can be mounted anywhere (a container often has /host/proc). */
const SYSTEM_FS = new Set([0x9fa0, 0x62656572]);

async function onSystemFs(p: string): Promise<boolean> {
  if (process.platform !== "linux") return false;
  return statfs(p).then((s) => SYSTEM_FS.has(s.type), () => false);
}

/** Asked once: they do not change while the companion runs. */
let systemIds: Promise<(Id | null)[]> | undefined;

/** ToolSnap's own credential folders (~/.toolsnap: wallet key; ~/.config/toolsnap: API key) and the system's (/proc, /sys, /dev). */
export async function neverUsed(home = os.homedir()): Promise<Never> {
  const dirs = new Map<string, Forbidden>();
  const realHome = await realpath(home).catch(() => home);
  const written = [...new Set([home, realHome])].flatMap((h) => [path.join(h, ".toolsnap"), path.join(h, ".config", "toolsnap")]);
  const resolved = await Promise.all(written.map((d) => realpath(d).catch(() => d)));
  for (const d of [...written, ...resolved]) dirs.set(d, "credentials");
  const ids = new Map<Id, Forbidden>();
  // An identity that the home folder shares with what it holds tells nothing apart.
  const homeId = await idOf(home);
  const add = (id: Id | null) => !!id && id !== homeId && !ids.has(id) && !!ids.set(id, "credentials");
  let left = MAX_CREDENTIAL_ENTRIES;
  const identify = async (dir: string): Promise<void> => {
    if (!add(await idOf(dir))) return;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const e of entries.sort((a, b) => Number(a.isDirectory()) - Number(b.isDirectory()))) {
      if (left-- <= 0) return;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) await identify(full);
      else {
        const st = await stat(full, { bigint: true }).catch(() => null);
        if (st?.isFile()) add(idOfStat(st));
      }
    }
  };
  // The two key files first: however much there is next to them, they are identified.
  for (const d of new Set(resolved)) for (const key of ["wallet.key", "api-key"]) add(await idOf(path.join(d, key)));
  for (const d of new Set(resolved)) await identify(d);
  for (const d of SYSTEM_DIRS) dirs.set(d, "system");
  for (const id of await (systemIds ??= Promise.all(SYSTEM_DIRS.map(idOf)))) if (id) ids.set(id, "system");
  return { dirs: [...dirs], ids };
}

/** By the text of the path alone. */
export const forbiddenText = (p: string, never: Never): Forbidden | null => never.dirs.find(([d]) => within(sameCase(p), sameCase(d)))?.[1] ?? null;

/**
 * Whether `p` (absolute) is one of the folders that are never used, or is
 * inside one. Every folder above it is looked at, up to `from` (a folder
 * already checked) or the top. `p` may not exist yet: what exists above it
 * decides.
 */
export async function forbidden(p: string, never: Never, from?: string): Promise<Forbidden | null> {
  const text = forbiddenText(p, never);
  if (text) return text;
  const folders = upwards(p, from);
  const stats = await Promise.all(folders.map((q) => stat(q, { bigint: true }).catch(() => null)));
  for (const [i, st] of stats.entries()) {
    const why = st && never.ids.get(idOfStat(st) ?? "");
    if (why) return why;
    // What is mounted inside proc or sysfs counts as them; a file system can only start where the device changes.
    if (st?.dev !== stats[i + 1]?.dev && (await onSystemFs(folders[i]))) return "system";
  }
  return null;
}

/** The same for an entry met while walking a folder already checked: its stat, and the device of that folder. */
export async function forbiddenEntry(p: string, st: { dev: bigint; ino: bigint }, folderDev: bigint | undefined, never: Never): Promise<boolean> {
  if (forbiddenText(p, never) || never.ids.has(idOfStat(st) ?? "")) return true;
  // Another file system can only start where the device changes.
  return st.dev !== folderDev && (await onSystemFs(p));
}

// --- The home folder -----------------------------------------------------------

/** On macOS, where the volume that holds /Users, /private… is also mounted whole. */
const DATA_VOLUME = "/System/Volumes/Data";
/** On macOS, a prefix that names the same path without following links. */
const NO_FOLLOW = "/.nofollow";

const without = (p: string, prefix: string) => (mac && within(p, prefix) ? path.join("/", path.relative(prefix, p)) : p);

/** How many folders below the top of the disk `p` is. */
export function depthOf(p: string): number {
  const plain = without(without(p, NO_FOLLOW), DATA_VOLUME);
  return path.relative(path.parse(plain).root, plain).split(path.sep).filter(Boolean).length;
}

/**
 * True when `folder` is the home folder or one above it, under any of its
 * paths. It is answered from the home folder up, by what each folder is on the
 * disk: nothing that `folder` holds is looked at. Both paths are real ones.
 */
export async function aboveHome(folder: string, home: string): Promise<boolean> {
  const plain = without(folder, NO_FOLLOW);
  if (within(home, plain) || (mac && within(DATA_VOLUME + home, plain))) return true;
  const id = await idOf(folder);
  if (!id) return false;
  for (const q of upwards(home)) if ((await idOf(q)) === id) return true;
  return false;
}

/**
 * The same, and also true when the home folder is found by going down from
 * `folder`, as when it is mounted there. Only for refusing `folder`: what it
 * holds takes part in the answer.
 */
export async function holdsHome(folder: string, home: string): Promise<boolean> {
  if (await aboveHome(folder, home)) return true;
  const id = await idOf(home);
  if (!id) return false;
  // `folder` can be another name of any of the folders above the home folder.
  const parts = path.relative(path.parse(home).root, home).split(path.sep).filter(Boolean);
  for (let i = 0; i <= parts.length; i++) if ((await idOf(path.join(folder, ...parts.slice(i)))) === id) return true;
  return false;
}

// --- Shared folders reached through links ----------------------------------------

/** As many as the systems themselves follow. */
const MAX_LINKS = 40;

/**
 * Every symbolic link followed on the way to `p`, each with the real path of
 * the folder that holds it. A link that leads to a network path (Windows) or
 * to a volume without a letter ends the walk.
 */
export async function linksTo(p: string): Promise<string[]> {
  const links: string[] = [];
  let cur = path.parse(p).root;
  let rest = p.slice(cur.length).split(path.sep).filter(Boolean);
  while (rest.length) {
    const part = rest.shift()!;
    if (part === ".") continue;
    if (part === "..") {
      cur = path.dirname(cur);
      continue;
    }
    const next = path.join(cur, part);
    if (!(await lstat(next)).isSymbolicLink()) {
      cur = next;
      continue;
    }
    links.push(next);
    if (links.length > MAX_LINKS) throw new Error("too many links");
    let target = await readlink(next);
    if (win) target = target.replace(/^\\\\\?\\(?=[A-Za-z]:)/, "");
    if (win && /^[\\/]{2}/.test(target)) break;
    const { root } = path.parse(target);
    if (root) cur = path.resolve(cur, root);
    rest = [...target.slice(root.length).split(win ? /[\\/]/ : "/").filter(Boolean), ...rest];
  }
  return links;
}

/** The folder of the repository that holds `dir` (the nearest one), or null. */
async function repositoryOf(dir: string): Promise<string | null> {
  for (const d of upwards(dir)) {
    for (const mark of [".git", ".hg", ".svn", ".jj"]) {
      if (await lstat(path.join(d, mark)).then(() => true, () => false)) return d;
    }
  }
  return null;
}

/** The path of `real` relative to `folder` when it is inside it, else null. */
async function below(real: string, folder: string): Promise<string | null> {
  const same = await realpath(folder).catch(() => folder);
  if (within(real, same)) return path.relative(same, real);
  const id = await idOf(folder);
  for (const q of id ? upwards(real) : []) if ((await idOf(q)) === id) return path.relative(q, real);
  return null;
}

/**
 * A link that a repository carries is the repository's choice, not the
 * person's. It is followed to a shared folder only while it stays inside that
 * repository and does not lead to a hidden folder of it (`hidden` says which
 * are; null: all may be read). Returns the link that does not, and its repository.
 * A repository that is the home folder itself, or above it, is the person's own:
 * that is settled without looking at what the repository holds.
 */
export async function strayLink(links: string[], real: string, home: string, hidden: ((rel: string) => boolean) | null): Promise<{ link: string; repository: string; out: boolean } | null> {
  for (const link of links) {
    const repository = await repositoryOf(path.dirname(link));
    if (!repository || (await aboveHome(repository, home))) continue;
    const rel = await below(real, repository);
    if (rel === null) return { link, repository, out: true };
    if (hidden?.(rel)) return { link, repository, out: false };
  }
  return null;
}
