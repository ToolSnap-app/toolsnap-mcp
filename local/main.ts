#!/usr/bin/env node
// ToolSnap local companion: an MCP server over stdio that runs the file tools
// on this machine. This release is offline only: nothing leaves the machine.

import { createInterface } from "node:readline";
import { createServer } from "./server.js";
import { outDirIsARoot } from "./output.js";
import { VERSION } from "./version.js";

const USAGE = `toolsnap ${VERSION}: ToolSnap local companion (MCP server over stdio)

Usage: toolsnap --offline [--root <folder>]... [--out-dir <folder>] [--allow-hidden]

  --offline        Run only the tools that work on local files; no network.
  --root <folder>  Folder the tools may read and write (repeatable). When
                   given, the folders your MCP client shares are ignored.
                   Without it, only the client's folders (not a folder that
                   holds your home, nor / or a folder right below it); with
                   neither, every tool answers with an error.
  --out-dir <folder>
                   Where output_path writes (inside a --root or shared
                   folder). Default: toolsnap-out/ in the first one.
  --allow-hidden   Also read hidden files (.env, .git/...) and key files
                   (*.pem, *.key, id_rsa*). Off by default.
  --version, --help
`;

function parse(argv: string[]): { offline: boolean; roots: string[]; outDir?: string; allowHidden: boolean; help: boolean; version: boolean; error?: string } {
  const out = { offline: false, roots: [] as string[], outDir: undefined as string | undefined, allowHidden: false, help: false, version: false, error: undefined as string | undefined };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--offline") out.offline = true;
    else if (a === "--allow-hidden") out.allowHidden = true;
    else if (a === "--help" || a === "-h") out.help = true;
    else if (a === "--version" || a === "-v") out.version = true;
    else if (a === "--root") {
      const v = argv[++i];
      if (!v) out.error = "--root needs a folder";
      else out.roots.push(v);
    } else if (a.startsWith("--root=")) out.roots.push(a.slice("--root=".length));
    else if (a === "--out-dir") {
      const v = argv[++i];
      if (!v) out.error = "--out-dir needs a folder";
      else out.outDir = v;
    } else if (a.startsWith("--out-dir=")) out.outDir = a.slice("--out-dir=".length);
    else out.error = `Unknown argument: ${a}`;
  }
  return out;
}

async function main(): Promise<void> {
  const args = parse(process.argv.slice(2));
  if (args.version) return void process.stdout.write(VERSION + "\n");
  if (args.help) return void process.stdout.write(USAGE);
  if (args.error || !args.offline) {
    process.stderr.write((args.error ? args.error + "\n" : "") + (args.offline ? "" : "This release only runs with --offline (forwarding to mcp.toolsnap.app comes later).\n") + "\n" + USAGE);
    process.exit(2);
  }

  if (args.outDir && outDirIsARoot(args.outDir, args.roots, process.cwd())) {
    process.stderr.write(`--out-dir ${args.outDir} is also a --root. The output folder must be a subfolder (for example ${args.outDir}/toolsnap-out), so that results never land next to the project's own files.\n`);
    process.exit(2);
  }

  // Offline means offline: any tool that tries to fetch fails here, whatever its code does.
  globalThis.fetch = (() => Promise.reject(new Error("Offline mode: network access is disabled."))) as typeof fetch;
  // Nothing a tool logs may corrupt the JSON-RPC stream on stdout.
  console.log = (...a: unknown[]) => console.error(...a);
  console.info = console.log;

  const server = createServer({ send: (l) => process.stdout.write(l + "\n"), roots: args.roots, outDir: args.outDir, allowHidden: args.allowHidden, offline: true });
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => void server.receive(line));
  rl.on("close", () => void server.idle().then(() => process.exit(0)));
}

void main();
