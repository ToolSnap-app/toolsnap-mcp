#!/usr/bin/env node
// Writes local/dist/THIRD_PARTY_LICENSES.txt: the license text of every npm
// package esbuild put inside the bundles (read from the metafiles that
// `npm run build:local` writes). The bundles are built with
// --legal-comments=none, so this file is what carries the notices the MIT
// licences ask for. Fails on a bundled package without a licence file or with
// a licence outside the allowlist, so a new dependency cannot slip in unseen.
// Each package is read from the directory esbuild actually bundled (the last
// node_modules/ in the path, so a nested copy counts on its own).
// With --check, writes nothing and fails unless the file exists and names
// every bundled package (prepublishOnly and build:local:release run it).
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.dirname(here);
const dist = path.join(here, "dist");
const ALLOWED = new Set(["MIT", "ISC", "BSD-2-Clause", "BSD-3-Clause", "Apache-2.0", "0BSD", "Zlib"]);
// An SPDX expression is allowed when every licence in it is, joined by AND
// (pako, bundled by pdf-lib for pdf_ocr, is "(MIT AND Zlib)"). OR is not accepted.
const allowed = (license) =>
  typeof license === "string" &&
  license
    .replace(/^\((.*)\)$/, "$1")
    .split(/\s+AND\s+/)
    .every((id) => ALLOWED.has(id.trim()));

const fail = (msg) => {
  process.stderr.write(`licenses: ${msg}\n`);
  process.exit(1);
};

const dirs = new Set();
for (const meta of ["main.meta.json", "wallet.meta.json"]) {
  const file = path.join(dist, meta);
  if (!existsSync(file)) fail(`no ${file}: run npm run build:local`);
  for (const input of Object.keys(JSON.parse(readFileSync(file, "utf8")).inputs)) {
    const m = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(input);
    if (m) dirs.add(path.resolve(repo, m[1]));
  }
}

const pkgs = new Map(); // name@version -> { license, dir }
for (const dir of dirs) {
  const pj = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
  pkgs.set(`${pj.name}@${pj.version}`, { license: pj.license, dir });
}
const keys = [...pkgs.keys()].sort();
const out = path.join(dist, "THIRD_PARTY_LICENSES.txt");

if (process.argv.includes("--check")) {
  if (!existsSync(out)) fail(`no ${out}: run npm run build:local`);
  const text = readFileSync(out, "utf8");
  const missing = keys.filter((k) => !text.includes(`\n${k} (`));
  if (missing.length) fail(`THIRD_PARTY_LICENSES.txt does not name ${missing.join(", ")}: rebuild`);
  process.stdout.write(`licenses: check ok (${keys.length} bundled packages)\n`);
  process.exit(0);
}

const parts = [
  "Third-party software bundled in dist/toolsnap.mjs and dist/wallet.mjs.",
  "Each package keeps its own licence, reproduced below.",
];
for (const key of keys) {
  const { license, dir } = pkgs.get(key);
  if (!allowed(license)) fail(`${key}: licence "${license}" is not in the allowlist`);
  const lic = readdirSync(dir).find((f) => /^licen[cs]e(\.(md|txt))?$/i.test(f));
  if (!lic) fail(`${key}: no LICENSE file in ${path.relative(repo, dir)}`);
  // A package's own third-party notices travel with it (@hyzyla/pdfium bundles PDFium's glue code).
  const notices = readdirSync(dir).filter((f) => /^third[-_]party[-_]notices(\.(md|txt))?$/i.test(f));
  const body = [lic, ...notices].map((f) => readFileSync(path.join(dir, f), "utf8").trim()).join("\n\n");
  parts.push(`${"=".repeat(72)}\n${key} (${license})\n${"=".repeat(72)}\n\n${body}`);
}
writeFileSync(out, parts.join("\n\n") + "\n");
process.stdout.write(`licenses: ok (${keys.length} bundled packages)\n`);
