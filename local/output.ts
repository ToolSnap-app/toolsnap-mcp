// `output_path`: write a tool's result to a file instead of returning it, and
// answer with a receipt.
//
// The rule is structural, not a list of bad names: the companion writes only
// inside ONE output folder, `toolsnap-out/` in the first root (or the folder
// given with --out-dir, which must be inside a root). The agent never chooses
// that folder: `output_path` is a path RELATIVE to it, made only of ASCII
// letters, digits, `.`, `_` and `-`, so Unicode look-alikes, invisible
// characters and file-system case folding have nothing to work with. On top
// of that: data extensions only, and never an agent instruction file name,
// because agents also load those from subfolders. Never overwrites without
// `overwrite: true`, never follows a symbolic link at the target. A new file
// is 0644; a replaced file keeps its mode.

import { createHash, randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { RootsGuard as Guard, hiddenViolation, type RootsGuard } from "./reader.js";

export const OUTPUT_DIR_NAME = "toolsnap-out";
export const OUTPUT_EXTENSIONS = [".md", ".txt", ".csv", ".tsv", ".json", ".jsonl"];
/** Files agents load as instructions, also from subfolders. Compared case-insensitively. */
const INSTRUCTION_NAMES = new Set(["claude.md", "claude.local.md", "agents.md", "agent.md", "gemini.md", "skill.md", "readme.md"]);
/** One path component: ASCII only, no leading dot, at most 100 characters. */
const COMPONENT = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}$/;
/** All of output_path; no system takes a much longer path. */
const MAX_TARGET = 1000;
/** Windows device names (CON, NUL.txt…) open a device, not a file. */
const WINDOWS_DEVICE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i;

/**
 * Check `output_path` as text and split it into components. Throws with the
 * reason when it is refused. Nothing on disk is touched.
 */
export function outputComponents(target: string, extensions: readonly string[] = OUTPUT_EXTENSIONS): string[] {
  const usage = `output_path is a file name relative to the companion's output folder (${OUTPUT_DIR_NAME}/), for example "results/rows.csv".`;
  if (!target || typeof target !== "string") throw new Error(usage);
  if (path.posix.isAbsolute(target) || path.win32.isAbsolute(target) || /^[A-Za-z]:/.test(target) || target.startsWith("~")) {
    throw new Error(`output_path may not be absolute. ${usage}`);
  }
  if (target.length > MAX_TARGET) throw new Error(`output_path is too long: ${MAX_TARGET} characters at most.`);
  const segs = target.split(/[\\/]/);
  for (const s of segs) {
    if (s === "" || s === "." || s === "..") throw new Error(`output_path may not contain empty, "." or ".." parts. ${usage}`);
    if (!COMPONENT.test(s) || s.endsWith(".")) {
      throw new Error(`output_path part "${s}" is not allowed: use only ASCII letters, digits, ".", "_" and "-", not starting with "." and not ending with ".", 100 characters at most.`);
    }
    if (WINDOWS_DEVICE.test(s)) throw new Error(`output_path part "${s}" is a Windows device name.`);
  }
  const name = segs[segs.length - 1].toLowerCase();
  if (INSTRUCTION_NAMES.has(name)) throw new Error(`output_path may not be ${segs[segs.length - 1]}: agent instruction files are never written.`);
  if (!extensions.some((e) => name.endsWith(e))) throw new Error(`output_path must end in one of ${extensions.join(", ")}.`);
  return segs;
}

/** Files and bytes one companion process may write through output_path. */
export const SESSION_MAX_FILES = 1000;
export const SESSION_MAX_BYTES = 1_000_000_000;
export interface WriteQuota {
  files: number;
  bytes: number;
}
export const newQuota = (): WriteQuota => ({ files: 0, bytes: 0 });

/**
 * Walk from `base` (a real directory) through `parts`, one component at a
 * time: each one must be a real directory, never a symbolic link or a file.
 * A missing one is created (not recursively) and checked again. Nothing is
 * created before the component above it has been checked, so a link inside
 * the chain can never make us create folders somewhere else.
 */
async function walkFolders(base: string, parts: string[], label: string, create: boolean): Promise<string> {
  let cur = base;
  for (const part of parts) {
    const next = path.join(cur, part);
    let st = await lstat(next).catch(() => null);
    if (!st && create) {
      try {
        await mkdir(next); // one level, never recursive
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code !== "EEXIST") throw new Error(`Cannot create the ${label} ${next} (${code ?? "error"}). Check that the shared folder is writable, or pass --out-dir to a writable folder inside it.`);
      }
      st = await lstat(next).catch(() => null);
    }
    if (!st) throw new Error(`The ${label} ${next} does not exist.`);
    if (st.isSymbolicLink()) throw new Error(`The ${label} ${next} is a symbolic link; refusing to write through it. Remove the link or pass --out-dir to a real folder.`);
    if (!st.isDirectory()) throw new Error(`The ${label} ${next} is a file, not a folder. Remove it or pass --out-dir to another folder.`);
    cur = next;
  }
  return cur;
}

/**
 * The output folder: toolsnap-out/ in the first root, or --out-dir (inside a
 * root, and not a root itself). Every component from the root down must be a
 * real folder, never a link: a repository cannot redirect the output by
 * shipping its own `toolsnap-out -> .`.
 */
