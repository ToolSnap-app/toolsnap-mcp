// The publication guard (local/release-check.mjs): while ALLOWED_PAY_TO is
// empty, building the publication bundle must FAIL, on purpose, so the
// package is never published unable to pay. Also: it passes once the list
// has an address the bundle carries, and fails on a stale bundle. And
// TOOLSNAP_PAY_TO, the person's override, is validated at start.
import { spawnSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { check, done, onlineEnv, repo, startClient, tmpDir } from "./_support.js";
import { ALLOWED_PAY_TO } from "../x402-fixed.js";

const script = path.join(repo, "local/release-check.mjs");
const run = (...a: string[]) => spawnSync(process.execPath, [script, ...a], { encoding: "utf8" });

const real = run();
if (ALLOWED_PAY_TO.length === 0) {
  check(real.status === 1 && /ALLOWED_PAY_TO is empty/.test(real.stderr), "this tree: the list is empty (TODO(orquestador)), so the publication build fails, as it must");
} else {
  check(real.status === 0, "this tree: the list has addresses and the bundle carries them");
}
// The relayer's key lives in the Worker: payments must never go to it.
check(!ALLOWED_PAY_TO.some((a) => a.toLowerCase() === "0xd5f96b537a05f196091502bcde038c572f88efba"), "the relayer address is not in the list");

const t = await tmpDir();
const addr = "0x2222222222222222222222222222222222222222";
await writeFile(path.join(t, "fixed.ts"), `export const ALLOWED_PAY_TO: readonly string[] = ["${addr}"];\n`);
await writeFile(path.join(t, "fresh.mjs"), `const l = ["${addr.toUpperCase().replace("0X", "0x")}"];\n`);
await writeFile(path.join(t, "stale.mjs"), "const l = [];\n");
await writeFile(path.join(t, "empty.ts"), "export const ALLOWED_PAY_TO: readonly string[] = [];\n");
check(run("--source", path.join(t, "fixed.ts"), "--bundle", path.join(t, "fresh.mjs")).status === 0, "a filled list carried by the bundle passes");
const stale = run("--source", path.join(t, "fixed.ts"), "--bundle", path.join(t, "stale.mjs"));
check(stale.status === 1 && /rebuild/.test(stale.stderr), "a bundle built before the list changed fails");
check(run("--source", path.join(t, "empty.ts"), "--bundle", path.join(t, "fresh.mjs")).status === 1, "an empty list fails");

for (const bad of ["0x123", "0x1111111111111111111111111111111111111111,nope", ","]) {
  const c = startClient([], { env: onlineEnv(await tmpDir(), { TOOLSNAP_REMOTE: "http://127.0.0.1:9/mcp", TOOLSNAP_PAY_TO: bad }) });
  const code = await new Promise<number | null>((r) => c.child.once("exit", r));
  check(code === 2 && /TOOLSNAP_PAY_TO/.test(c.stderr.join("")), `TOOLSNAP_PAY_TO="${bad}" is refused at start`);
}
done();
