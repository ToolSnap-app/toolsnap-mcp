// TOOLSNAP_REMOTE is only an address: a key in it is refused at start, however
// it is written, and no message shows the value.
import path from "node:path";
import { writeFile } from "node:fs/promises";
import { checkRemoteUrl, DEFAULT_REMOTE } from "../remote.js";
import { check, done, onlineEnv, startClient, tmpDir } from "./_support.js";
import { startRemote } from "./_remote.js";

const SECRET = "Qx7".repeat(14) + "Q";
const KEY = `sk_test_${SECRET}`; // invented

const withKey: Record<string, string> = {
  "in the path": `https://mcp.toolsnap.app/mcp/${KEY}`,
  "in the path of a local server": `http://127.0.0.1:8787/mcp/${KEY}`,
  "with a trailing slash": `https://mcp.toolsnap.app/mcp/${KEY}/`,
  "with its first letter as %73": `https://mcp.toolsnap.app/mcp/%73k_test_${SECRET}`,
  "with its underscore as %5F": `https://mcp.toolsnap.app/mcp/sk%5ftest_${SECRET}`,
  "written with % twice": `https://mcp.toolsnap.app/mcp/%2573k_test_${SECRET}`,
  "with a line break inside": `https://mcp.toolsnap.app/mcp/s\nk_test_${SECRET}`,
  "after dot segments": `https://mcp.toolsnap.app/x/../mcp/${KEY}`,
  "in the query": `https://mcp.toolsnap.app/mcp?key=${KEY}`,
  "in the fragment": `https://mcp.toolsnap.app/mcp#${KEY}`,
  "as the user": `https://${KEY}@mcp.toolsnap.app/mcp`,
  "without https://": `mcp.toolsnap.app/mcp/${KEY}`,
  "without https://, with a port": `mcp.toolsnap.app:443/mcp/${KEY}`,
  "on its own": KEY,
  "pasted with no slash": `https://mcp.toolsnap.app/mcp${KEY}`,
  "of another kind, where the server looks for one": `https://mcp.toolsnap.app/mcp/sk_${SECRET}`,
};
for (const [how, url] of Object.entries(withKey)) {
  const r = checkRemoteUrl(url);
  check(!r.ok && /must not carry an API key/.test(r.error) && /TOOLSNAP_API_KEY/.test(r.error) && /api-key/.test(r.error), `a key ${how} is refused, and the message says where it goes`);
  check(!r.ok && !r.error.includes(SECRET.slice(0, 6)), `a key ${how} is not shown`);
}

for (const bad of ["not a url with-a-secret", "://with-a-secret", "https://user:with-a-secret@host/mcp", "http://example.com/with-a-secret"]) {
  const r = checkRemoteUrl(bad);
  check(!r.ok && !r.error.includes("with-a-secret"), `the error for ${JSON.stringify(bad.replace("with-a-secret", "…"))} does not repeat the value`);
}

for (const good of [DEFAULT_REMOTE, "https://mcp.toolsnap.app/mcp/oauth", "http://localhost:8787/mcp", "http://[::1]:8787/mcp", "https://tools.example.com/risk_model/mcp", "https://tools.example.com/task_1/mcp?tenant=desk_4", "https://tools.example.com/100%/mcp", "https://tools.example.com/sk_SK/mcp"]) {
  const r = checkRemoteUrl(good);
  check(r.ok && r.url === new URL(good).href, `${good} is accepted as it is`);
}

// The whole companion: it stops before any request.
const dir = await tmpDir();
await writeFile(path.join(dir, "a.txt"), "alpha\n");
const remote = await startRemote();
for (const suffix of [`/${KEY}`, `/%73k_test_${SECRET}`, `?k=${KEY}`]) {
  const c = startClient(["--root", dir], { env: onlineEnv(await tmpDir(), { TOOLSNAP_REMOTE: remote.url + suffix, TOOLSNAP_MAX_SESSION_USDC: "0.05" }) });
  const code = await Promise.race([new Promise<number | null>((r) => c.child.once("exit", r)), new Promise<string>((r) => setTimeout(() => r("still running"), 15_000))]);
  const err = c.stderr.join("");
  check(code === 2 && /TOOLSNAP_API_KEY/.test(err) && !err.includes(SECRET.slice(0, 6)), `a key in TOOLSNAP_REMOTE stops the companion at start, without showing it (${String(code)})`);
  if (code !== 2) c.child.kill();
}
check(remote.seen.length === 0, "nothing was sent to the server");
await remote.close();
done();
