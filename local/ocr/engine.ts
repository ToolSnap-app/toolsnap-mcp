// pdf_ocr's engine: Tesseract 5 (tesseract.js-core, WebAssembly), its
// language data, and PDFium (WebAssembly) to render pages. About 13 MB that
// are NOT in the npm package: the user installs them once, on purpose, with
//
//   npx -y toolsnap ocr install [--langs eng,spa]
//
// Never during the package install, never silently on a tool call: the tool
// only says how to install when the engine is missing (FASE-OCR.md, condition
// 2 of the orchestrator). Sources are the npm registry tarballs at pinned
// versions; each tarball is checked against its sha512 integrity and every
// file taken from it against a sha256 fixed here, at install AND at load.
// After the install nothing goes to the network.

import { createHash, randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";

/** Bumped when the set of files below changes; each layout lives in its own folder. */
export const ENGINE_LAYOUT = "v1";

export const LANGS = ["eng", "spa"] as const;
export type Lang = (typeof LANGS)[number];

interface PinnedFile {
  /** Path inside the tarball. */
  from: string;
  /** Path inside the engine folder. */
  to: string;
  sha256: string;
  bytes: number;
}
interface PinnedPackage {
  id: "core" | "pdfium" | Lang;
  name: string;
  version: string;
  license: string;
  url: string;
  integrity: string;
  tarballBytes: number;
  files: PinnedFile[];
}

export const PACKAGES: readonly PinnedPackage[] = [
  {
    id: "core",
    name: "tesseract.js-core",
    version: "7.0.0",
    license: "Apache-2.0",
    url: "https://registry.npmjs.org/tesseract.js-core/-/tesseract.js-core-7.0.0.tgz",
    integrity: "sha512-WnNH518NzmbSq9zgTPeoF8c+xmilS8rFIl1YKbk/ptuuc7p6cLNELNuPAzcmsYw450ca6bLa8j3t0VAtq435Vw==",
    tarballBytes: 16_935_308,
    files: [
      { from: "package/tesseract-core-simd-lstm.js", to: "tesseract-core-simd-lstm.js", sha256: "e48e2f02ddae3716c8dd24bf41cd290d4efa96892d689cdc4013c2545d63f469", bytes: 89_271 },
      { from: "package/tesseract-core-simd-lstm.wasm", to: "tesseract-core-simd-lstm.wasm", sha256: "34e8d50cac216427d86bf397d610fdd9f49492539bbcdfbfccc4eda20c810bea", bytes: 2_857_601 },
      { from: "package/LICENSE", to: "licenses/tesseract.js-core.LICENSE", sha256: "c6596eb7be8581c18be736c846fb9173b69eccf6ef94c5135893ec56bd92ba08", bytes: 11_358 },
    ],
  },
  {
    id: "pdfium",
    name: "@hyzyla/pdfium",
    version: "3.0.1",
    license: "MIT",
    url: "https://registry.npmjs.org/@hyzyla/pdfium/-/pdfium-3.0.1.tgz",
    integrity: "sha512-/SyNGvZh/XVIKRrKtLpAzowo8nLKWXRz3bQ2yJxoHrYsvhkIuW1q2MlmvMqekMtfy7+eAHp5gOHlp2xwGj9niQ==",
    tarballBytes: 5_889_161,
    files: [
      { from: "package/dist/pdfium.wasm", to: "pdfium.wasm", sha256: "beeaf5bbff216d555fecec7cd486072838c4632a2272d31b52ef1fd05008fe7c", bytes: 5_298_237 },
      { from: "package/LICENSE.md", to: "licenses/pdfium.LICENSE.md", sha256: "3cdfa16e7fd4a4aae35c174d0657ffeeea07ed7ad04eb3d4a5b6869117ba3f52", bytes: 1_059 },
      { from: "package/THIRD_PARTY_NOTICES.md", to: "licenses/pdfium.THIRD_PARTY_NOTICES.md", sha256: "dc3364229bd8fbb4313058e102a3780e09983c015c45f5b8019d99d3d36a0e99", bytes: 107_162 },
    ],
  },
  {
    id: "eng",
    name: "@tesseract.js-data/eng",
    version: "1.0.0",
    license: "Apache-2.0 (tessdata, Google)",
    url: "https://registry.npmjs.org/@tesseract.js-data/eng/-/eng-1.0.0.tgz",
    integrity: "sha512-mbTumm6KQPUHyzTPQaF3ObXYnx0SqqfV2nabqFVQBwD6Kl7PhGSLSzOlfFTWy0P3BjghaSKA2W9GB19Jk+ZcTg==",
    tarballBytes: 13_839_644,
    files: [{ from: "package/4.0.0_best_int/eng.traineddata.gz", to: "eng.traineddata.gz", sha256: "45b4cb346724ac1774f1c36f42f182b887bcdb28ebe63e6fff90ac41f3fcff91", bytes: 2_952_873 }],
  },
  {
    id: "spa",
    name: "@tesseract.js-data/spa",
    version: "1.0.0",
    license: "Apache-2.0 (tessdata, Google)",
    url: "https://registry.npmjs.org/@tesseract.js-data/spa/-/spa-1.0.0.tgz",
    integrity: "sha512-9Ln+QKq/TNu4Hy4aOp5b4nXo9U0C6IqJMzNDpAJZe/fNtz6jXG9G/hQgR/Irxj+RGf0M7Xy1MNx1yl4wQUIfeg==",
    tarballBytes: 10_436_372,
    files: [{ from: "package/4.0.0_best_int/spa.traineddata.gz", to: "spa.traineddata.gz", sha256: "40be52f97b5d4eb7460073dc1f94cd546b27150333c0bf854ed7e7132db6bceb", bytes: 2_100_190 }],
  },
];

const pkg = (id: PinnedPackage["id"]) => PACKAGES.find((p) => p.id === id)!;

/**
 * Where the engine lives: TOOLSNAP_OCR_DIR, else the user's cache folder
 * (macOS ~/Library/Caches/toolsnap/ocr, Windows %LOCALAPPDATA%\toolsnap\ocr,
 * Linux $XDG_CACHE_HOME or ~/.cache, then toolsnap/ocr), plus the layout.
 */
export function engineDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home = os.homedir()): string {
  if (env.TOOLSNAP_OCR_DIR) return path.resolve(env.TOOLSNAP_OCR_DIR, ENGINE_LAYOUT);
  let base: string;
  if (platform === "win32") base = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
  else if (platform === "darwin") base = path.join(home, "Library", "Caches");
  else base = env.XDG_CACHE_HOME || path.join(home, ".cache");
  return path.join(base, "toolsnap", "ocr", ENGINE_LAYOUT);
}

