/**
 * The client's maximum charge on the account rail (src/x402/max-charge.ts):
 * _meta["toolsnap/max-charge"], for API keys and OAuth tokens.
 *
 *  - price == maximum runs and is charged; one micro-USDC less is refused
 *    before the tool runs and before any write to the balance;
 *  - no maximum: the same answer and the same charge as before;
 *  - a malformed, misspelled or misplaced maximum is refused on every
 *    tools/call, never ignored;
 *  - a failed call is refunded in full, also with a maximum;
 *  - parallel calls: the ones over their maximum never run nor charge.
 *
 * Everything goes through the Worker's fetch handler (real Bearer key, key in
 * the URL, real OAuth token row) with D1 as an in-memory SQLite with the
 * migrations applied. fal.ai and the data URL are mocked. No keys, no money.
 *
 * Run:  npx tsx test/max-charge.ts
 */
import "./_support/text-modules.js";
import { webcrypto } from "node:crypto";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import type { Hex } from "viem";
import { INVALID_MAX_CHARGE_DETAIL, MAX_CHARGE_META_KEY, readMaxCharge } from "../src/x402/max-charge.js";
import { findBrokenTools } from "../src/alerts/health.js";
import { getToolPrice, requiresPayment } from "../src/x402/middleware.js";
import { listTools } from "../src/tools/index.js";
import { hashKey } from "../src/fiat/keys.js";
import type { Env } from "../src/index.js";
import { makeSqliteD1 } from "./_support/sqlite-d1.js";

const { default: worker } = await import("../src/index.js");

let failures = 0;
function assert(cond: boolean, msg: string, detail: unknown = ""): void {
  if (cond) console.log(`  OK   ${msg}`);
  else {
    console.error(`  FAIL ${msg}${detail === "" ? "" : ` — ${typeof detail === "string" ? detail : JSON.stringify(detail)}`}`);
    failures++;
  }
}

// --- network -----------------------------------------------------------------
const CSV_URL = "https://example.com/data.csv";
let outbound: string[] = [];
let falFails = false;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const req = new Request(input as RequestInfo, init);
  outbound.push(req.url);
  if (req.url === CSV_URL) return new Response("name,qty\na,1\nb,2\n", { headers: { "content-type": "text/csv" } });
  if (req.url.startsWith("https://queue.fal.run/")) {
    if (falFails) return new Response("boom", { status: 500 });
    await new Promise((r) => setTimeout(r, 5)); // lets parallel calls interleave
    return new Response(JSON.stringify({ request_id: "r1", status_url: "https://queue.fal.run/s", response_url: "https://queue.fal.run/r" }), { headers: { "content-type": "application/json" } });
  }
  throw new Error(`unmocked fetch ${req.url}`);
}) as typeof fetch;

// --- account -----------------------------------------------------------------
const d1 = makeSqliteD1();
const KEY = "sk_test_" + "A".repeat(43);
const TOKEN = "oat_" + "B".repeat(43);
const ACCT = "acct:acc1";
const now = Math.floor(Date.now() / 1000);
d1.sqlite.prepare("INSERT INTO accounts (account_id, email, created_at) VALUES ('acc1', 'test@example.invalid', ?)").run(now);
d1.sqlite.prepare("INSERT INTO api_keys (key_id, key_hash, account_id, created_at) VALUES ('k1', ?, 'acc1', ?)").run(await hashKey(KEY), now);
d1.sqlite
  .prepare("INSERT INTO oauth_tokens (token_hash, token_id, kind, grant_id, client_id, account_id, created_at, expires_at) VALUES (?, 't1', 'access', 'g1', 'c1', 'acc1', ?, ?)")
  .run(await hashKey(TOKEN), now, now + 3600);

const wallet = privateKeyToAccount(generatePrivateKey());
function setBalance(addr: string, micro: number): void {
  d1.sqlite
    .prepare("INSERT INTO balances (address, balance_micro, total_deposited_micro, total_spent_micro, created_at, updated_at) VALUES (?, ?, ?, 0, 0, 0) ON CONFLICT(address) DO UPDATE SET balance_micro = excluded.balance_micro, total_spent_micro = 0")
    .run(addr, micro, micro);
}
const balance = (addr = ACCT) => Number((d1.sqlite.prepare("SELECT balance_micro AS b FROM balances WHERE address = ?").get(addr) as { b: number }).b);
const count = (sql: string) => Number((d1.sqlite.prepare(sql).get() as { n: number }).n);
const events = () => d1.sqlite.prepare("SELECT payment_type, payer, revenue_usdc, detail FROM analytics_events ORDER BY rowid").all() as { payment_type: string; payer: string; revenue_usdc: number; detail: string | null }[];

