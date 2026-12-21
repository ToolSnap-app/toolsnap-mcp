#!/usr/bin/env node
// The companion's version lives in three places that must agree: the npm
// package (local/package.json), what the binary reports (local/version.ts)
// and the npm entry of the MCP registry (server.json, packages[]). With
// --tag <ref name>, the release tag must be local-v<version> too.
// Run by prepublishOnly, by the publication workflow and by the local CI.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(path.join(here, p), "utf8");
const fail = (msg) => {
  process.stderr.write(`version-check: ${msg}\n`);
  process.exit(1);
};

const pkg = JSON.parse(read("package.json"));
const v = pkg.version;
const ts = /export const VERSION = "([^"]+)"/.exec(read("version.ts"))?.[1];
if (ts !== v) fail(`version.ts says ${ts}, package.json says ${v}`);

const server = JSON.parse(read("../server.json"));
const npm = (server.packages ?? []).filter((p) => p.registryType === "npm" && p.identifier === pkg.name);
if (npm.length !== 1) fail(`server.json needs exactly one npm package "${pkg.name}"`);
if (npm[0].version !== v) fail(`server.json lists ${pkg.name}@${npm[0].version}, package.json says ${v}`);
if (pkg.mcpName !== server.name) fail(`package.json mcpName (${pkg.mcpName}) must be server.json name (${server.name})`);

const i = process.argv.indexOf("--tag");
if (i > 0) {
  const tag = process.argv[i + 1] ?? "";
  if (tag !== `local-v${v}`) fail(`tag ${tag} does not match local-v${v}`);
}
process.stdout.write(`version-check: ok (${pkg.name}@${v})\n`);
