// `output_path`: write a tool's result to a file inside the roots instead of
// returning it, and answer with a receipt. Never overwrites without
// `overwrite: true`, never writes hidden files or into hidden folders, never
// follows a symbolic link at the target. Only data extensions are allowed, and
// never a file an agent or a build would treat as instructions or code
// (CLAUDE.md, AGENTS.md, package.json, anything under node_modules…). A new
// file is 0644; a replaced file keeps its mode.

import { createHash, randomBytes } from "node:crypto";
import { chmod, lstat, open, realpath, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { RootsGuard as Guard, forbiddenPath, type RootsGuard } from "./reader.js";

export const OUTPUT_EXTENSIONS = [".md", ".txt", ".csv", ".tsv", ".json", ".jsonl"];
const DENIED_NAMES = new Set(["claude.md", "agents.md", "gemini.md", "skill.md", "readme.md", "package.json", "package-lock.json", "tsconfig.json", "composer.json"]);

/** Why a destination (relative to its root) is refused, or null. Case-insensitive. */
export function outputRefusal(relPath: string): string | null {
  const segs = relPath.split(/[\\/]/).filter(Boolean);
  const name = (segs[segs.length - 1] ?? "").toLowerCase();
  if (segs.some((s) => s.startsWith("."))) return "output_path may not be a hidden file or inside a hidden folder.";
  if (segs.some((s) => s.toLowerCase() === "node_modules")) return "output_path may not be inside node_modules.";
  if (DENIED_NAMES.has(name) || name.endsWith(".config.json")) return `output_path may not be ${segs[segs.length - 1]}: agent instruction files and manifests are never written.`;
  if (!OUTPUT_EXTENSIONS.some((e) => name.endsWith(e))) return `output_path must end in one of ${OUTPUT_EXTENSIONS.join(", ")}.`;
  return null;
}

export async function writeOutput(
  guard: RootsGuard,
  target: string,
  text: string,
  overwrite: boolean,
): Promise<string> {
  const bad = forbiddenPath(target);
  if (bad) throw new Error(bad);
  const abs = path.resolve(process.cwd(), guard.expand(target));
  const name = path.basename(abs);
  if (!name || name === "." || name === "..") throw new Error(`Invalid output_path: ${target}`);

  let parent: string;
  try {
    parent = await realpath(path.dirname(abs));
  } catch {
    throw new Error(`output_path folder does not exist: ${path.dirname(target)}`);
  }
  await guard.roots(); // no roots: the clear "pass --root" error, not "outside"
  const root = await guard.rootOf(parent).catch(() => {
    throw new Error(`output_path outside the allowed folders: ${target}`);
  });
  const rel = path.relative(root, path.join(parent, name));
  const refused = outputRefusal(rel);
  if (refused) throw new Error(refused);
  const dest = path.join(parent, name);
  if (!Guard.within(dest, root)) throw new Error(`output_path outside the allowed folders: ${target}`);

  let existing: Awaited<ReturnType<typeof lstat>> | null = null;
  try {
    existing = await lstat(dest);
  } catch {
    existing = null;
  }
  if (existing) {
    if (existing.isSymbolicLink()) throw new Error("output_path is a symbolic link; refusing to write through it.");
    if (!existing.isFile()) throw new Error("output_path exists and is not a regular file.");
    if (!overwrite) throw new Error(`output_path already exists: ${target}. Pass overwrite: true to replace it.`);
  }

  const data = Buffer.from(text, "utf8");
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

  return JSON.stringify({
    path: dest,
    bytes: data.byteLength,
    sha256: createHash("sha256").update(data).digest("hex"),
    head: text.split("\n").slice(0, 3).map((l) => (l.length > 200 ? l.slice(0, 200) + "…" : l)),
  });
}
