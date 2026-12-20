#!/usr/bin/env node
// Writes local/dist/THIRD_PARTY_LICENSES.txt: the license text of every npm
// package esbuild put inside the bundles (read from the metafiles that
// `npm run build:local` writes). The bundles are built with
// --legal-comments=none, so this file is what carries the notices the MIT
// licences ask for. Fails on a bundled package without a licence file or with
// a licence outside the allowlist, so a new dependency cannot slip in unseen.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.dirname(here);
const dist = path.join(here, "dist");
const ALLOWED = new Set(["MIT", "ISC", "BSD-2-Clause", "BSD-3-Clause", "Apache-2.0", "0BSD"]);

const fail = (msg) => {
  process.stderr.write(`licenses: ${msg}\n`);
  process.exit(1);
};

const pkgs = new Set();
for (const meta of ["main.meta.json", "wallet.meta.json"]) {
  const file = path.join(dist, meta);
  if (!existsSync(file)) fail(`no ${file}: run npm run build:local`);
  for (const input of Object.keys(JSON.parse(readFileSync(file, "utf8")).inputs)) {
    const m = /node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(input);
    if (m) pkgs.add(m[1]);
  }
}

const parts = [
  "Third-party software bundled in dist/toolsnap.mjs and dist/wallet.mjs.",
  "Each package keeps its own licence, reproduced below.",
];
for (const name of [...pkgs].sort()) {
  const dir = path.join(repo, "node_modules", name);
  const pj = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
  if (!ALLOWED.has(pj.license)) fail(`${name}: licence "${pj.license}" is not in the allowlist`);
  const lic = readdirSync(dir).find((f) => /^licen[cs]e(\.(md|txt))?$/i.test(f));
  if (!lic) fail(`${name}: no LICENSE file`);
  parts.push(`${"=".repeat(72)}\n${name}@${pj.version} (${pj.license})\n${"=".repeat(72)}\n\n${readFileSync(path.join(dir, lic), "utf8").trim()}`);
}
writeFileSync(path.join(dist, "THIRD_PARTY_LICENSES.txt"), parts.join("\n\n") + "\n");
process.stdout.write(`licenses: ok (${pkgs.size} bundled packages)\n`);
