// The companion's LocalReader: reads files only inside the allowed folders
// (roots). Every path is resolved with realpath BEFORE the check, so `..` and
// symbolic links that point outside a root are refused. Read-only.

import { open, readdir, realpath, stat } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import os from "node:os";
import path from "node:path";
import type { LocalReader } from "../src/tools/input.js";

export class RootsGuard {
  private fixed: string[];
  private announced: string[] = [];
  constructor(fixedRoots: string[], private cwd: string = process.cwd()) {
    this.fixed = fixedRoots;
  }

  /** Roots the MCP client announced (replaces the previous announcement). */
  setAnnounced(roots: string[]): void {
    this.announced = roots;
  }

  /** The roots in force: --root plus the client's; the working directory if none. */
  roots(): string[] {
    const all = [...this.fixed, ...this.announced];
    return all.length ? all : [this.cwd];
  }

  expand(p: string): string {
    if (p === "~") return os.homedir();
    if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(os.homedir(), p.slice(2));
    return p;
  }

  private async realRoots(): Promise<string[]> {
    const out: string[] = [];
    for (const r of this.roots()) {
      try {
        out.push(await realpath(path.resolve(this.cwd, this.expand(r))));
      } catch {
        // A root that does not exist grants nothing.
      }
    }
    return out;
  }

  /** True when `real` (already a realpath) is a root or inside one. */
  static within(real: string, root: string): boolean {
    const rel = path.relative(root, real);
    return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
  }

  /** realpath of an existing path, which must be inside a root. */
  async resolveExisting(p: string): Promise<string> {
    const abs = path.resolve(this.cwd, this.expand(p));
    let real: string;
    try {
      real = await realpath(abs);
    } catch {
      // Do not reveal whether something exists outside the roots.
      const roots = await this.realRoots();
      if (!roots.some((r) => RootsGuard.within(path.resolve(abs), r))) throw outside(p);
      throw new Error(`File not found: ${p}`);
    }
    if (!(await this.realRoots()).some((r) => RootsGuard.within(real, r))) throw outside(p);
    return real;
  }

  /** Like resolveExisting, but also returns the root the path is under. */
  async rootOf(real: string): Promise<string> {
    for (const r of await this.realRoots()) if (RootsGuard.within(real, r)) return r;
    throw outside(real);
  }
}

function outside(p: string): Error {
  return new Error(`Path outside the allowed folders: ${p}. The companion only reads inside the folders your client shares (or --root).`);
}

const isHidden = (name: string) => name.startsWith(".");

export function makeReader(guard: RootsGuard): LocalReader {
  return {
    async read(p, { maxBytes }) {
      const real = await guard.resolveExisting(p);
      const fh = await open(real, "r");
      try {
        const st = await fh.stat();
        if (!st.isFile()) throw new Error(`Not a regular file: ${p}`);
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
      const st = await stat(real);
      if (!st.isFile()) throw new Error(`Not a regular file: ${p}`);
      return Readable.toWeb(createReadStream(real, { highWaterMark: 256 * 1024 })) as unknown as ReadableStream<Uint8Array>;
    },

    async list(p, { maxFiles }) {
      const real = await guard.resolveExisting(p);
      const st = await stat(real);
      if (st.isFile()) return { files: [{ path: real, bytes: st.size }], truncated: false, isDir: false };
      if (!st.isDirectory()) throw new Error(`Not a file or folder: ${p}`);
      const files: { path: string; bytes: number }[] = [];
      let truncated = false;
      const walk = async (dir: string): Promise<void> => {
        const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
        for (const e of entries) {
          if (truncated) return;
          if (isHidden(e.name)) continue;
          const full = path.join(dir, e.name);
          // Symbolic links are not followed while walking: a link could lead out of the roots.
          if (e.isDirectory()) await walk(full);
          else if (e.isFile()) {
            if (files.length >= maxFiles) {
              truncated = true;
              return;
            }
            files.push({ path: full, bytes: (await stat(full)).size });
          }
        }
      };
      await walk(real);
      return { files, truncated, isDir: true };
    },
  };
}
