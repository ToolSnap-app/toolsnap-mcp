// The companion's LocalReader: reads files only inside the allowed folders
// (roots). Every path is checked lexically first (no UNC or device paths),
// then resolved with realpath BEFORE the root check, so `..` and symbolic
// links that point outside a root are refused. Only regular files are opened.
// Hidden files and key files are not readable unless --allow-hidden is given.
// Read-only.
//
// Known limit: between the checks and the open() a file can be swapped for a
// link by another process on the machine (check-then-open race). The agent
// cannot do it with these tools alone; O_NOFOLLOW narrows the window.

import { constants } from "node:fs";
import { open, readdir, realpath, stat } from "node:fs/promises";
import { Readable } from "node:stream";
import os from "node:os";
import path from "node:path";
import type { LocalReader } from "../src/tools/input.js";

export const NO_ROOTS_MESSAGE =
  "No folder is shared with the ToolSnap companion, so nothing can be read or written. " +
  'Add --root <folder> to the server command (for example "args": ["--offline", "--root", "/path/to/folder"]), ' +
  "or share a folder from your MCP client (roots).";

function outside(p: string): Error {
  return new Error(`Path outside the allowed folders: ${p}. The companion only reads inside the folders it was given (--root or the client's roots).`);
}

/**
 * Lexical refusal, before any call that touches the file system: a UNC path
 * (\\host\share), a \\?\ or \\.\ path would make Windows open a network or
 * device connection just to resolve it.
 */
