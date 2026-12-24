/**
 * The wallet whitelist (PATH 0.5) is not a free pass for any old signature
 * (review of PR #184, finding 3).
 *
 * Before the fix, isWhitelistedPayer only recovered the signer: an
 * authorization with validBefore=1 (expired in 1970), to 0x…dEaD and a value
 * of 1 unit was accepted again and again, so any transferWithAuthorization
 * the wallet had ever signed was free, unlimited use of every paid tool. Now
 * the authorization must be addressed to X402_PAY_TO_ADDRESS, be valid now
 * and for at most WHITELIST_MAX_VALIDITY_SEC, and its nonce is spent once in
 * x402_call_nonces (failing closed). The balance-only AI tools never take
 * the path, and wrangler.jsonc leaves WHITELISTED_ADDRESSES unset.
 *
 * Real EIP-712 signatures, the real dispatch() gate and HTTP door, D1 as a
 * real in-memory SQLite with the migrations applied. The RPC answers errors,
 * so a payload that falls through to pay-per-call cannot be paid for.
 *
 * Run:  npx tsx test/x402-whitelist.ts
 */
import { webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import { privateKeyToAccount, generatePrivateKey, type PrivateKeyAccount } from "viem/accounts";
import { getAddress, type Address, type Hex } from "viem";
import { dispatch } from "../src/mcp/server.js";
import { handleX402HttpTool } from "../src/x402/http-door.js";
import { isWhitelistedPayer, WHITELIST_MAX_VALIDITY_SEC, USDC_ADDRESS, USDC_EIP712_NAME, USDC_EIP712_VERSION } from "../src/x402/middleware.js";
import type { Env } from "../src/index.js";
import { makeSqliteD1, type SqliteD1 } from "./_support/sqlite-d1.js";

let failures = 0;
function assert(cond: boolean, msg: string, detail = ""): void {
  if (cond) console.log(`  OK   ${msg}`);
  else {
    console.error(`  FAIL ${msg}${detail ? ` — ${detail}` : ""}`);
    failures++;
  }
}

const PAY_TO: Address = "0xd5F96b537A05f196091502bCde038C572f88efba";
const DEAD: Address = "0x000000000000000000000000000000000000dEaD";
const RPC_URL = "https://rpc.test.invalid/";
const DATA_URL = "https://example.com/data.json";
const TOOL = "json_query_xl";
const QUERY_ARGS = { url: DATA_URL, query: "$.items[*].name" };

/** The whitelisted wallet (generated, test-only) and a stranger. */
const owner = privateKeyToAccount(generatePrivateKey());
const stranger = privateKeyToAccount(generatePrivateKey());

let dataFetches = 0;
let rpcCalls = 0;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const req = new Request(input as RequestInfo, init);
  if (req.url === DATA_URL) {
    dataFetches++;
    return new Response(JSON.stringify({ items: [{ name: "alpha" }, { name: "beta" }] }), { headers: { "content-type": "application/json" } });
  }
  if (req.url.replace(/#.*/, "") === RPC_URL) {
    rpcCalls++;
    return new Response("<html>503 Service Unavailable</html>", { status: 503 });
  }
  return new Response("{}", { headers: { "content-type": "application/json" } });
}) as typeof fetch;

function makeEnv(whitelist: string, extra: Record<string, unknown> = {}): { env: Env; d1: SqliteD1 } {
  const d1 = makeSqliteD1();
  const kv = new Map<string, string>();
  const env = {
    X402_PAY_TO_ADDRESS: PAY_TO,
    X402_NETWORK: "base",
    X402_PRICE_USDC: "0.02",
    X402_PREPAID_PRICE_USDC: "0.01",
    X402_MIN_DEPOSIT_USDC: "0.50",
    BASE_RPC_URL: RPC_URL,
    RELAYER_PRIVATE_KEY: generatePrivateKey(),
    ANALYTICS_HASH_SALT: "salt",
    WHITELISTED_ADDRESSES: whitelist,
    X402_NONCES: {
      get: async (k: string) => kv.get(k) ?? null,
      put: async (k: string, v: string) => void kv.set(k, v),
      delete: async (k: string) => void kv.delete(k),
      list: async () => ({ keys: [], list_complete: true, cursor: "" }),
    },
    ABUSE_RL: { limit: async () => ({ success: true }) },
    FREE_FETCH_RL: { limit: async () => ({ success: true }) },
    PREPAID_DB: d1.db,
    ...extra,
  } as unknown as Env;
  return { env, d1 };
}
const ctx = { waitUntil: () => {}, passThroughOnException() {} } as unknown as ExecutionContext;