const kv = new Map<string, string>();
let abuseBudget = true;
const abuseKeys: string[] = [];
const env = {
  PREPAID_DB: d1.db,
  X402_NONCES: {
    get: async (k: string) => kv.get(k) ?? null,
    put: async (k: string, v: string) => void kv.set(k, v),
    delete: async (k: string) => void kv.delete(k),
    list: async () => ({ keys: [], list_complete: true, cursor: "" }),
  },
  ABUSE_RL: { limit: async ({ key }: { key: string }) => (abuseKeys.push(key), { success: abuseBudget }) },
  FREE_FETCH_RL: { limit: async () => ({ success: true }) },
  X402_NETWORK: "base",
  X402_PRICE_USDC: "0.02",
  X402_PREPAID_PRICE_USDC: "0.01",
  X402_MIN_DEPOSIT_USDC: "0.50",
  X402_PAY_TO_ADDRESS: "0x000000000000000000000000000000000000dEaD",
  BASE_RPC_URL: "https://rpc.test.invalid/",
  RELAYER_PRIVATE_KEY: generatePrivateKey(),
  ANALYTICS_HASH_SALT: "salt",
  ADMIN_API_KEY: "admin-test",
  FAL_API_KEY: "test",
  FAL_DAILY_BUDGET_USD: "1000",
} as unknown as Env;

let pending: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException() {} } as unknown as ExecutionContext;

