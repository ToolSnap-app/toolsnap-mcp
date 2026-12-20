// Credentials: the wallet code is loaded only when a wallet is configured AND
// a payment is needed (checked by recording the modules the process loads),
// a wallet pays a 402 within the cap, and neither the API key nor the wallet
// key ever appears in anything the companion prints.
import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { check, done, here, initialized, onlineEnv, startClient, tmpDir } from "./_support.js";
import { startRemote } from "./_remote.js";

const remote = await startRemote();
const dir = await tmpDir();
await writeFile(path.join(dir, "a.txt"), "hello\n");
const spy = ["--import", pathToFileURL(path.join(here, "load-spy.mjs")).href];
const loaded = (stderr: string[]) => stderr.join("").split("\n").filter((l) => l.startsWith("LOADED file:")).map((l) => l.slice(7));
const walletLoaded = (stderr: string[]) => loaded(stderr).some((u) => /wallet\.mjs$|[\\/]viem[\\/]/.test(u));

// 1. Default start, no wallet: free calls, a local call, and a 402 that asks to be paid.
{
  const c = startClient(["--root", dir], { nodeArgs: spy, env: onlineEnv(await tmpDir(), { TOOLSNAP_REMOTE: remote.url }) });
  await initialized(c);
  await c.call("tools/list");
  await c.tool("fetch_extract", { url: "https://example.com" });
  await c.tool("doc_read", { path: path.join(dir, "a.txt") });
  const r = await c.tool("paid_tool", {});
  await c.close();
  check(r.isError && /Payment required/.test(r.text), "no wallet: the 402 is passed through");
  const files = loaded(c.stderr);
  check(files.length === 1 && files[0].endsWith("toolsnap.mjs"), `no wallet: the only file loaded is the bundle itself (${files.map((f) => path.basename(f)).join(", ")})`);
  check(!walletLoaded(c.stderr), "no wallet: wallet.mjs and viem are never loaded");
}

// 2. Offline: same.
{
  const c = startClient(["--offline", "--root", dir], { nodeArgs: spy, env: onlineEnv(await tmpDir()) });
  await initialized(c);
  await c.tool("doc_read", { path: path.join(dir, "a.txt") });
  await c.close();
  check(!walletLoaded(c.stderr), "--offline: wallet.mjs and viem are never loaded");
}

// 3. A wallet configured (a throwaway key made for this test): not loaded until a payment is needed, then it pays.
const walletKey = "0x" + randomBytes(32).toString("hex");
{
  const c = startClient(["--root", dir], { nodeArgs: spy, env: onlineEnv(await tmpDir(), { TOOLSNAP_REMOTE: remote.url, TOOLSNAP_WALLET_KEY: walletKey }) });
  await initialized(c);
  await c.tool("fetch_extract", { url: "https://example.com" });
  const freeOnly = walletLoaded(c.stderr);
  const n = remote.calls().length;
  const r = await c.tool("paid_tool", {});
  const exp = await c.tool("expensive_tool", {});
  await c.close();
  check(!freeOnly, "wallet configured: still not loaded while only free tools run");
  check(!r.isError && r.text === "paid by wallet, signature valid", `wallet configured: a 402 is signed and retried (${r.text})`);
  check(walletLoaded(c.stderr), "wallet configured: wallet.mjs is loaded once a payment is needed");
  const calls = remote.calls().slice(n);
  check(calls.filter((x) => x.name === "paid_tool").length === 2 && !!calls.find((x) => x.name === "paid_tool" && x.meta?.["x402/payment"]), "one unpaid try, one paid retry");
  check(exp.isError && /Auto-payment skipped/.test(exp.text) && !calls.some((x) => x.name === "expensive_tool" && x.meta?.["x402/payment"]), "a price above TOOLSNAP_MAX_PRICE_USDC is not paid");
  const out = c.stdout.join("\n") + c.stderr.join("");
  check(!out.includes(walletKey.slice(2)), "the wallet key appears nowhere in stdout or stderr");
}

// 4. API key + wallet: the key wins, the wallet is not even looked at.
const apiKey = "sk_test_" + randomBytes(32).toString("base64").replace(/[^A-Za-z0-9]/g, "").slice(0, 43);
{
  const c = startClient(["--root", dir], { nodeArgs: spy, env: onlineEnv(await tmpDir(), { TOOLSNAP_REMOTE: remote.url, TOOLSNAP_API_KEY: apiKey, TOOLSNAP_WALLET_KEY: walletKey }) });
  await initialized(c);
  const r = await c.tool("paid_tool", {});
  await c.tool("nope_tool", {});
  await c.tool("old_tool", {});
  await c.close();
  check(r.text === "charged to the API key" && !walletLoaded(c.stderr), "API key and wallet: the API key pays, the wallet is never loaded");
  const out = c.stdout.join("\n") + c.stderr.join("");
  check(!out.includes(apiKey) && !out.includes(apiKey.slice(8)), "the API key appears nowhere in stdout or stderr");
  check(c.stderr.join("").includes("API key from TOOLSNAP_API_KEY"), "stderr names where the key came from, not the key");
}

// 5. A malformed key is not sent, and not echoed.
{
  const bad = "not-a-key-" + randomBytes(8).toString("hex");
  const c = startClient(["--root", dir], { env: onlineEnv(await tmpDir(), { TOOLSNAP_REMOTE: remote.url, TOOLSNAP_API_KEY: bad }) });
  await initialized(c);
  const n = remote.seen.length;
  await c.tool("fetch_extract", { url: "https://example.com" });
  await c.close();
  check(remote.seen.slice(n).every((s) => !s.headers.authorization), "a malformed API key is not sent");
  check(!(c.stdout.join("") + c.stderr.join("")).includes(bad), "nor printed");
}

await remote.close();
done();