export function forbiddenPath(p: string): string | null {
  if (p.includes("\0")) return "The path contains a NUL byte.";
  if (/^\\\\/.test(p) || (process.platform === "win32" && /^\/\//.test(p))) {
    return "Network (UNC) and device paths are not allowed. Use a local folder path.";
  }
  return null;
}

const SENSITIVE_NAME = /(\.pem|\.key)$|^id_rsa|^id_ed25519/i;

/** True when a path relative to a root has a hidden component or is a key file. */
export function hiddenViolation(relPath: string): boolean {
  const segs = relPath.split(/[\\/]/).filter(Boolean);
  if (segs.some((s) => s.startsWith("."))) return true;
  return SENSITIVE_NAME.test(segs[segs.length - 1] ?? "");
}

export interface GuardOptions {
  cwd?: string;
  allowHidden?: boolean;
}

export class RootsGuard {
  private announced: string[] = [];
  private cwd: string;
  readonly allowHidden: boolean;
  constructor(private explicit: string[], opts: GuardOptions = {}) {
    this.cwd = opts.cwd ?? process.cwd();
    this.allowHidden = opts.allowHidden === true;
  }

  /** Roots the MCP client announced. Ignored whenever --root was given. */
  setAnnounced(roots: string[]): void {
    this.announced = roots;
  }

  expand(p: string): string {
    if (p === "~") return os.homedir();
    if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(os.homedir(), p.slice(2));
    return p;
  }

  private async resolveRoot(r: string): Promise<{ raw: string; real: string } | null> {
    if (forbiddenPath(r)) return null;
    const raw = path.resolve(this.cwd, this.expand(r));
    try {
      return { raw, real: await realpath(raw) };
    } catch {
      return null; // a root that does not exist grants nothing
    }
  }

  /**
   * The roots in force. With --root, only those (the client's are ignored).
   * Otherwise the client's, minus the filesystem root, a drive root and the
   * home folder. Never the working directory. Throws when there are none.
   */
  async roots(): Promise<{ raw: string; real: string }[]> {
    const out: { raw: string; real: string }[] = [];
    if (this.explicit.length) {
      for (const r of this.explicit) {
        const x = await this.resolveRoot(r);
        if (x) out.push(x);
      }
    } else {
      const home = await realpath(os.homedir()).catch(() => os.homedir());
      for (const r of this.announced) {
        const x = await this.resolveRoot(r);
        if (!x) continue;
        if (path.parse(x.real).root === x.real || x.real === home) continue;
        out.push(x);
      }
    }
    if (out.length === 0) throw new Error(NO_ROOTS_MESSAGE);
    return out;
  }

  /** True when `real` (already a realpath) is a root or inside one. */
  static within(real: string, root: string): boolean {
    const rel = path.relative(root, real);
    return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
  }

  /** realpath of an existing path, which must be inside a root and not hidden. */
  async resolveExisting(p: string): Promise<string> {
    const bad = forbiddenPath(p);
    if (bad) throw new Error(bad);
    const roots = await this.roots();
    const abs = path.resolve(this.cwd, this.expand(p));
    let real: string;
    try {
      real = await realpath(abs);
    } catch {
      // Do not reveal whether something exists outside the roots.
      if (!roots.some((r) => RootsGuard.within(abs, r.raw) || RootsGuard.within(abs, r.real))) throw outside(p);
      throw new Error(`File not found: ${p}`);
    }
    const root = roots.find((r) => RootsGuard.within(real, r.real));
    if (!root) throw outside(p);
    if (!this.allowHidden) {
      const deny =
        hiddenViolation(path.relative(root.real, real)) ||
        (roots.some((r) => RootsGuard.within(abs, r.raw)) && hiddenViolation(path.relative(roots.find((r) => RootsGuard.within(abs, r.raw))!.raw, abs)));
      if (deny) {
        throw new Error(`Refusing to read ${p}: hidden files and key files are off limits. Start the companion with --allow-hidden to read them.`);
      }
    }
    return real;
  }

  /** The real root that contains `real` (a realpath). */
  async rootOf(real: string): Promise<string> {
    for (const r of await this.roots()) if (RootsGuard.within(real, r.real)) return r.real;
    throw outside(real);
  }
}

const notRegular = (p: string) => new Error(`Not a regular file: ${p}. Only regular files are read (no pipes, devices or folders).`);

/** open() that cannot block on a pipe and does not follow a final link. */
async function openRegular(real: string, p: string) {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const fh = await open(real, flags);
  const st = await fh.stat();
  if (!st.isFile()) {
    await fh.close();
    throw notRegular(p);
  }
  return { fh, st };
}

const MAX_DEPTH = 12;
const MAX_VISITED = 20_000;

export function makeReader(guard: RootsGuard): LocalReader {
  return {
    async read(p, { maxBytes }) {
      const real = await guard.resolveExisting(p);
      // stat first: open() on a pipe would wait for a writer.
      if (!(await stat(real)).isFile()) throw notRegular(p);
      const { fh, st } = await openRegular(real, p);
      try {
        if (st.size > maxBytes) {
          throw new Error(`File too large: ${st.size} bytes (max ${maxBytes} for this tool).`);
        }
        const buf = new Uint8Array(st.size);
        let off = 0;
        while (off < buf.length) {
          const { bytesRead } = await fh.read(buf, off, buf.length - off, off);
          if (bytesRead === 0) break;
          off += bytesRead;
        }
        return buf.subarray(0, off);
      } finally {
        await fh.close();
      }
    },

    async stream(p) {
      const real = await guard.resolveExisting(p);
      if (!(await stat(real)).isFile()) throw notRegular(p);
      const { fh } = await openRegular(real, p);
      return Readable.toWeb(fh.createReadStream({ highWaterMark: 256 * 1024 })) as unknown as ReadableStream<Uint8Array>;
    },

    async list(p, { maxFiles, accept }) {
      const real = await guard.resolveExisting(p);
      const st = await stat(real);
      if (st.isFile()) return { files: [{ path: real, bytes: st.size }], truncated: false, isDir: false, skipped: [] };
      if (!st.isDirectory()) throw notRegular(p);
      const files: { path: string; bytes: number }[] = [];
      const skipped: string[] = [];
      let truncated = false; // stop: too many files or entries
      let tooDeep = false; // keep going, but say part was not searched
      let visited = 0;
      const walk = async (dir: string, depth: number): Promise<void> => {
        let entries;
        try {
          entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
        } catch (err) {
          skipped.push(`${dir} (${(err as NodeJS.ErrnoException).code ?? "unreadable"})`);
          return;
        }
        for (const e of entries) {
          if (truncated) return;
          if (++visited > MAX_VISITED) {
            truncated = true;
            return;
          }
          if (!guard.allowHidden && hiddenViolation(e.name)) continue;
          const full = path.join(dir, e.name);
          // Symbolic links are not followed while walking: a link could lead out of the roots.
          if (e.isDirectory()) {
            if (depth >= MAX_DEPTH) {
              tooDeep = true;
              continue;
            }
            await walk(full, depth + 1);
          } else if (e.isFile()) {
            if (accept && !accept(full)) continue;
            if (files.length >= maxFiles) {
              truncated = true;
              return;
            }
            try {
              files.push({ path: full, bytes: (await stat(full)).size });
            } catch {
              skipped.push(`${full} (unreadable)`);
            }
          }
        }
      };
      await walk(real, 0);
      return { files, truncated: truncated || tooDeep, isDir: true, skipped };
    },
  };
}
