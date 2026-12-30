// The companion's LocalReader: reads files only inside the allowed folders
// (roots). Every path is checked lexically first (no UNC or device paths),
// then resolved with realpath BEFORE the root check, so `..` and symbolic
// links that point outside a root are refused. Only regular files are opened.
// Hidden files and key files are not readable unless --allow-hidden is given;
// ToolSnap's credentials and /proc, /sys and /dev never are (places.ts).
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
import { depthOf, FORBIDDEN, forbidden, forbiddenEntry, forbiddenText, holdsHome, idOf, linksTo, neverUsed, sameCase, strayLink, within } from "./places.js";

export const NO_ROOTS_MESSAGE =
  "No folder is shared with the ToolSnap companion, so nothing can be read or written. " +
  'Add --root <folder> to the server command (for example "args": ["--offline", "--root", "/path/to/folder"]), ' +
  "or share a folder from your MCP client (roots).";

function outside(p: string): Error {
  return new Error(`Path outside the allowed folders: ${p}. The companion only reads inside the folders it was given (--root or the client's roots).`);
}

/**
 * Lexical refusal, before any call that touches the file system: a path that
 * starts with two separators in any mix (\\host\share, //host/share,
 * /\\host, \\?\, \\.\) would make Windows open a network or device
 * connection just to resolve it. Checked on the text as given and again on
 * the result of resolve(), which on Windows turns /\\host\x into \\host\x.
 * `pathMod` and `cwd` are parameters so tests can run the Windows rules anywhere.
 */
export function checkLocalPath(p: string, pathMod: path.PlatformPath = path, cwd: string = process.cwd()): string {
  if (p.includes("\0")) throw new Error("The path contains a NUL byte.");
  const network = /^[\\/]{2}/;
  if (network.test(p)) throw new Error(NETWORK_PATH);
  const resolved = pathMod.resolve(cwd, p);
  if (network.test(resolved)) throw new Error(NETWORK_PATH);
  return resolved;
}
const NETWORK_PATH = "Network (UNC) and device paths are not allowed. Use a local folder path.";

/** checkLocalPath as a message instead of an exception (null when fine). */
export function forbiddenPath(p: string, pathMod: path.PlatformPath = path, cwd: string = process.cwd()): string | null {
  try {
    checkLocalPath(p, pathMod, cwd);
    return null;
  } catch (e) {
    return (e as Error).message;
  }
}

const SENSITIVE_NAME = /^id_(rsa|dsa|ecdsa|ed25519)|\.(pem|key|p12|pfx|ppk|jks|keystore|kdbx)$/i;

/** True when a path relative to a root has a hidden component or is a key file. */
export function hiddenViolation(relPath: string): boolean {
  const segs = relPath.split(/[\\/]/).filter(Boolean);
  if (segs.some((s) => s.startsWith("."))) return true;
  return SENSITIVE_NAME.test(segs[segs.length - 1] ?? "");
}

/** A root the client announced: its URI as sent, and the local path when it is a file: URI. */
export interface AnnouncedRoot {
  uri: string;
  path?: string;
  reason?: string;
}

export interface GuardOptions {
  cwd?: string;
  allowHidden?: boolean;
  /** Notices for the person (stderr), each one once. */
  log?: (message: string) => void;
}

interface Root {
  raw: string;
  real: string;
}

export class RootsGuard {
  private announced: AnnouncedRoot[] = [];
  readonly cwd: string;
  readonly allowHidden: boolean;
  /** Where each root led when it was first used, which is where it has to lead until a restart. */
  private readonly pinned = new Map<string, { real: string; id: string | null }>();
  /** The roots refused the last time they were looked at, for the errors about a path inside one. */
  private refused: { raw?: string; why: string }[] = [];
  private readonly said = new Set<string>();
  constructor(
    private explicit: string[],
    private opts: GuardOptions = {},
  ) {
    this.cwd = opts.cwd ?? process.cwd();
    this.allowHidden = opts.allowHidden === true;
  }