type AuthOpts = { to?: Address; value?: bigint; validAfter?: bigint; validBefore?: bigint; account?: PrivateKeyAccount; nonce?: Hex };
async function signed(o: AuthOpts = {}): Promise<Record<string, any>> {
  const now = BigInt(Math.floor(Date.now() / 1000));
  const account = o.account ?? owner;
  const nonce = o.nonce ?? ("0x" + Buffer.from(webcrypto.getRandomValues(new Uint8Array(32))).toString("hex")) as Hex;
  const authorization = {
    from: account.address,
    to: getAddress(o.to ?? PAY_TO),
    value: o.value ?? 20_000n,
    validAfter: o.validAfter ?? now - 10n,
    validBefore: o.validBefore ?? now + 300n,
    nonce,
  };
  const signature = await account.signTypedData({
    domain: { name: USDC_EIP712_NAME, version: USDC_EIP712_VERSION, chainId: 8453, verifyingContract: USDC_ADDRESS },
    types: {
      TransferWithAuthorization: [
        { name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" },
        { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
      ],
    },
    primaryType: "TransferWithAuthorization",
    message: authorization,
  });
  return {
    x402Version: 2,
    accepted: { scheme: "exact", network: "eip155:8453", amount: authorization.value.toString(), asset: USDC_ADDRESS, payTo: PAY_TO, maxTimeoutSeconds: 300, extra: { name: USDC_EIP712_NAME, version: USDC_EIP712_VERSION } },
    payload: { signature, authorization: Object.fromEntries(Object.entries(authorization).map(([k, v]) => [k, String(v)])) },
  };
}

async function call(env: Env, payload: Record<string, unknown>, name = TOOL, args: Record<string, unknown> = QUERY_ARGS, viaUseTool = false): Promise<Record<string, any>> {
  const params = viaUseTool
    ? { name: "use_tool", arguments: { name, args }, _meta: { "x402/payment": payload } }
    : { name, arguments: args, _meta: { "x402/payment": payload } };
  return (await dispatch({ jsonrpc: "2.0", id: 1, method: "tools/call", params }, env, false, ctx, "test", "", false, null, null, "127.0.0.1")) as Record<string, any>;
}
const text = (r: Record<string, any>) => String(r.result?.content?.map((c: { text: string }) => c.text).join("\n") ?? r.error?.message ?? "");
const ran = (r: Record<string, any>) => !r.error && !r.result?.isError && /alpha/.test(text(r));
const rows = (d1: SqliteD1) => (d1.sqlite.prepare("SELECT COUNT(*) AS n FROM x402_call_nonces").get() as { n: number }).n;

const now = BigInt(Math.floor(Date.now() / 1000));

console.log("U. isWhitelistedPayer refuses what it used to accept");
{
  const wl = [owner.address];
  // The reviewer's case: expired in 1970, to 0x…dEaD, 1 unit. Accepted three times before the fix.
  const review = await signed({ to: DEAD, value: 1n, validAfter: 0n, validBefore: 1n });
  const r3 = await Promise.all([1, 2, 3].map(() => isWhitelistedPayer(review, wl, PAY_TO)));
  assert(r3.every((r) => r === null), "expired, other recipient, 1 unit: refused (three times)");
  assert((await isWhitelistedPayer(await signed({ validBefore: now - 1n }), wl, PAY_TO)) === null, "expired a second ago: refused");
  assert((await isWhitelistedPayer(await signed({ validBefore: now }), wl, PAY_TO)) === null, "validBefore == now: refused");
  assert((await isWhitelistedPayer(await signed({ validAfter: now + 60n }), wl, PAY_TO)) === null, "not valid yet (validAfter in the future): refused");
  assert((await isWhitelistedPayer(await signed({ to: DEAD }), wl, PAY_TO)) === null, "fresh but to another recipient: refused");
  assert((await isWhitelistedPayer(await signed({ validBefore: now + BigInt(WHITELIST_MAX_VALIDITY_SEC) + 60n }), wl, PAY_TO)) === null, `valid for more than ${WHITELIST_MAX_VALIDITY_SEC} s: refused`);
  assert((await isWhitelistedPayer(await signed({ account: stranger }), wl, PAY_TO)) === null, "fresh, to us, but signed by a wallet not on the list: refused");
  assert((await isWhitelistedPayer(await signed(), [], PAY_TO)) === null, "empty whitelist: refused");
  assert((await isWhitelistedPayer(await signed(), wl, "")) === null, "no pay-to address configured: refused");
  const tampered = await signed();
  tampered.payload.authorization.validBefore = String(now + 200n); // the signature covered now + 300
  assert((await isWhitelistedPayer(tampered, wl, PAY_TO)) === null, "window edited after signing: refused (signature no longer matches)");
  const badNonce = await signed();
  badNonce.payload.authorization.nonce = "0x1234";
  assert((await isWhitelistedPayer(badNonce, wl, PAY_TO)) === null, "malformed nonce: refused");
  // viem pads a short nonce with a 0, in front since 2.58 and at the end before:
  // without that 0 the signature still matches.
  const nonce = `0x0a${"ab".repeat(30)}a0`;
  for (const [cut, which] of [[`0x${nonce.slice(3)}`, "first"], [nonce.slice(0, -1), "final"]]) {
    const cutNonce = await signed({ nonce });
    cutNonce.payload.authorization.nonce = cut;
    assert((await isWhitelistedPayer(cutNonce, wl, PAY_TO)) === null, `nonce without its ${which} 0: refused`);
  }
  const good = await signed();
  const ok = await isWhitelistedPayer(good, wl.map((a) => a.toUpperCase().replace("0X", "0x")), PAY_TO.toLowerCase());
  assert(ok?.payer === owner.address.toLowerCase() && ok?.nonce === String(good.payload.authorization.nonce).toLowerCase(), "fresh, to us, signed by the listed wallet: accepted (case-insensitive), with its nonce");
}

console.log("W1. Through the gate: a fresh authorization runs once, a replay runs nothing");
{
  const { env, d1 } = makeEnv(owner.address);
  const p = await signed();
  dataFetches = 0;
  rpcCalls = 0;
  const first = await call(env, p);
  assert(ran(first), "first use: the tool runs free", text(first).slice(0, 200));
  assert(rpcCalls === 0, "no RPC or settlement for a whitelisted call");
  assert(rows(d1) === 1, "its nonce is spent in x402_call_nonces");
  const again = await call(env, p);
  assert(!ran(again) && /already used/.test(text(again)), "same authorization again: refused, told to sign a new one", text(again).slice(0, 200));
  const viaUseTool = await call(env, p, TOOL, QUERY_ARGS, true);
  assert(!ran(viaUseTool), "same authorization through use_tool: refused");
  const door = await handleX402HttpTool(
    new Request(`https://mcp.toolsnap.app/x402/tools/${TOOL}`, { method: "POST", headers: { "PAYMENT-SIGNATURE": Buffer.from(JSON.stringify(p)).toString("base64"), "content-type": "application/json" }, body: JSON.stringify(QUERY_ARGS) }),
    env,
    ctx
  );
  const doorBody = await door.text();
  assert(!/alpha/.test(doorBody), "same authorization through the HTTP x402 door: refused", `${door.status} ${doorBody.slice(0, 160)}`);
  assert(dataFetches === 1, "the tool ran exactly once in total", `ran ${dataFetches}`);
  const fresh = await call(env, await signed());
  assert(ran(fresh) && dataFetches === 2, "a new authorization (new nonce) runs again");
}

console.log("W2. Five parallel copies of one authorization run the tool once");
{
  const { env } = makeEnv(owner.address);
  const p = await signed();
  dataFetches = 0;
  const rs = await Promise.all(Array.from({ length: 5 }, () => call(env, p)));
  assert(rs.filter(ran).length === 1 && dataFetches === 1, "exactly one runs", `ran=${rs.filter(ran).length} fetches=${dataFetches}`);
}

console.log("W3. The reviewer's attack and its variants are not free any more");
{
  const { env, d1 } = makeEnv(owner.address);
  const cases: [string, AuthOpts][] = [
    ["expired in 1970, to 0x…dEaD, 1 unit (the review's signature)", { to: DEAD, value: 1n, validAfter: 0n, validBefore: 1n }],
    ["expired a minute ago, to us", { validBefore: now - 60n }],
    ["fresh, to another recipient", { to: DEAD }],
    ["not valid yet", { validAfter: now + 120n }],
    ["valid for two hours", { validBefore: now + 7200n }],
  ];
  for (const [label, o] of cases) {
    const p = await signed(o);
    dataFetches = 0;
    const rs = [await call(env, p), await call(env, p), await call(env, p)];
    assert(rs.every((r) => !ran(r)) && dataFetches === 0, `${label}: nothing runs, three tries`, text(rs[0]).slice(0, 160));
  }
  assert(rows(d1) === 0, "none of them spent a nonce on the whitelist path");
}

console.log("W4. The replay guard is unavailable: fail closed");
{
  const outage = makeEnv(owner.address);
  outage.d1.failWith = "D1_ERROR: storage unavailable";
  dataFetches = 0;
  const r = await call(outage.env, await signed());
  assert(!ran(r) && dataFetches === 0 && /unavailable/.test(text(r)), "D1 down: nothing runs", text(r).slice(0, 160));
  const door = await handleX402HttpTool(
    new Request(`https://mcp.toolsnap.app/x402/tools/${TOOL}`, { method: "POST", headers: { "PAYMENT-SIGNATURE": Buffer.from(JSON.stringify(await signed())).toString("base64"), "content-type": "application/json" }, body: JSON.stringify(QUERY_ARGS) }),
    outage.env,
    ctx
  );
  assert(door.status === 503 && dataFetches === 0, "and the HTTP door answers 503", `${door.status}`);

  const noTable = makeEnv(owner.address);
  noTable.d1.sqlite.exec("DROP TABLE x402_call_nonces");
  const r2 = await call(noTable.env, await signed());
  assert(!ran(r2) && dataFetches === 0 && /unavailable/.test(text(r2)), "x402_call_nonces missing (migration 0020 not applied): nothing runs", text(r2).slice(0, 160));
}

console.log("W5. The balance-only AI tools never take the whitelist path");
{
  const { env, d1 } = makeEnv(owner.address, { AI_TOOLS_ENABLED: "true" });
  const args: Record<string, Record<string, unknown>> = {
    doc_find: { url: DATA_URL, about: "x" },
    doc_ask: { url: DATA_URL, question: "x" },
    doc_extract: { url: DATA_URL, schema: { title: "string" } },
  };
  dataFetches = 0;
  for (const tool of ["doc_find", "doc_ask", "doc_extract"]) {
    const r = await call(env, await signed(), tool, args[tool]);
    assert(!ran(r) && /balance only/.test(text(r)), `${tool}: told to pay from a balance, not run`, text(r).slice(0, 160));
  }
  assert(dataFetches === 0 && rows(d1) === 0, "no document fetched, no nonce spent");
}

console.log("W6. Mitigation: wrangler.jsonc leaves WHITELISTED_ADDRESSES unset, and empty means off");
{
  const cfg = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
  const set = cfg.split("\n").some((l) => /^\s*"WHITELISTED_ADDRESSES"\s*:/.test(l));
  assert(!set, "no WHITELISTED_ADDRESSES var in wrangler.jsonc");
  const { env, d1 } = makeEnv("");
  dataFetches = 0;
  rpcCalls = 0;
  const r = await call(env, await signed());
  assert(!ran(r) && dataFetches === 0 && rows(d1) === 0, "empty list: the owner's fresh authorization is an ordinary payment, not a free call", text(r).slice(0, 160));
  assert(rpcCalls > 0, "it went to the pay-per-call checks (RPC consulted)");
}

if (failures) {
  console.error(`\n${failures} assertion(s) failed`);
  process.exit(1);
}
console.log("\nAll whitelist checks passed.");
