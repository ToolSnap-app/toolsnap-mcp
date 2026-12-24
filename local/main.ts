#!/usr/bin/env node
// ToolSnap local companion: an MCP server over stdio. Tools that read local
// files run on this machine; everything else is forwarded to ToolSnap's
// server with your credentials. --offline: local tools only, no network.

import { isMainThread } from "node:worker_threads";
import { ocrCli } from "./ocr/engine.js";
import { createInterface } from "node:readline";
import { realpath } from "node:fs/promises";
import os from "node:os";
import { forbidden, neverUsed } from "./places.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkRemoteUrl, DEFAULT_REMOTE, Remote } from "./remote.js";
import { resolveApiKey, resolveWalletKey } from "./credentials.js";
import { depositVia, parsePriceList, Payer, usdcToMicro } from "./payments.js";
import { ALLOWED_PAY_TO, parsePayToList } from "./x402-fixed.js";
import { createServer } from "./server.js";
import { outDirIsARoot } from "./output.js";
import { VERSION } from "./version.js";

const USAGE = `toolsnap ${VERSION}: ToolSnap local companion (MCP server over stdio)

Usage: toolsnap [--offline] [--root <folder>]... [--out-dir <folder>] [--allow-hidden]

  By default the companion is your single ToolSnap connector: tools given a
  local path run here, everything else runs on ToolSnap's server. Online, an
  agent that reads local files and asks the server to fetch URLs can move
  content out across calls: for sensitive data, use --offline.

  --offline        Run only the tools that work on local files; no network.
  --root <folder>  Folder the tools may read and write (repeatable). When
                   given, the folders your MCP client shares are ignored.
                   Without it, only the client's folders (not a folder that
                   holds your home, nor / or a folder right below it); with
                   neither, every tool answers with an error. A link inside
                   a repository is followed only if it stays inside it; your
                   own links work. /proc, /sys, /dev and ToolSnap's own
                   credential folders are never read, with any option.
  --out-dir <folder>
                   Where output_path writes (inside a --root or shared
                   folder). Default: toolsnap-out/ in the first one.
  --allow-hidden   Also read hidden files (.env, .git/...) and key files
                   (*.pem, *.key, id_rsa*). Off by default.
  --version, --help

  toolsnap ocr install [--langs eng,spa]
                   Download pdf_ocr's engine once (Tesseract and PDFium in
                   WebAssembly plus language data, about 13 MB kept) from
                   registry.npmjs.org, each file checked against a pinned
                   hash. pdf_ocr then works offline. Never done implicitly.
  toolsnap ocr status | toolsnap ocr remove

Environment:
  TOOLSNAP_OCR_DIR        Where pdf_ocr's engine lives (default: your cache folder).
  TOOLSNAP_API_KEY        Your sk_ API key (or put it in ~/.config/toolsnap/api-key,
                          mode 600). Paid tools are charged to your balance.
  TOOLSNAP_WALLET_KEY     Optional x402 wallet (or ~/.toolsnap/wallet.key), used
                          only when there is no API key and a tool asks to be paid.
  TOOLSNAP_MAX_PRICE_USDC Most one paid call may cost (default 0.10), with the API
                          key or the wallet.
  TOOLSNAP_MAX_SESSION_USDC
                          Most a session may spend in total (default 1.00).
  TOOLSNAP_REMOTE         Server URL (default ${DEFAULT_REMOTE}),
                          without the API key: online, it does not start with one in it.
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

function die(message: string): never {
  process.stderr.write(message + "\n");
  process.exit(2);
  throw new Error("unreachable");
}

async function main(): Promise<void> {
  // `toolsnap ocr install|status|remove`: the only way pdf_ocr's engine is downloaded, run by the user.
  if (process.argv[2] === "ocr") {
    const code = await ocrCli(process.argv.slice(3), (s) => void process.stdout.write(s), (s) => void process.stderr.write(s));
    process.exit(code);
  }
  const args = parse(process.argv.slice(2));
  if (args.version) return void process.stdout.write(VERSION + "\n");
  if (args.help) return void process.stdout.write(USAGE);
  if (args.error) {
    process.stderr.write(args.error + "\n\n" + USAGE);
    process.exit(2);
  }

  if (args.outDir && outDirIsARoot(args.outDir, args.roots, process.cwd())) {
    process.stderr.write(`--out-dir ${args.outDir} is also a --root. The output folder must be a subfolder (for example ${args.outDir}/toolsnap-out), so that results never land next to the project's own files.\n`);
    process.exit(2);
  }

  // ToolSnap's credential folders and the system's own are never a root or the output folder.
  const never = await neverUsed();
  for (const r of [...args.roots, ...(args.outDir ? [args.outDir] : [])]) {
    const abs = path.resolve(r.startsWith("~") ? path.join(os.homedir(), r.slice(1)) : r);
    const real = await realpath(abs).catch(() => abs);
    const place = (await forbidden(real, never)) ?? (await forbidden(abs, never));
    if (place === "system") die(`${r} is one of the system's own folders (/proc, /sys, /dev), which the companion never reads or writes. Choose another folder.`);
    if (place === "credentials") {
      die(`${r} holds ToolSnap's credentials (~/.toolsnap, ~/.config/toolsnap), which the companion never reads or writes. Choose another folder.`);
    }
  }

  process.stderr.on("error", () => {}); // a log that nobody reads stops nothing
  const warn = (m: string) => process.stderr.write(`[toolsnap] ${m}\n`);
  // The tools that run here never reach the network, in either mode: a URL
  // goes to the server, which fetches it. Only the connection to the server
  // keeps the real fetch.
  const realFetch = globalThis.fetch;
  const noNet = args.offline ? "Offline mode: network access is disabled." : "Tools that run on this machine have no network access (a URL is fetched by ToolSnap's server).";
  globalThis.fetch = (() => Promise.reject(new Error(noNet))) as typeof fetch;

  let remote: Remote | undefined;
  let payer: Payer | undefined;
  if (!args.offline) {
    const checked = checkRemoteUrl(process.env.TOOLSNAP_REMOTE?.trim() || DEFAULT_REMOTE);
    if (!checked.ok) die(checked.error);
    const key = resolveApiKey(process.env, warn);
    let maxPriceMicro = 0n,
      maxSessionMicro = 0n,
      autoDepositMicro = 0n;
    try {
      maxPriceMicro = usdcToMicro(process.env.TOOLSNAP_MAX_PRICE_USDC ?? "0.10");
      maxSessionMicro = usdcToMicro(process.env.TOOLSNAP_MAX_SESSION_USDC ?? "1.00");
      autoDepositMicro = process.env.TOOLSNAP_AUTO_DEPOSIT_USDC ? usdcToMicro(process.env.TOOLSNAP_AUTO_DEPOSIT_USDC) : 0n;
    } catch (err) {
      die(err instanceof Error ? err.message : String(err));
    }
    let allowedPayTo: readonly string[] = ALLOWED_PAY_TO;
    if (process.env.TOOLSNAP_PAY_TO?.trim()) {
      try {
        allowedPayTo = parsePayToList(process.env.TOOLSNAP_PAY_TO);
      } catch (err) {
        die(err instanceof Error ? err.message : String(err));
      }
    }
    remote = new Remote({ url: checked.url, version: VERSION, apiKey: key?.value, fetch: realFetch });
    const r = remote;
    // The wallet signs only for the default server (a test or self-hosted
    // server can still be used with an API key, or for free tools).
    const walletEnabled = !key && checked.url === new URL(DEFAULT_REMOTE).href;
    payer = new Payer({
      maxPriceMicro,
      maxSessionMicro,
      apiKey: !!key,
      walletEnabled,
      allowedPayTo,
      prepaid: process.env.TOOLSNAP_PREPAID === "1",
      autoDepositMicro,
      walletKey: (left) => resolveWalletKey(process.env, left),
      walletModule: path.join(path.dirname(fileURLToPath(import.meta.url)), "wallet.mjs"),
      listPrices: async () => parsePriceList(await r.callTool("pricing", {})),
      enforcesMaxCharge: (maxAgeMs) => r.enforcesMaxCharge(maxAgeMs),
      depositCall: depositVia(r),
      log: warn,
    });
    if (!key && !walletEnabled && process.env.TOOLSNAP_WALLET_KEY) warn("the wallet is off: it only pays the default ToolSnap server, and TOOLSNAP_REMOTE points elsewhere");
    warn(`online: ${new URL(checked.url).origin}${key ? `, API key from ${key.source}` : ", no API key (free tools only, unless a wallet pays)"}`);
  }
  // Nothing a tool logs may corrupt the JSON-RPC stream on stdout.
  console.log = (...a: unknown[]) => console.error(...a);
  console.info = console.log;

  const server = createServer({ send: (l) => process.stdout.write(l + "\n"), roots: args.roots, outDir: args.outDir, allowHidden: args.allowHidden, offline: args.offline, remote, payer });
  // Where each --root leads is settled now; what is wrong with one is said on stderr, and by each tool.
  if (args.roots.length) await server.guard.roots().catch(() => {});
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  // An answer that cannot be written: the client is gone. The calls not sent yet are cancelled, so nothing more is
  // paid, what is under way runs to its end, and the companion ends.
  let lost = false;
  const lose = (err: Error) => {
    if (lost) return;
    lost = true;
    warn(`an answer could not be written (${err.message}): the calls not sent yet are cancelled`);
    server.cancelAll();
    rl.close();
  };
  process.stdout.on("error", lose);
  rl.on("line", (line) => {
    if (!lost) void server.receive(line);
  });
  rl.on("close", async () => {
    await server.end();
    // Not before the last answer is out: a long one, which may have been paid, does not fit in a pipe at once.
    process.stdout.write("", (err) => {
      if (err) lose(err);
      process.exit(lost ? 1 : 0);
    });
  });
}

// The same file is the entry of pdf_ocr's worker thread (ocr/worker.ts): there, no server.
if (isMainThread) void main();
