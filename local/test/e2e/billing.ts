// End-to-end, against the real Worker under `wrangler dev` (local D1, no real
// keys): a paid tool called through the companion with a test API key is
// debited once and only once; when the tool fails the balance comes back;
// with no credential the payment notice comes back and nothing moves. The
// API key must not appear in anything the companion prints or the test writes.
//
// Not part of run.mjs (it needs a running Worker). Run:
//   npx wrangler d1 migrations apply PREPAID_DB --local
//   npx wrangler dev --port 8799 --ip 127.0.0.1 > /tmp/wd.log 2>&1 &
//   TOOLSNAP_E2E_REMOTE=http://127.0.0.1:8799/mcp TOOLSNAP_E2E_LOGS=/tmp/wd.log \
//     node --import tsx local/test/e2e/billing.ts
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { check, done, initialized, onlineEnv, repo, startClient, tmpDir } from "../_support.js";

const REMOTE = process.env.TOOLSNAP_E2E_REMOTE;
if (!REMOTE) {
  console.log("skip: set TOOLSNAP_E2E_REMOTE to a running `wrangler dev` /mcp URL");
  process.exit(0);
}
const PRICE = 10_000; // csv_query_xl with balance: 0.01 USD
const CSV_URL = process.env.TOOLSNAP_E2E_CSV ?? "https://raw.githubusercontent.com/datasets/country-list/main/data.csv";

