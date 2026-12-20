// Runs the companion's tests: builds the bundle, then every local/test/*.ts.
// Works the same on macOS, Linux and Windows.  Usage: node local/test/run.mjs
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../..");
const run = (cmd, args) => spawnSync(cmd, args, { cwd: repo, stdio: "inherit", shell: process.platform === "win32" && cmd === "npm" });

if (run("npm", ["run", "build:local"]).status !== 0) process.exit(1);
let failed = 0;
for (const f of readdirSync(here).filter((n) => n.endsWith(".ts") && !n.startsWith("_") && !n.endsWith("-child.ts")).sort()) {
  console.log(`\n=== ${f}`);
  if (run(process.execPath, ["--import", "tsx", path.join(here, f)]).status !== 0) {
    failed++;
    console.error(`>>> ${f} FAILED`);
  }
}
process.exit(failed ? 1 : 0);