export const INSTALL_COMMAND = "npx -y toolsnap ocr install";

const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

/** One file of a tarball (ustar / GNU, regular files only). Exported for tests. */
export function untar(tar: Uint8Array): Map<string, Uint8Array> {
  const out = new Map<string, Uint8Array>();
  const dec = new TextDecoder();
  const str = (o: number, n: number) => dec.decode(tar.subarray(o, o + n)).replace(/\0.*$/s, "");
  let off = 0;
  let longName: string | null = null;
  while (off + 512 <= tar.length) {
    if (tar.subarray(off, off + 512).every((b) => b === 0)) break;
    const name = longName ?? (str(off + 345, 155) ? `${str(off + 345, 155)}/${str(off, 100)}` : str(off, 100));
    longName = null;
    const size = parseInt(str(off + 124, 12).trim() || "0", 8);
    const type = String.fromCharCode(tar[off + 156] || 48);
    const body = tar.subarray(off + 512, off + 512 + size);
    if (!Number.isFinite(size) || size < 0 || off + 512 + size > tar.length) throw new Error("Corrupt tarball.");
    if (type === "L") longName = dec.decode(body).replace(/\0.*$/s, "");
    else if (type === "0" || type === "\0") out.set(name, body);
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}

const MAX_TARBALL_BYTES = 40_000_000;

/** Reads a response body, stopping as soon as it passes max bytes. */
async function readCapped(res: Response, max: number, what: string): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array(await res.arrayBuffer());
  const parts: Uint8Array[] = [];
  let n = 0;
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    n += chunk.byteLength;
    if (n > max) throw new Error(`${what}: the download passed ${max} bytes. Nothing was installed.`);
    parts.push(chunk);
  }
  const out = new Uint8Array(n);
  let o = 0;
  for (const c of parts) (out.set(c, o), (o += c.byteLength));
  return out;
}