type Rail = "api_key" | "key_in_url" | "oauth" | "anon";
type Rpc = { result?: any; error?: any };
async function rpc(rail: Rail, method: string, params: Record<string, unknown>, headers: Record<string, string> = {}, root: Record<string, unknown> = {}): Promise<Rpc> {
  const auth: Record<string, string> = rail === "api_key" ? { authorization: `Bearer ${KEY}` } : rail === "oauth" ? { authorization: `Bearer ${TOKEN}` } : {};
  const res = await worker.fetch(
    new Request(`https://mcp.toolsnap.app/mcp${rail === "key_in_url" ? `/${KEY}` : ""}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...auth, ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params, ...root }),
    }),
    env,
    ctx
  );
  return (await res.json()) as Rpc;
}
const NONE = Symbol("no maximum");
const call = (rail: Rail, name: string, args: Record<string, unknown>, max: unknown = NONE, meta: Record<string, unknown> = {}) =>
  rpc(rail, "tools/call", { name, arguments: args, ...(max === NONE && !Object.keys(meta).length ? {} : { _meta: { ...meta, ...(max === NONE ? {} : { [MAX_CHARGE_META_KEY]: max }) } }) });
const payment = (r: Rpc) => r.result?._meta?.["x402/payment-response"];
const text = (r: Rpc) => String(r.result?.content?.[0]?.text ?? r.error?.message ?? "");

const START = 5_000_000;
async function reset(micro = START): Promise<void> {
  await Promise.allSettled(pending);
  pending = [];
  setBalance(ACCT, micro);
  d1.sqlite.exec("DELETE FROM ledger; DELETE FROM spend_nonces; DELETE FROM analytics_events; DELETE FROM media_jobs");
  d1.log.length = 0;
  outbound = [];
  falFails = false;
  kv.clear();
}
/** Nothing ran, nothing was written about money. */
function untouched(): boolean {
  return (
    balance() === START &&
    outbound.length === 0 &&
    count("SELECT COUNT(*) AS n FROM ledger") === 0 &&
    count("SELECT COUNT(*) AS n FROM spend_nonces") === 0 &&
    count("SELECT COUNT(*) AS n FROM media_jobs") === 0 &&
    !d1.log.some((q) => /balances|ledger|spend_nonces/.test(q))
  );
}

const CSV = { url: CSV_URL };
const KLING10 = { prompt: "x", model: "kling-pro", duration: "10" };
const CHEAP = { prompt: "x" };
const price = (tool: string, args: Record<string, unknown>) => Number(getToolPrice(tool, env, args).prepaidMicro);
const CASES: [string, Record<string, unknown>][] = [
  ["csv_query_xl", CSV],
  ["video_generate", KLING10],
];

// -----------------------------------------------------------------------------
console.log("\nformat");
const readMeta = (_meta: unknown) => readMaxCharge({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "x", arguments: {}, _meta } });
for (const [raw, micro] of [["0", 0n], ["1", 1n], ["100000", 100_000n], ["999999999999999", 999_999_999_999_999n]] as const) {
  const r = readMeta({ [MAX_CHARGE_META_KEY]: raw });
  assert(r.kind === "ok" && r.micro === micro, `"${raw}" is ${micro} micro-USDC`);
}
for (const meta of [undefined, null, "x", 3, [], {}, { other: 1 }]) assert(readMeta(meta).kind === "absent", `_meta ${JSON.stringify(meta)}: absent`);
const BAD: unknown[] = ["", " ", "0.10", "0,10", "1e5", "0x10", "-1", "+1", "01", "00", " 100", "100 ", "100\n", "١٠٠", "$1", "NaN", "Infinity", "1_000", "100n", "1000000000000000", "9".repeat(400), 100000, 0, -1, 0.1, null, true, false, [], ["100000"], {}, { amount: "100000" }];
for (const raw of BAD) assert(readMeta({ [MAX_CHARGE_META_KEY]: raw }).kind === "invalid", `${JSON.stringify(raw)?.slice(0, 30)}: invalid`);

console.log("\nin the wrong place, or misspelled: refused, never ignored");
{
  const K = { [MAX_CHARGE_META_KEY]: "1" };
  const p = price("video_generate", KLING10);
  const base = { name: "video_generate", arguments: KLING10 };
  const inner = { name: "video_generate", args: KLING10 };
  const wrong: [string, Record<string, unknown>, Record<string, unknown>?][] = [
    ["arguments", { ...base, arguments: { ...KLING10, ...K } }],
    ["arguments._meta", { ...base, arguments: { ...KLING10, _meta: K } }],
    ["params", { ...base, ...K }],
    ["the root", base, K],
    ["_meta of the root", base, { _meta: K }],
    ["use_tool: arguments", { name: "use_tool", arguments: { ...inner, ...K } }],
    ["use_tool: arguments._meta", { name: "use_tool", arguments: { ...inner, _meta: K } }],
    ["use_tool: args", { name: "use_tool", arguments: { ...inner, args: { ...KLING10, ...K } } }],
    ["use_tool: args._meta", { name: "use_tool", arguments: { ...inner, args: { ...KLING10, _meta: K } } }],
    ["_meta as text", { ...base, _meta: JSON.stringify(K) }],
    ["_meta as an array", { ...base, _meta: [K] }],
    ["a right one and another in arguments", { ...base, arguments: { ...KLING10, ...K }, _meta: { [MAX_CHARGE_META_KEY]: String(p) } }],
    ...["toolsnap/max_charge", "toolsnap/Max-Charge", "toolsnap/maxCharge", "toolsnap.max-charge", "toolsnap/max-charge-usdc", "TOOLSNAP/MAX-CHARGE", " toolsnap/max-charge", "toolsnap/maximum-charge", "toolsnap/maxAmount", "max-charge", "maxCharge", "max_charge_micro_usdc"].map((k): [string, Record<string, unknown>] => [`_meta["${k}"]`, { ...base, _meta: { [k]: "1" } }]),
    ["_meta.toolsnap", { ...base, _meta: { toolsnap: { "max-charge": "1" } } }],
    ["arguments.max_charge", { ...base, arguments: { ...KLING10, max_charge: "1" } }],
    ["_meta as text, without the prefix", { ...base, _meta: '{"max-charge":"1"}' }],
  ];
  for (const [where, params, root] of wrong) {
    await reset();
    const r = await rpc("api_key", "tools/call", params, {}, root);
    assert(payment(r)?.error === "invalid_max_charge" && /params\._meta\["toolsnap\/max-charge"\]/.test(text(r)) && untouched(), `${where}: refused, nothing charged`, r);
  }
  let deep: unknown = "x";
  for (let i = 0; i < 100_000; i++) deep = [deep];
  assert(readMaxCharge({ params: { name: "x", arguments: {}, _meta: deep } }).kind === "invalid", "_meta nested too deep to read: refused, no exception");
  // Nobody else notices: other metadata, and the key's name as plain content.
  for (const [what, args, meta] of [
    ["_meta: null", CSV, null],
    ["_meta as unrelated text", CSV, "x"],
    ["_meta with another vendor's key as text", CSV, '{"x/max-charge":"1"}'],
    ["_meta.toolsnap about something else", CSV, { toolsnap: { trace: "max" } }],
    ["other keys in _meta", CSV, { progressToken: 1, "toolsnap/other": "1", "x/max-charge": "1" }],
    ["the key as the value of an argument", { ...CSV, note: 'toolsnap/max-charge "1"' }, undefined],
  ] as const) {
    await reset();
    const r = await rpc("api_key", "tools/call", { name: "csv_query_xl", arguments: args, ...(meta === undefined ? {} : { _meta: meta }) });
    assert(payment(r)?.success === true && !("max_charge_micro_usdc" in payment(r)), `${what}: runs as without a maximum`, r);
  }
}

console.log("\ninitialize announces it");
{
  const r = await rpc("api_key", "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
  assert(r.result?.capabilities?.experimental?.[MAX_CHARGE_META_KEY]?.version === 1, "capabilities.experimental has the key", r.result?.capabilities);
  assert(r.result?.capabilities?.tools?.listChanged === true, "the tools capability is unchanged");
}

for (const rail of ["api_key", "key_in_url", "oauth"] as const) {
  for (const [tool, args] of CASES) {
    const p = price(tool, args);
    console.log(`\n${rail}, ${tool} (${p} micro-USDC)`);

    await reset();
    const same = await call(rail, tool, args);
    assert(!same.result?.isError && balance() === START - p, "no maximum: runs and charges the price", text(same));
    assert(payment(same)?.success === true && !("max_charge_micro_usdc" in payment(same)), "no maximum: the payment response has no new field", payment(same));

    await reset();
    const exact = await call(rail, tool, args, String(p));
    assert(!exact.result?.isError && balance() === START - p, "maximum == price: runs and charges the price", text(exact));
    assert(payment(exact)?.max_charge_micro_usdc === String(p), "maximum == price: the applied maximum is echoed", payment(exact));
    assert(count("SELECT COUNT(*) AS n FROM ledger WHERE amount_micro < 0") === 1, "maximum == price: exactly one debit");

    await reset();
    const above = await call(rail, tool, args, String(p + 1));
    assert(!above.result?.isError && balance() === START - p, "maximum above the price: charges the price, not the maximum");

    for (const max of [String(p - 1), "0"]) {
      await reset();
      const over = await call(rail, tool, args, max);
      assert(over.result?.isError === true && /^Not run: .* above the maximum of .* Nothing was run or charged\.$/.test(text(over)), `maximum ${max}: refused with a clear message`, text(over));
      const pr = payment(over);
      assert(pr?.success === false && pr.error === "max_charge_exceeded" && pr.price_micro_usdc === String(p) && pr.max_charge_micro_usdc === max && !("charged_usdc" in pr), `maximum ${max}: machine-readable refusal`, pr);
      assert(untouched(), `maximum ${max}: the tool did not run, no money statement reached D1`, d1.log);
      await Promise.allSettled(pending);
      const ev = events();
      assert(ev.length === 1 && ev[0].payment_type === (rail === "oauth" ? "oauth_rejected" : "api_key_rejected") && ev[0].revenue_usdc === 0 && /^max_charge_exceeded/.test(ev[0].detail ?? ""), `maximum ${max}: one rejection event, no revenue`, ev);
    }
  }
}

console.log("\nuse_tool: the maximum of the outer call binds the inner tool");
{
  const p = price("video_generate", KLING10);
  await reset();
  const over = await call("api_key", "use_tool", { name: "video_generate", args: KLING10 }, String(p - 1));
  assert(payment(over)?.error === "max_charge_exceeded" && untouched(), "below the inner price: refused", text(over));
  await reset();
  const ok = await call("api_key", "use_tool", { name: "video_generate", args: KLING10 }, String(p));
  assert(!ok.result?.isError && balance() === START - p, "equal to the inner price: runs", text(ok));
}

console.log("\nthe price depends on the arguments, not on the list");
{
  const cheap = price("video_generate", CHEAP);
  assert(cheap < price("video_generate", KLING10), "the default quote is cheaper than kling-pro 10 s");
  await reset();
  const r = await call("api_key", "video_generate", KLING10, String(cheap));
  assert(payment(r)?.error === "max_charge_exceeded" && untouched(), "a maximum equal to the list quote refuses the dear arguments");
}

console.log("\nmalformed: refused everywhere, never ignored");
for (const rail of ["api_key", "oauth", "anon"] as const) {
  for (const [tool, args] of [...CASES, ["uuid_generate", {}], ["account_balance", {}], ["use_tool", { name: "video_generate", args: KLING10 }]] as [string, Record<string, unknown>][]) {
    for (const raw of ["0.10", "", null, 100000, "-1"]) {
      await reset();
      const r = await call(rail, tool, args, raw);
      if (!(r.result?.isError === true && payment(r)?.error === "invalid_max_charge" && /Nothing was run or charged/.test(text(r)) && untouched())) assert(false, `${rail} ${tool} ${JSON.stringify(raw)}`, r);
    }
  }
  assert(true, `${rail}: paid, free, account and wrapped tools refuse 5 malformed values`);
}
{
  // Not a page to Telegram: the types and the wording the alerts leave out.
  await reset();
  await call("anon", "csv_query_xl", CSV, "0.10");
  await call("api_key", "csv_query_xl", CSV, "0.10");
  await call("oauth", "csv_query_xl", CSV, "0.10");
  await Promise.allSettled(pending);
  assert(events().map((e) => e.payment_type).join() === "tool_error,api_key_rejected,oauth_rejected", "one event each, by rail", events());
  const { isPagedToolError } = await import("../src/alerts/error-classification.js");
  const e = events()[0];
  assert(!isPagedToolError({ paymentType: "tool_error", payer: e.payer, detail: e.detail ?? undefined, clientName: undefined, client: "" } as never), "a malformed maximum pages nobody", e);
}

console.log("\nrefund");
{
  const p = price("video_generate", KLING10);
  await reset();
  falFails = true;
  const r = await call("api_key", "video_generate", KLING10, String(p));
  assert(r.result?.isError === true && payment(r)?.refunded === true && payment(r)?.max_charge_micro_usdc === String(p), "the tool fails after the debit: refunded, maximum echoed", r.result);
  assert(balance() === START && outbound.length === 1, "it did run, and the balance is back whole");
  const rows = d1.sqlite.prepare("SELECT amount_micro AS a, tool FROM ledger ORDER BY rowid").all() as { a: number; tool: string }[];
  assert(rows.length === 2 && rows[0].a === -p && rows[1].a === p && rows[1].tool === "video_generate:refund", "ledger: one debit, one refund of the same amount", rows);
}

console.log("\nmaximum and balance");
{
  const p = price("video_generate", KLING10);
  await reset(p - 1);
  const poor = await call("api_key", "video_generate", KLING10, String(p));
  assert(poor.error?.code === 402 && poor.error?.data?.error === "insufficient_balance" && balance() === p - 1, "enough maximum, not enough balance: the same 402 as today", poor);
  const both = await call("api_key", "video_generate", KLING10, String(p - 1));
  assert(payment(both)?.error === "max_charge_exceeded", "neither: the maximum is what is reported (topping up would not help)");
}

console.log("\nparallel");
{
  const dear = price("video_generate", KLING10);
  const cheap = price("video_generate", CHEAP);
  await reset();
  const rs = await Promise.all(Array.from({ length: 40 }, (_, i) => call(i % 2 ? "oauth" : "api_key", "video_generate", i < 20 ? KLING10 : CHEAP, String(cheap))));
  const over = rs.slice(0, 20), fine = rs.slice(20);
  assert(over.every((r) => payment(r)?.error === "max_charge_exceeded"), "20 dear calls over their maximum: all refused");
  assert(fine.every((r) => payment(r)?.success === true && payment(r)?.charged_usdc === "0.060000"), "20 cheap calls at their exact maximum: all run", fine.map((r) => text(r)).slice(0, 2));
  assert(balance() === START - 20 * cheap && outbound.length === 20 && count("SELECT COUNT(*) AS n FROM media_jobs") === 20, `charged exactly 20 × ${cheap}`, balance());

  // Balance for 3 of 10: the maximum does not weaken the atomic debit.
  await reset(3 * dear + 1);
  const few = await Promise.all(Array.from({ length: 10 }, () => call("api_key", "video_generate", KLING10, String(dear))));
  assert(few.filter((r) => payment(r)?.success === true).length === 3 && few.filter((r) => r.error?.code === 402).length === 7 && balance() === 1, "balance for 3 of 10: 3 run, 7 get the 402, never negative", balance());

  // Failures in parallel: each one gives back exactly its own debit.
  await reset();
  falFails = true;
  await Promise.all(Array.from({ length: 10 }, () => call("api_key", "video_generate", KLING10, String(dear))));
  assert(balance() === START && count("SELECT COALESCE(SUM(amount_micro), 0) AS n FROM ledger") === 0, "10 failures in parallel: balance and ledger back to zero sum", balance());
}

console.log("\nthe other rails keep their own signed maximum");
{
  const p = price("csv_query_xl", CSV);
  const addr = wallet.address.toLowerCase();
  const sign = async () => {
    const authorization = { address: wallet.address, tool: "csv_query_xl", maxAmount: BigInt(p), nonce: ("0x" + Buffer.from(webcrypto.getRandomValues(new Uint8Array(32))).toString("hex")) as Hex, validBefore: BigInt(now + 300) };
    const signature = await wallet.signTypedData({
      domain: { name: "ToolSnap Prepaid", version: "1", chainId: 8453 },
      types: { SpendAuthorization: [{ name: "address", type: "address" }, { name: "tool", type: "string" }, { name: "maxAmount", type: "uint256" }, { name: "nonce", type: "bytes32" }, { name: "validBefore", type: "uint256" }] },
      primaryType: "SpendAuthorization",
      message: authorization,
    });
    return { authorization: Object.fromEntries(Object.entries(authorization).map(([k, v]) => [k, String(v)])), signature };
  };
  const proof = await sign();
  await reset();
  setBalance(addr, START);
  const bad = await call("anon", "csv_query_xl", CSV, "0.10", { "x402/prepaid-spend": proof });
  assert(payment(bad)?.error === "invalid_max_charge" && balance(addr) === START, "prepaid with a malformed maximum: refused, authorization not spent");
  const ok = await call("anon", "csv_query_xl", CSV, NONE, { "x402/prepaid-spend": proof });
  assert(payment(ok)?.success === true && balance(addr) === START - p && !("max_charge_micro_usdc" in payment(ok)), "prepaid: same as before", text(ok));
  const low = await call("anon", "csv_query_xl", CSV, "1", { "x402/prepaid-spend": await sign() });
  assert(payment(low)?.success === true && balance(addr) === START - 2 * p && !("max_charge_micro_usdc" in payment(low)), "prepaid with a valid maximum below the price: the signed one rules, and no echo pretends otherwise", low);
  const adm = await rpc("anon", "tools/call", { name: "csv_query_xl", arguments: CSV, _meta: { [MAX_CHARGE_META_KEY]: "1" } }, { "x-admin-key": "admin-test" });
  assert(!adm.result?.isError && /"a"/.test(text(adm)) && balance() === START, "admin with a maximum below the price: runs, charges nobody", adm);
  const admBad = await rpc("anon", "tools/call", { name: "csv_query_xl", arguments: CSV, _meta: { [MAX_CHARGE_META_KEY]: "0.10" } }, { "x-admin-key": "admin-test" });
  assert(payment(admBad)?.error === "invalid_max_charge", "admin with a malformed maximum: refused too", admBad);
  await reset();
  const quote = await call("anon", "csv_query_xl", CSV, "1");
  assert(!!(quote.error?.code === 402 || quote.result?.structuredContent?.x402Version) && untouched(), "no account and no signature: the usual payment notice, nothing charged", quote);
}

console.log("\nthe pricing tool names every tool that charges");
for (const on of [undefined, "true"]) {
  const e = env as unknown as { AI_TOOLS_ENABLED?: string };
  e.AI_TOOLS_ENABLED = on;
  const menu = JSON.parse(text(await call("api_key", "pricing", {}))) as { tools: { name: string; tier: string; prepaid_price_usdc?: number }[] };
  const paid = new Map(menu.tools.filter((t) => t.tier === "paid").map((t) => [t.name, t.prepaid_price_usdc]));
  const charging = listTools("full", env).map((t) => t.name).filter((n) => requiresPayment(n));
  const wrong = charging.filter((n) => Math.round((paid.get(n) ?? -1) * 1e6) !== Number(getToolPrice(n, env).prepaidMicro));
  assert(wrong.length === 0 && charging.length === paid.size, `AI tools ${on ? "on" : "off"}: the ${charging.length} paid tools, at their balance price, and no other`, wrong);
  assert(charging.includes("doc_ask") === !!on, `AI tools ${on ? "on: listed" : "off: not mentioned"}`);
  e.AI_TOOLS_ENABLED = undefined;
}

console.log("\nother ways to send the key");
{
  const p = price("csv_query_xl", CSV);
  for (const [how, headers] of [["x-api-key", { "x-api-key": KEY }], ["Authorization without Bearer", { authorization: KEY }]] as const) {
    await reset();
    const no = await rpc("anon", "tools/call", { name: "csv_query_xl", arguments: CSV, _meta: { [MAX_CHARGE_META_KEY]: String(p - 1) } }, headers);
    assert(payment(no)?.error === "max_charge_exceeded" && untouched(), `${how}: one less is refused`, no);
    const yes = await rpc("anon", "tools/call", { name: "csv_query_xl", arguments: CSV, _meta: { [MAX_CHARGE_META_KEY]: String(p) } }, headers);
    assert(payment(yes)?.success === true && balance() === START - p, `${how}: the exact price runs`, yes);
  }
}

console.log("\nrefusals without an account: no alert and no flood of rows");
{
  await reset();
  abuseBudget = false;
  for (let i = 0; i < 5; i++) assert(payment(await call("anon", "csv_query_xl", CSV, "0.10"))?.error === "invalid_max_charge", "over the logging budget: still refused");
  await Promise.allSettled(pending);
  assert(events().length === 0, "over the logging budget: no rows", events());
  assert(/^maxcharge:/.test(abuseKeys.at(-1) ?? ""), "the budget is its own, not the one of unpaid 402s", abuseKeys.at(-1));
  await call("api_key", "csv_query_xl", CSV, "0.10");
  await Promise.allSettled(pending);
  assert(events().length === 1, "with an account it is always logged");
  abuseBudget = true;
  await reset();
  await call("anon", "csv_query_xl", CSV, "0.10");
  await Promise.allSettled(pending);
  assert(events()[0]?.detail === INVALID_MAX_CHARGE_DETAIL, "the stored detail is the one the health check looks for", events());
  const row = (payer: string, detail: string | null, payment_type = "tool_error") => ({ tool_name: "csv_query_xl", payment_type, payer, detail, client_name: payer, client: "agent" }) as unknown as Parameters<typeof findBrokenTools>[0][number];
  const many = (detail: string) => ["a", "b", "c"].flatMap((x) => Array.from({ length: 10 }, () => row(x, detail)));
  assert(findBrokenTools(many("`url` must be a string")).length === 1, "control: 30 argument errors from 3 callers read as a broken tool");
  assert(findBrokenTools(many(INVALID_MAX_CHARGE_DETAIL)).length === 0, "30 refused maximums from 3 callers do not");
  // They do not turn their senders into catalog sweepers either, which would hide real errors.
  const other = (payer: string, tool_name: string) => ({ ...row(payer, INVALID_MAX_CHARGE_DETAIL), tool_name });
  const noise = ["a", "b", "c"].flatMap((x) => ["t1", "t2", "t3", "t4", "t5", "t6"].map((t) => other(x, t)));
  assert(findBrokenTools([...many("`url` must be a string"), ...noise]).length === 1, "real errors from the same callers still read as a broken tool");
}

console.log(failures ? `\n${failures} FAILED` : "\nAll passed");
process.exit(failures ? 1 : 0);
