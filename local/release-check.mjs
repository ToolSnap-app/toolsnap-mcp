#!/usr/bin/env node
// Guard for the publication bundle: fails while ALLOWED_PAY_TO (x402-fixed.ts)
// is empty, or when the built bundle does not carry every listed address (it
// was built before the list changed). Run by `npm run build:local:release`
// and by prepublishOnly, so an empty list can never be published.
// Usage: node local/release-check.mjs [--source <x402-fixed.ts>] [--bundle <toolsnap.mjs>]
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const arg = (name, dflt) => {
  const i = process.argv.indexOf(name);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
};
const source = arg("--source", path.join(here, "x402-fixed.ts"));
const bundle = arg("--bundle", path.join(here, "dist", "toolsnap.mjs"));

const fail = (msg) => {
  process.stderr.write(`release-check: ${msg}\n`);
  process.exit(1);
};

const src = readFileSync(source, "utf8");
const m = /export const ALLOWED_PAY_TO\s*:\s*readonly string\[\]\s*=\s*\[([^\]]*)\]/.exec(src);
if (!m) fail(`ALLOWED_PAY_TO not found in ${source}`);
const list = [...m[1].matchAll(/"(0x[0-9a-fA-F]{40})"/g)].map((x) => x[1]);
if (list.length === 0) fail("ALLOWED_PAY_TO is empty (TODO(orquestador)): the wallet would pay nothing. Fill in ToolSnap's payment address before publishing.");
let built;
try {
  built = readFileSync(bundle, "utf8");
} catch {
  fail(`no bundle at ${bundle}: run npm run build:local first`);
}
const missing = list.filter((a) => !built.toLowerCase().includes(a.toLowerCase()));
if (missing.length) fail(`the bundle was built before ALLOWED_PAY_TO changed (missing ${missing.join(", ")}): rebuild it`);
process.stdout.write(`release-check: ok (${list.length} payment address${list.length === 1 ? "" : "es"})\n`);
