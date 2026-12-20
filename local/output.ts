// `output_path`: write a tool's result to a file inside the roots instead of
// returning it, and answer with a receipt. Never overwrites without
// `overwrite: true`, never writes hidden files or into hidden folders, never
// sets an executable bit, never follows a symbolic link at the target.

import { createHash, randomBytes } from "node:crypto";
import { lstat, open, realpath, rename, unlink } from "node:fs/promises";
import path from "node:path";
import type { RootsGuard } from "./reader.js";
import { RootsGuard as Guard } from "./reader.js";

export async function writeOutput(
  guard: RootsGuard,
  target: string,
  text: string,
  overwrite: boolean,
): Promise<string> {
  const abs = path.resolve(process.cwd(), guard.expand(target));
  const name = path.basename(abs);
  if (!name || name === "." || name === "..") throw new Error(`Invalid output_path: ${target}`);

  let parent: string;
  try {
    parent = await realpath(path.dirname(abs));
  } catch {
    throw new Error(`output_path folder does not exist: ${path.dirname(target)}`);
  }
  const root = await guard.rootOf(parent).catch(() => {
    throw new Error(`output_path outside the allowed folders: ${target}`);
  });
  const rel = path.relative(root, path.join(parent, name));
  if (rel.split(path.sep).some((seg) => seg.startsWith("."))) {
    throw new Error("output_path may not be a hidden file or inside a hidden folder.");
  }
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
    const fh = await open(tmp, "wx", 0o644);
    try {
      await fh.writeFile(data);
    } finally {
      await fh.close();
    }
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