async function outputFolder(guard: RootsGuard, outDir: string | undefined): Promise<string> {
  const roots = await guard.roots();
  let root = roots[0];
  let parts = [OUTPUT_DIR_NAME];
  if (outDir) {
    const wanted = guard.lexical(outDir);
    const hit = roots.find((r) => Guard.within(wanted, r.raw) || Guard.within(wanted, r.real));
    if (!hit) throw new Error(`The output folder ${wanted} is not inside a shared folder. Pass an --out-dir inside one of them.`);
    root = hit;
    const rel = Guard.within(wanted, hit.real) ? path.relative(hit.real, wanted) : path.relative(hit.raw, wanted);
    if (rel === "") throw new Error(`--out-dir ${outDir} is a shared folder itself. Use a subfolder of it, such as ${path.join(outDir, OUTPUT_DIR_NAME)}.`);
    parts = rel.split(path.sep).filter(Boolean);
  }
  if (hiddenViolation(parts.join(path.sep))) throw new Error("The output folder may not be hidden.");
  await guard.refuseForbidden(path.join(root.real, ...parts));
  return walkFolders(root.real, parts, "output folder", true);
}

/** True when --out-dir names one of the --root folders (checked at start). */
export function outDirIsARoot(outDir: string, roots: string[], cwd: string): boolean {
  const norm = (p: string) => path.resolve(cwd, p).replace(/[\\/]+$/, "");
  return roots.some((r) => norm(r) === norm(outDir));
}

const quotaError = (quota: WriteQuota) =>
  new Error(
    `output_path limit reached for this session: at most ${SESSION_MAX_FILES} files or ${SESSION_MAX_BYTES / 1_000_000_000} GB (written so far: ${quota.files} files, ${(quota.bytes / 1_000_000).toFixed(1)} MB). Restart the companion to reset it.`,
  );

/** Where output_path lands, with its folders made and checked, and the file already there (refused without overwrite). */
async function destination(guard: RootsGuard, outDir: string | undefined, target: string, segs: string[], overwrite: boolean) {
  const folder = await outputFolder(guard, outDir);
  // Subfolders of output_path: same walk, inside the output folder only.
  const subfolders = segs.slice(0, -1);
  if (subfolders.length) await guard.refuseForbidden(path.join(folder, ...subfolders));
  const parent = await walkFolders(folder, subfolders, "output subfolder", true);
  const dest = path.join(parent, segs[segs.length - 1]);
  const existing = await lstat(dest).catch(() => null);
  if (existing) {
    if (existing.isSymbolicLink()) throw new Error("output_path is a symbolic link; refusing to write through it.");
    if (!existing.isFile()) throw new Error("output_path exists and is not a regular file.");
    if (!overwrite) throw new Error(`output_path already exists: ${target}. Pass overwrite: true to replace it.`);
    await guard.refuseForbidden(dest);
  }
  return { parent, dest, existing };
}

/** The refusals of writeOutput that can be known before there is anything to write (pdf_ocr asks before reading pages for a minute). */
export async function checkOutput(guard: RootsGuard, outDir: string | undefined, target: string, overwrite: boolean, quota: WriteQuota, extensions: readonly string[] = OUTPUT_EXTENSIONS): Promise<void> {
  const segs = outputComponents(target, extensions);
  if (quota.files + 1 > SESSION_MAX_FILES || quota.bytes >= SESSION_MAX_BYTES) throw quotaError(quota);
  await destination(guard, outDir, target, segs, overwrite);
}

export async function writeOutput(
  guard: RootsGuard,
  outDir: string | undefined,
  target: string,
  text: string | Uint8Array,
  overwrite: boolean,
  quota: WriteQuota = newQuota(),
  /** Only pdf_ocr passes [".pdf"]: every other tool writes text with the data extensions. */
  extensions: readonly string[] = OUTPUT_EXTENSIONS,
): Promise<string> {
  const segs = outputComponents(target, extensions);
  const data = typeof text === "string" ? Buffer.from(text, "utf8") : Buffer.from(text.buffer, text.byteOffset, text.byteLength);
  if (quota.files + 1 > SESSION_MAX_FILES || quota.bytes + data.byteLength > SESSION_MAX_BYTES) throw quotaError(quota);
  const { parent, dest, existing } = await destination(guard, outDir, target, segs, overwrite);

  if (!existing) {
    // 'wx' fails if the file appeared in the meantime.
    const fh = await open(dest, "wx", 0o644).catch((e: NodeJS.ErrnoException) => {
      if (e.code === "EEXIST") throw new Error(`output_path already exists: ${target}. Pass overwrite: true to replace it.`);
      throw e;
    });
    try {
      await fh.writeFile(data);
    } finally {
      await fh.close();
    }
  } else {
    const tmp = path.join(parent, `.toolsnap-${randomBytes(6).toString("hex")}.tmp`);
    const mode = Number(existing.mode) & 0o7777;
    const fh = await open(tmp, "wx", 0o600);
    try {
      await fh.writeFile(data);
    } finally {
      await fh.close();
    }
    await chmod(tmp, mode).catch(() => {});
    try {
      await rename(tmp, dest);
    } catch (err) {
      await unlink(tmp).catch(() => {});
      throw err;
    }
  }

  quota.files += 1;
  quota.bytes += data.byteLength;
  return JSON.stringify({
    path: dest,
    bytes: data.byteLength,
    sha256: createHash("sha256").update(data).digest("hex"),
    ...(typeof text === "string" ? { head: text.split("\n").slice(0, 3).map((l) => (l.length > 200 ? l.slice(0, 200) + "…" : l)) } : {}),
  });
}