function d1(sql: string): any[] {
  const out = execFileSync("npx", ["wrangler", "d1", "execute", "PREPAID_DB", "--local", "--json", "--command", sql], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  return JSON.parse(out)[0]?.results ?? [];
}

// Seed: a throwaway account, a test key (only its hash goes to D1) and 1.00 USD.
const accountId = randomUUID();
const addr = `acct:${accountId}`;
const KEY = "sk_test_" + Array.from(randomBytes(43), (b) => "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"[b % 62]).join("");
const hash = createHash("sha256").update(KEY).digest("hex");
const now = Math.floor(Date.now() / 1000);
d1(`INSERT INTO accounts (account_id, email, created_at) VALUES ('${accountId}', 'e2e-${accountId}@example.invalid', ${now})`);
d1(`INSERT INTO api_keys (key_id, key_hash, account_id, created_at) VALUES ('${hash.slice(0, 8)}', '${hash}', '${accountId}', ${now})`);
d1(`INSERT INTO balances (address, balance_micro, total_deposited_micro, total_spent_micro, created_at, updated_at) VALUES ('${addr}', 1000000, 1000000, 0, ${now}, ${now})`);
const balance = () => Number(d1(`SELECT balance_micro FROM balances WHERE address = '${addr}'`)[0].balance_micro);
const debits = () => Number(d1(`SELECT COUNT(*) AS n FROM ledger WHERE address = '${addr}' AND amount_micro < 0`)[0].n);
const ledgerRows = () => Number(d1(`SELECT COUNT(*) AS n FROM ledger`)[0].n);

const home = await tmpDir();
const root = await tmpDir();
const printed: string[] = [];

// 1. Success: one debit, exactly the price.
const c = startClient(["--root", root], { env: onlineEnv(home, { TOOLSNAP_REMOTE: REMOTE, TOOLSNAP_API_KEY: KEY }) });
await initialized(c);
const b0 = balance();
const ok = await c.tool("csv_query_xl", { url: CSV_URL, limit: 3 });
const b1 = balance();
check(!ok.isError, `csv_query_xl through the companion answers (${ok.text.slice(0, 80).replace(/\n/g, " ")})`);
check(b0 - b1 === PRICE, `one call, one debit of ${PRICE} micro (${b0} → ${b1})`);
check(debits() === 1, "the ledger has exactly one debit for the account");

// 1b. The same through use_tool: one more debit, not two.
const viaUse = await c.tool("use_tool", { name: "csv_query_xl", args: { url: CSV_URL, limit: 1 } });
const b2 = balance();
check(!viaUse.isError && b1 - b2 === PRICE && debits() === 2, `use_tool → csv_query_xl: one more debit (${b1} → ${b2})`);

// 2. Failure: the tool errors, the balance comes back.
const bad = await c.tool("csv_query_xl", { url: CSV_URL, filter: "this is not a filter" });
const b3 = balance();
check(bad.isError, `a failing paid call is an error (${bad.text.slice(0, 80)})`);
check(b3 === b2, `failed call: balance back to its value (${b2} → ${b3})`);
const refunds = Number(d1(`SELECT COUNT(*) AS n FROM ledger WHERE address = '${addr}' AND tool = 'csv_query_xl:refund' AND amount_micro = ${PRICE}`)[0].n);
check(debits() === 3 && refunds === 1, "failed call: it was debited, then refunded (not refused before charging)");
await c.close();
printed.push(...c.stdout, ...c.stderr);

// 2b. Caps with the API key (review of PR #179, decision 2), against the real list price.
const capped = startClient(["--root", root], { env: onlineEnv(await tmpDir(), { TOOLSNAP_REMOTE: REMOTE, TOOLSNAP_API_KEY: KEY, TOOLSNAP_MAX_SESSION_USDC: "0.02" }) });
await initialized(capped);
const c0 = balance();
const runs: boolean[] = [];
for (let i = 0; i < 4; i++) runs.push(!(await capped.tool("csv_query_xl", { url: CSV_URL, limit: 1 })).isError);
const c1 = balance();
check(runs.join() === "true,true,false,false" && c0 - c1 === 2 * PRICE, `session cap 0.02: two calls charged, then refused here (${c0} → ${c1})`);
await capped.close();
printed.push(...capped.stdout, ...capped.stderr);
const perCall = startClient(["--root", root], { env: onlineEnv(await tmpDir(), { TOOLSNAP_REMOTE: REMOTE, TOOLSNAP_API_KEY: KEY, TOOLSNAP_MAX_PRICE_USDC: "0.005" }) });
await initialized(perCall);
const p0 = balance();
const pr = await perCall.tool("csv_query_xl", { url: CSV_URL, limit: 1 });
check(pr.isError && /TOOLSNAP_MAX_PRICE_USDC/.test(pr.text) && balance() === p0, "list price above TOOLSNAP_MAX_PRICE_USDC: refused here, nothing charged");
await perCall.close();
printed.push(...perCall.stdout, ...perCall.stderr);

// 2c. The maximum charge (src/x402/max-charge.ts), companion and Worker together.
const dyn = startClient(["--root", root], { env: onlineEnv(await tmpDir(), { TOOLSNAP_REMOTE: REMOTE, TOOLSNAP_API_KEY: KEY }) });
await initialized(dyn);
const m0 = balance();
const rows1 = ledgerRows();
const kling = await dyn.tool("video_generate", { prompt: "x", model: "kling-pro", duration: "10" });
check(kling.isError && /above the maximum of 0\.100000 USDC/.test(kling.text) && /TOOLSNAP_MAX_PRICE_USDC=0\.1\b/.test(kling.text), `kling-pro 10 s over the 0.10 limit: refused by the Worker (${kling.text.slice(0, 90)})`);
check(balance() === m0 && ledgerRows() === rows1, "over the maximum: no balance or ledger change");
// Within the maximum it passes the gate and is debited; without FAL_API_KEY the tool then fails and is refunded.
const img = await dyn.tool("image_generate", { prompt: "x" });
check(img.isError && /FAL_API_KEY/.test(img.text) && balance() === m0 && ledgerRows() === rows1 + 2, `image_generate within the maximum: unlocked, debited and refunded (${img.text.slice(0, 60)})`);
await dyn.close();
printed.push(...dyn.stdout, ...dyn.stderr);
const b3after = balance();

// 3. No credential: the payment notice, nothing moves.
const anon = startClient(["--root", root], { env: onlineEnv(await tmpDir(), { TOOLSNAP_REMOTE: REMOTE }) });
await initialized(anon);
const rows0 = ledgerRows();
const notice = await anon.call("tools/call", { name: "csv_query_xl", arguments: { url: CSV_URL } });
const r = notice.result ?? {};
check(r.isError === true && (r.structuredContent?.x402Version ?? 0) >= 1 && Array.isArray(r.structuredContent?.accepts), "no credential: the server's payment notice, as is");
check(balance() === b3after && ledgerRows() === rows0, "no credential: no balance or ledger change");
await anon.close();
printed.push(...anon.stdout, ...anon.stderr);

// 4. The key is nowhere: stdout and stderr of every companion, every file the test wrote, the Worker's log.
check(!printed.join("\n").includes(KEY), `the API key is in no companion output (${printed.length} lines checked)`);
async function filesUnder(d: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) out.push(...(await filesUnder(p)));
    else out.push(p);
  }
  return out;
}
const written = [...(await filesUnder(home)), ...(await filesUnder(root))];
let leaks = 0;
for (const f of written) if ((await readFile(f, "utf8")).includes(KEY)) leaks++;
const logs = process.env.TOOLSNAP_E2E_LOGS;
if (logs && (await stat(logs).catch(() => null))) {
  if ((await readFile(logs, "utf8")).includes(KEY)) leaks++;
  written.push(logs);
}
check(leaks === 0, `the API key is in none of the ${written.length} files written during the test`);

// Clean up the throwaway account (local D1 only).
d1(`UPDATE api_keys SET revoked_at = ${now} WHERE account_id = '${accountId}'`);
done();