/** Writes through a fresh temporary name and a rename, so a link planted at dest is replaced, never followed. */
async function writeAtomic(dest: string, data: string | Uint8Array): Promise<void> {
  const tmp = `${dest}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, data, { mode: 0o644, flag: "wx" });
  await rename(tmp, dest);
}

export interface InstallOptions {
  langs: Lang[];
  dir?: string;
  fetch?: typeof fetch;
  log?: (line: string) => void;
}

/** Downloads, checks and writes the engine. Writes nothing unless every check passes. */
export async function installEngine(opts: InstallOptions): Promise<{ dir: string; bytes: number }> {
  const dir = opts.dir ?? engineDir();
  const log = opts.log ?? (() => {});
  const doFetch = opts.fetch ?? fetch;
  const wanted = [pkg("core"), pkg("pdfium"), ...opts.langs.map((l) => pkg(l))];
  const staged: { file: PinnedFile; data: Uint8Array }[] = [];
  for (const p of wanted) {
    log(`Downloading ${p.name}@${p.version} (${(p.tarballBytes / 1e6).toFixed(1)} MB) from registry.npmjs.org`);
    const res = await doFetch(p.url, { redirect: "error" });
    if (!res.ok) throw new Error(`Download of ${p.name}@${p.version} failed: HTTP ${res.status}.`);
    // Refuse an oversized answer before reading it (the integrity check would catch it, but only after the download).
    const declared = Number(res.headers.get("content-length") ?? "0");
    if (declared > MAX_TARBALL_BYTES) throw new Error(`${p.name}@${p.version}: unexpected size ${declared}. Nothing was installed.`);
    const tgz = await readCapped(res, MAX_TARBALL_BYTES, `${p.name}@${p.version}`);
    const got = `sha512-${createHash("sha512").update(tgz).digest("base64")}`;
    if (got !== p.integrity) throw new Error(`${p.name}@${p.version}: integrity check failed (the download is not the pinned package). Nothing was installed.`);
    const files = untar(gunzipSync(tgz));
    for (const f of p.files) {
      const data = files.get(f.from);
      if (!data) throw new Error(`${p.name}@${p.version}: ${f.from} is missing. Nothing was installed.`);
      if (sha256(data) !== f.sha256) throw new Error(`${p.name}@${p.version}: ${f.from} does not match its pinned sha256. Nothing was installed.`);
      staged.push({ file: f, data });
    }
  }
  await mkdir(path.join(dir, "licenses"), { recursive: true });
  let bytes = 0;
  for (const { file, data } of staged) {
    await writeAtomic(path.join(dir, file.to), data);
    bytes += data.byteLength;
  }
  const notice = [
    "Files downloaded by `toolsnap ocr install` from registry.npmjs.org, each checked against a pinned sha256:",
    ...wanted.map((p) => `- ${p.name}@${p.version} (${p.license}): ${p.files.map((f) => f.to).join(", ")}`),
    "",
    "tesseract.js-core: Tesseract OCR compiled to WebAssembly, Apache-2.0 (licenses/tesseract.js-core.LICENSE).",
    "pdfium.wasm: PDFium (BSD-3-Clause and Apache-2.0) built by @hyzyla/pdfium (MIT).",
    "*.traineddata.gz: tessdata_best_int language models from tesseract-ocr/tessdata, Apache-2.0.",
    "",
    `Remove them with: npx -y toolsnap ocr remove   (or delete this folder: ${dir})`,
  ].join("\n");
  await writeAtomic(path.join(dir, "NOTICE.txt"), notice + "\n");
  await writeAtomic(path.join(dir, "installed.json"), JSON.stringify({ layout: ENGINE_LAYOUT, langs: installedLangsFrom(staged.map((s) => s.file.to)), at: new Date().toISOString() }, null, 1));
  return { dir, bytes };
}

function installedLangsFrom(names: string[]): Lang[] {
  return LANGS.filter((l) => names.includes(`${l}.traineddata.gz`));
}

export interface EngineStatus {
  dir: string;
  installed: boolean;
  langs: Lang[];
  problems: string[];
}

/** What is installed and whether every file still matches its hash. */
export async function engineStatus(dir = engineDir()): Promise<EngineStatus> {
  const problems: string[] = [];
  const langs: Lang[] = [];
  for (const p of PACKAGES) {
    for (const f of p.files) {
      const data = await readFile(path.join(dir, f.to)).catch(() => null);
      if (!data) {
        if (p.id === "core" || p.id === "pdfium") problems.push(`${f.to} is missing`);
        continue;
      }
      if (sha256(data) !== f.sha256) problems.push(`${f.to} does not match its pinned sha256`);
      else if (p.id === "eng" || p.id === "spa") langs.push(p.id);
    }
  }
  if (!langs.length) problems.push("no language data");
  return { dir, installed: problems.length === 0, langs, problems };
}

export interface LoadedEngine {
  dir: string;
  /** Where the core JS lives, only to name it in stack traces and resolve its require(). */
  coreJsPath: string;
  /**
   * The core JS exactly as hashed. It is compiled from these bytes, never read
   * again from disk, so a file swapped after the check is never run (review M1).
   */
  coreJs: Uint8Array;
  coreWasm: Uint8Array;
  pdfiumWasm: Uint8Array;
  /** Uncompressed traineddata per language. */
  traineddata: Map<Lang, Uint8Array>;
}

/** Reads the engine for one call, checking every hash again. Throws the install line when absent. */
export async function loadEngine(langs: Lang[], dir = engineDir()): Promise<LoadedEngine> {
  const read = async (id: PinnedPackage["id"], to: string) => {
    const f = pkg(id).files.find((x) => x.to === to)!;
    const data = await readFile(path.join(dir, f.to)).catch(() => null);
    if (!data) throw new Error(missingLine(dir, id === "eng" || id === "spa" ? id : undefined));
    if (sha256(data) !== f.sha256) throw new Error(`The OCR engine file ${path.join(dir, f.to)} does not match its pinned sha256. Reinstall it with: ${INSTALL_COMMAND}`);
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  };
  const coreWasm = await read("core", "tesseract-core-simd-lstm.wasm");
  const coreJs = await read("core", "tesseract-core-simd-lstm.js");
  const pdfiumWasm = await read("pdfium", "pdfium.wasm");
  const traineddata = new Map<Lang, Uint8Array>();
  for (const l of langs) traineddata.set(l, gunzipSync(await read(l, `${l}.traineddata.gz`)));
  return { dir, coreJsPath: path.join(dir, "tesseract-core-simd-lstm.js"), coreJs, coreWasm, pdfiumWasm, traineddata };
}

function missingLine(dir: string, lang?: Lang): string {
  const what = lang ? `the ${lang} language data is not installed` : "the OCR engine is not installed";
  return (
    `pdf_ocr: ${what}. It is an optional download of about 47 MB, 13 MB of it kept (Tesseract and PDFium in WebAssembly, plus English and Spanish data), ` +
    `from registry.npmjs.org with pinned hashes, kept in ${dir}. The user installs it once, in a terminal: ${INSTALL_COMMAND}` +
    (lang ? ` --langs ${LANGS.join(",")}` : "") +
    ` . After that pdf_ocr works without network.`
  );
}

/** Removes the files installEngine writes (and what an interrupted install left), then the folders if nothing else is in them. */
export async function removeEngine(dir = engineDir()): Promise<{ kept: string[] }> {
  const ours = new Set(["NOTICE.txt", "installed.json", ...PACKAGES.flatMap((p) => p.files.map((f) => f.to))]);
  for (const sub of ["licenses", "."]) {
    const folder = path.join(dir, sub);
    for (const name of await readdir(folder).catch(() => [] as string[])) {
      const rel = sub === "." ? name : `${sub}/${name}`;
      if (ours.has(rel.replace(/\.[0-9a-f]{8}\.tmp$/, ""))) await rm(path.join(folder, name), { force: true });
    }
    await rmdir(folder).catch(() => {});
  }
  return { kept: await readdir(dir).catch(() => [] as string[]) };
}

/** `toolsnap ocr <install|status|remove> [--langs eng,spa]`: the only way the engine is downloaded. */
export async function ocrCli(argv: string[], out: (s: string) => void, err: (s: string) => void): Promise<number> {
  const [cmd, ...rest] = argv;
  let langs: Lang[] = [...LANGS];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    const v = a === "--langs" ? rest[++i] : a.startsWith("--langs=") ? a.slice(8) : null;
    if (v === null) {
      err(`Unknown option: ${a}\n`);
      return 2;
    }
    const list = (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    const bad = list.filter((l) => !(LANGS as readonly string[]).includes(l));
    if (!list.length || bad.length) {
      err(`--langs takes ${LANGS.join(", ")} (comma-separated)${bad.length ? `; not available: ${bad.join(", ")}` : ""}\n`);
      return 2;
    }
    langs = list as Lang[];
  }
  const dir = engineDir();
  if (cmd === "install") {
    const total = [pkg("core"), pkg("pdfium"), ...langs.map((l) => pkg(l))].reduce((s, p) => s + p.tarballBytes, 0);
    out(`Installing the pdf_ocr engine (${langs.join(", ")}) into ${dir}\nDownload: ${(total / 1e6).toFixed(0)} MB of npm tarballs; about 13 MB is kept.\n`);
    try {
      const r = await installEngine({ langs, dir, log: (l) => out(l + "\n") });
      out(`Installed and verified: ${(r.bytes / 1e6).toFixed(1)} MB in ${r.dir}\npdf_ocr now works without network. Remove with: npx -y toolsnap ocr remove\n`);
      return 0;
    } catch (e) {
      err(`${e instanceof Error ? e.message : String(e)}\n`);
      return 1;
    }
  }
  if (cmd === "status") {
    const s = await engineStatus(dir);
    out(JSON.stringify(s, null, 1) + "\n");
    return s.installed ? 0 : 1;
  }
  if (cmd === "remove") {
    const { kept } = await removeEngine(dir);
    out(kept.length ? `Removed the engine from ${dir}. Files that are not part of it were left there: ${kept.join(", ")}\n` : `Removed ${dir}\n`);
    return 0;
  }
  err(`Usage: toolsnap ocr install [--langs eng,spa] | toolsnap ocr status | toolsnap ocr remove\n`);
  return 2;
}
