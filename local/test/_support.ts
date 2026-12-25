// Shared helpers for the companion's tests: a line-based MCP client over a
// child process, a tiny assert, and temp folders.
import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createInterface } from "node:readline";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const here = path.dirname(fileURLToPath(import.meta.url));
export const repo = path.resolve(here, "../..");
export const BUNDLE = path.join(repo, "local/dist/toolsnap.mjs");

let failures = 0;
export function check(cond: unknown, msg: string): void {
  if (!cond) {
    failures++;
    console.error(`FAIL: ${msg}`);
  } else console.log(`ok: ${msg}`);
}
export function done(): void {
  if (failures) {
    console.error(`${failures} failure(s)`);
    process.exit(1);
  }
  process.exit(0);
}

const dirs: string[] = [];
const children = new Set<ChildProcess>();

/** A child process that uses the temp folders: if it is still alive when the test ends, it is killed before they are deleted. */
export function track<T extends ChildProcess>(child: T): T {
  children.add(child);
  child.once("exit", () => children.delete(child));
  return child;
}

/** Synchronous: done() ends with process.exit, and nothing asynchronous runs after it. */
function cleanUp(): void {
  if (process.env.TOOLSNAP_TEST_KEEP_TMP === "1") {
    for (const dir of dirs) console.error(`kept: ${dir}`);
    return;
  }
  for (const child of children) child.kill("SIGKILL");
  for (const dir of dirs) {
    try {
      // The retries are for a child that is still dying (and for Windows, which locks open files).
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch (e) {
      console.error(`could not delete ${dir}: ${(e as Error).message}`);
    }
  }
}

/**
 * A new temp folder, deleted when the process ends: tests passed, failed,
 * threw or were interrupted (Ctrl+C). TOOLSNAP_TEST_KEEP_TMP=1 keeps them all.
 */
export async function tmpDir(): Promise<string> {
  if (!dirs.length) {
    process.once("exit", cleanUp);
    // Without a listener a signal ends the process with no "exit" event. It stays on: a second Ctrl+C must not cut the cleaning short.
    for (const [signal, n] of [["SIGHUP", 1], ["SIGINT", 2], ["SIGTERM", 15]] as const) process.on(signal, () => process.exit(128 + n));
  }
  const dir = mkdtempSync(path.join(os.tmpdir(), "toolsnap-local-"));
  dirs.push(dir);
  return realpathSync.native(dir); // .native also expands Windows short names (RUNNER~1), as the companion does
}

export interface Client {
  child: ChildProcessWithoutNullStreams;
  stderr: string[];
  /** Every line the companion wrote to stdout. */
  stdout: string[];
  call(method: string, params?: unknown): Promise<any>;
  tool(name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }>;
  notify(method: string, params?: unknown): void;
  close(): Promise<void>;
}

export function startClient(
  args: string[],
  opts: { nodeArgs?: string[]; cwd?: string; roots?: string[]; rootUris?: string[]; noRootsReply?: boolean; script?: string; env?: NodeJS.ProcessEnv } = {},
): Client {
  const child = track(spawn(process.execPath, [...(opts.nodeArgs ?? []), opts.script ?? BUNDLE, ...args], { cwd: opts.cwd ?? repo, stdio: ["pipe", "pipe", "pipe"], ...(opts.env ? { env: opts.env } : {}) }));
  const stderr: string[] = [];
  child.stderr.on("data", (d) => stderr.push(String(d)));
  const waiting = new Map<number, (m: any) => void>();
  const stdout: string[] = [];
  const rl = createInterface({ input: child.stdout });
  rl.on("line", (line) => {
    stdout.push(line);
    const msg = JSON.parse(line); // stdout must be pure JSON-RPC
    if (msg.method === "roots/list") {
      if (opts.noRootsReply) return;
      const uris = opts.rootUris ?? (opts.roots ?? []).map((r) => pathToFileURL(r).href);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { roots: uris.map((uri) => ({ uri, name: "r" })) } }) + "\n");
      return;
    }
    waiting.get(msg.id)?.(msg);
  });
  let n = 0;
  const call = (method: string, params?: unknown) =>
    new Promise<any>((resolve, reject) => {
      const id = ++n;
      const t = setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), 60_000);
      waiting.set(id, (m) => {
        clearTimeout(t);
        resolve(m);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  return {
    child,
    stderr,
    stdout,
    call,
    notify: (method, params) => void child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n"),
    async tool(name, a) {
      const r = await call("tools/call", { name, arguments: a });
      if (r.error) return { text: JSON.stringify(r.error), isError: true };
      return { text: r.result.content.map((c: { text: string }) => c.text).join("\n"), isError: !!r.result.isError };
    },
    close: () =>
      new Promise<void>((resolve) => {
        child.once("exit", () => resolve());
        child.stdin.end();
      }),
  };
}

export async function initialized(c: Client, withRoots = false): Promise<void> {
  await c.call("initialize", { protocolVersion: "2025-06-18", capabilities: withRoots ? { roots: {} } : {}, clientInfo: { name: "test", version: "1" } });
  c.notify("notifications/initialized");
}

/**
 * A clean environment for an online companion: HOME points at an empty temp
 * folder (so no real ~/.config/toolsnap/api-key or wallet is ever read), no
 * keychain, no TOOLSNAP_* from the developer's shell.
 */
export function onlineEnv(home: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, TOOLSNAP_NO_KEYCHAIN: "1", ...extra };
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  return env;
}