  /** On one line, whatever the names of the folders are. */
  private say(text: string): void {
    const message = text.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "?");
    if (this.said.has(message)) return;
    this.said.add(message);
    this.opts.log?.(message);
  }

  /** Roots the MCP client announced. Ignored whenever --root was given. */
  setAnnounced(roots: AnnouncedRoot[]): void {
    this.announced = roots;
  }

  expand(p: string): string {
    if (p === "~") return os.homedir();
    if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(os.homedir(), p.slice(2));
    return p;
  }

  /** The absolute path for `p`, after the network-path checks. Touches nothing. */
  lexical(p: string): string {
    return checkLocalPath(this.expand(p), path, this.cwd);
  }

  /** A root and where it leads, or why it is not used. `label` names it in the notices. */
  private async resolveRoot(r: string, label: string, shared: boolean): Promise<Root | { raw?: string; why: string }> {
    let raw: string;
    try {
      raw = this.lexical(r);
    } catch (e) {
      return { why: (e as Error).message };
    }
    let real: string;
    try {
      real = await realpath(raw);
    } catch {
      return { raw, why: "does not exist" }; // a root that does not exist grants nothing
    }
    const before = this.pinned.get(raw);
    if (before === undefined) {
      const why = await this.unusable(raw, real, label, shared);
      if (why) return { raw, why };
      this.pinned.set(raw, { real, id: await idOf(real) });
    } else if (before.real !== real && !(sameCase(before.real) === sameCase(real) && before.id !== null && before.id === (await idOf(real)))) {
      return { raw, why: `led to ${before.real} when the companion first used it and now leads to ${real}; restart the companion to use it there` };
    }
    return { raw, real };
  }

  /** Why a folder may not be a root, or null. Looked at once per root: after that it has to stay where it is. */
  private async unusable(raw: string, real: string, label: string, shared: boolean): Promise<string | null> {
    const never = await neverUsed();
    const place = (await forbidden(real, never)) ?? (await forbidden(raw, never));
    if (place) return place === "credentials" ? "holds ToolSnap's credentials" : "one of the system's own folders: /proc, /sys, /dev";
    const home = await realpath(os.homedir()).catch(() => os.homedir());
    if (shared) {
      if (depthOf(real) <= 1) return "too close to the top of the disk: / or a drive root, or one level below";
      if (await holdsHome(real, home)) return "contains your home folder";
    }
    const links = await linksTo(raw).catch(() => null);
    if (!links) return "its links cannot be followed";
    const stray = await strayLink(links, real, home, this.allowHidden ? null : hiddenViolation);
    if (stray) {
      return `the repository ${stray.repository} has a link there, ${stray.link}, that leads ${stray.out ? "out of it" : "to a hidden folder"}: ${real}. If that is the folder you want, share it by that path: --root ${real}`;
    }
    // The person's own link: said once, except for the system's at the top of the disk (/tmp on macOS).
    if (links.some((l) => depthOf(l) > 1)) this.say(`${label} is reached through a link: the folder in use is ${real}`);
    return null;
  }

  /**
   * The roots in force. With --root, only those (the client's are ignored).
   * Otherwise the client's, minus any that contains the home folder or sits
   * one level or less below / or a drive root. Never the working directory.
   * Throws when there are none, naming each refused root and why.
   */
  async roots(): Promise<Root[]> {
    const out: Root[] = [];
    const refused: { raw?: string; why: string }[] = [];
    const shared = this.explicit.length === 0;
    const asked = shared ? this.announced : this.explicit.map((r) => ({ uri: `--root ${r}`, path: r, reason: undefined }));
    for (const a of asked) {
      const x = a.path ? await this.resolveRoot(a.path, a.uri, shared) : { why: a.reason ?? "not a local file: URI" };
      if ("real" in x) out.push(x);
      else {
        refused.push({ ...x, why: `${a.uri} (${x.why})` });
        this.say(`shared folder not used: ${a.uri} (${x.why})`);
      }
    }
    this.refused = refused;
    if (out.length === 0) {
      if (refused.length === 0) throw new Error(NO_ROOTS_MESSAGE);
      throw new Error(
        `The shared folders were refused: ${refused.map((x) => x.why).join("; ")}. ` +
          'Give the companion the folder to work in with --root <folder> in the server command (for example "args": ["--offline", "--root", "/path/to/project"]).',
      );
    }
    return out;
  }

  /** The error for a path in no root: when it is in a refused one, why that one was refused. */
  private outside(p: string, abs: string): Error {
    const inRefused = this.refused.find((r) => r.raw !== undefined && within(abs, r.raw));
    return inRefused ? new Error(`Path in a shared folder that was refused: ${inRefused.why}.`) : outside(p);
  }

  /**
   * Where `p` points. An absolute path (or ~) is taken as it is. A relative
   * one is resolved against the roots, never against the working directory:
   * with one root, against it; with several, against the first in which the
   * file exists, and if none has it the error lists them.
   */
  private async locate(p: string, roots: Root[]): Promise<{ abs: string; real?: string }> {
    const expanded = this.expand(p);
    if (/^[A-Za-z]:(?![\\/])/.test(expanded)) {
      throw new Error(`Drive-relative paths such as ${p} are not allowed. Use a full path or one relative to the shared folder.`);
    }
    if (path.isAbsolute(expanded)) return { abs: checkLocalPath(expanded, path, this.cwd) };
    const tried: string[] = [];
    for (const r of roots) {
      const abs = checkLocalPath(expanded, path, r.raw);
      tried.push(r.raw);
      try {
        return { abs, real: await realpath(abs) };
      } catch {
        // not in this root
      }
    }
    if (roots.length === 1) return { abs: checkLocalPath(expanded, path, roots[0].raw) };
    throw new Error(`File not found in any shared folder: ${p}. Relative paths are looked up in: ${tried.join(", ")}.`);
  }

  /** True when `real` (already a realpath) is a root or inside one. */
  static within(real: string, root: string): boolean {
    return within(real, root);
  }

  /** Throws when `p` (absolute; it may not exist yet) is in a folder that is never used. */
  async refuseForbidden(p: string): Promise<void> {
    const place = await forbidden(p, await neverUsed());
    if (place) throw new Error(`Refusing to use ${p}: ${FORBIDDEN[place]}`);
  }

  /** realpath of an existing path, which must be inside a root and not hidden. */
  async resolveExisting(p: string): Promise<string> {
    const roots = await this.roots();
    const { abs, real: found } = await this.locate(p, roots);
    let real: string;
    if (found) real = found;
    else {
      try {
        real = await realpath(abs);
      } catch {
        // Do not reveal whether something exists outside the roots.
        if (!roots.some((r) => RootsGuard.within(abs, r.raw) || RootsGuard.within(abs, r.real))) throw this.outside(p, abs);
        throw new Error(`File not found: ${p}`);
      }
    }
    const root = roots.find((r) => RootsGuard.within(real, r.real));
    if (!root) throw this.outside(p, abs);
    const never = await neverUsed();
    const place = (await forbidden(real, never, root.real)) ?? forbiddenText(abs, never);
    if (place) throw new Error(`Refusing to read ${p}: ${FORBIDDEN[place]}`);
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

/** Not documents: the lock file Office keeps next to an open one, and what Windows leaves in a folder. */
const systemLeftover = (name: string) => name.startsWith("~$") || /^(thumbs\.db|desktop\.ini)$/i.test(name);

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
      if (st.isFile()) return { files: [{ path: real, bytes: st.size }], truncated: false, isDir: false, skipped: [], notAccepted: [] };
      if (!st.isDirectory()) throw notRegular(p);
      const files: { path: string; bytes: number }[] = [];
      const skipped: string[] = [];
      const notAccepted: string[] = [];
      const never = await neverUsed();
      let truncated = false; // stop: too many files or entries
      let tooDeep = false; // keep going, but say part was not searched
      let visited = 0;
      const walk = async (dir: string, depth: number, dev: bigint | undefined): Promise<void> => {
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
            const st = await stat(full, { bigint: true }).catch(() => null);
            if (st ? await forbiddenEntry(full, st, dev, never) : forbiddenText(full, never)) continue;
            if (depth >= MAX_DEPTH) {
              tooDeep = true;
              continue;
            }
            await walk(full, depth + 1, st?.dev);
          } else if (e.isFile()) {
            if (accept && !accept(full)) {
              if (!systemLeftover(e.name) && !forbiddenText(full, never)) notAccepted.push(full);
              continue;
            }
            const st = await stat(full, { bigint: true }).catch(() => null);
            if (st && (await forbiddenEntry(full, st, dev, never))) continue;
            if (files.length >= maxFiles) {
              truncated = true;
              return;
            }
            if (st) files.push({ path: full, bytes: Number(st.size) });
            else skipped.push(`${full} (unreadable)`);
          } else if (e.isSymbolicLink() && !forbiddenText(full, never)) {
            skipped.push(`${full} (symbolic link, not followed)`);
          }
        }
      };
      await walk(real, 0, (await stat(real, { bigint: true })).dev);
      return { files, truncated: truncated || tooDeep, isDir: true, dir: real, skipped, notAccepted };
    },
  };
}
