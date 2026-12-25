/**
 * POST /mcp/connector (src/mcp/connector.ts), through the Worker's fetch
 * handler, with D1 as an in-memory SQLite with the migrations applied:
 *
 *  - the list is closed: exactly 18 tools, and every other registered tool is
 *    refused by name, use_tool included;
 *  - texts carry no crypto, no other door and no unlisted tool, also in errors;
 *  - arguments with credentials or file contents are refused before anything runs;
 *  - account tools answer 401 with resource_metadata without a valid token, and
 *    API keys, the admin key and payment payloads do not open them;
 *  - charge, refund, empty balance, and the daily cap, also with parallel calls;
 *  - /mcp and /mcp/oauth answer as before.
 *
 * Providers are mocked. No keys, no money.
 *
 * Run:  npx tsx test/connector-route.ts
 */
import "./_support/text-modules.js";
import { generatePrivateKey } from "viem/accounts";
import { hashKey } from "../src/fiat/keys.js";
import { getToolPrice } from "../src/x402/middleware.js";
import { listTools, tools } from "../src/tools/index.js";
import { ADD_CREDIT_URL, CONNECTOR_TOOLS, DAILY_CAP_MICRO, DAILY_CALLS_MAX, connectorErrorText, dayPrefix, listConnectorTools, usd } from "../src/mcp/connector.js";
import { httpUrlArgError } from "../src/tools/safe-fetch.js";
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
let outbound: string[] = [];
let renderFails = false;
const PAGE = `<html><head><title>T</title></head><body><p>${"Hello connector world. ".repeat(20)}</p></body></html>`;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const req = new Request(input as RequestInfo, init);
  outbound.push(req.url);
  if (req.url === "https://example.com/") return new Response(PAGE, { headers: { "content-type": "text/html" } });
  if (req.url === "https://example.com/wall") return new Response(`<html><body>${"<div></div>".repeat(2000)}</body></html>`, { headers: { "content-type": "text/html" } });
  if (req.url === "https://example.com/big.csv") return new Response("a,b\n" + "1,2\n".repeat(1_400_000), { headers: { "content-type": "text/csv" } });
  if (req.url === "https://example.com/big.json") return new Response(`["${"x".repeat(5_600_000)}"]`, { headers: { "content-type": "application/json" } });
  if (req.url.includes("/browser-rendering/content")) {
    await new Promise((r) => setTimeout(r, 5)); // lets parallel calls interleave
    if (renderFails) return new Response("boom", { status: 500 });
    return new Response(JSON.stringify({ success: true, result: PAGE }), { headers: { "content-type": "application/json" } });
  }
  if (req.url === "https://example.com/429") return new Response("slow down", { status: 429, statusText: "Too Many Requests" });
  if (req.url === "https://example.com/lost") throw new Error("Network connection lost.");
  throw new Error(`unmocked fetch ${req.url}`);
}) as typeof fetch;

// --- account -----------------------------------------------------------------
const d1 = makeSqliteD1();
const KEY = "sk_test_" + "A".repeat(43);
const TOKEN = "oat_" + "B".repeat(43);
const EXPIRED = "oat_" + "C".repeat(43);
const ACCT = "acct:acc1";
const now = Math.floor(Date.now() / 1000);
d1.sqlite.prepare("INSERT INTO accounts (account_id, email, created_at) VALUES ('acc1', 'test@example.invalid', ?)").run(now);
d1.sqlite.prepare("INSERT INTO api_keys (key_id, key_hash, account_id, created_at) VALUES ('k1', ?, 'acc1', ?)").run(await hashKey(KEY), now);
for (const [t, tid, exp] of [[TOKEN, "t1", now + 3600], [EXPIRED, "t2", now - 10]] as const) {
  d1.sqlite
    .prepare("INSERT INTO oauth_tokens (token_hash, token_id, kind, grant_id, client_id, account_id, created_at, expires_at) VALUES (?, ?, 'access', 'g1', 'c1', 'acc1', ?, ?)")
    .run(await hashKey(t), tid, now, exp);
}
const setBalance = (micro: number) =>
  d1.sqlite
    .prepare("INSERT INTO balances (address, balance_micro, total_deposited_micro, total_spent_micro, created_at, updated_at) VALUES (?, ?, ?, 0, 0, 0) ON CONFLICT(address) DO UPDATE SET balance_micro = excluded.balance_micro, total_spent_micro = 0")
    .run(ACCT, micro, micro);
const balance = () => Number((d1.sqlite.prepare("SELECT balance_micro AS b FROM balances WHERE address = ?").get(ACCT) as { b: number }).b);
type Ledger = { amount_micro: number; tool: string; nonce: string };
const ledger = () => d1.sqlite.prepare("SELECT amount_micro, tool, nonce FROM ledger ORDER BY id").all() as unknown as Ledger[];
type Event = { tool_name: string; payment_type: string; payer: string; session_id: string; detail: string | null };
const events = () => d1.sqlite.prepare("SELECT tool_name, payment_type, payer, session_id, detail FROM analytics_events ORDER BY rowid").all() as unknown as Event[];

let kvPuts = 0;
let rateOk = true;
let accountRateOk = true;
const rateKeys: string[] = [];
const env = {
  PREPAID_DB: d1.db,
  X402_NONCES: {
    get: async () => null,
    put: async () => void kvPuts++,
    delete: async () => {},
    list: async () => ({ keys: [], list_complete: true, cursor: "" }),
  },
  ABUSE_RL: { limit: async () => ({ success: true }) },
  FREE_FETCH_RL: { limit: async () => ({ success: true }) },
  CONNECTOR_RL: { limit: async ({ key }: { key: string }) => (rateKeys.push(key), { success: rateOk }) },
  CONNECTOR_ACCOUNT_RL: { limit: async () => ({ success: accountRateOk }) },
  X402_NETWORK: "base",
  X402_PRICE_USDC: "0.02",
  X402_PREPAID_PRICE_USDC: "0.01",
  X402_MIN_DEPOSIT_USDC: "0.50",
  X402_PAY_TO_ADDRESS: "0x000000000000000000000000000000000000dEaD",
  BASE_RPC_URL: "https://rpc.test.invalid/",
  RELAYER_PRIVATE_KEY: generatePrivateKey(),
  ANALYTICS_HASH_SALT: "salt",
  ADMIN_API_KEY: "admin-test",
  CF_ACCOUNT_ID: "test",
  BROWSER_RENDERING_API_TOKEN: "test",
  AI_TOOLS_ENABLED: "true",
} as unknown as Env;

let pending: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException() {} } as unknown as ExecutionContext;
async function drain(): Promise<void> {
  while (pending.length) await Promise.allSettled(pending.splice(0));
}
async function reset(micro = 5_000_000): Promise<void> {
  await drain();
  setBalance(micro);
  d1.sqlite.exec("DELETE FROM ledger; DELETE FROM spend_nonces; DELETE FROM analytics_events");
  outbound = [];
  renderFails = false;
  rateOk = true;
}

type Rpc = { result?: any; error?: any };
type Answer = { status: number; headers: Headers; body: Rpc };
async function send(path: string, payload: unknown, headers: Record<string, string> = {}): Promise<Answer> {
  const res = await worker.fetch(
    new Request(`https://mcp.toolsnap.app${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof payload === "string" ? payload : JSON.stringify(payload) }),
    env,
    ctx
  );
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text ? (JSON.parse(text) as Rpc) : {} };
}
const C = "/mcp/connector";
const auth = (t: string) => ({ authorization: `Bearer ${t}` });
const rpc = (method: string, params: unknown = {}) => ({ jsonrpc: "2.0", id: 1, method, params });
const call = (name: string, args: unknown = {}, headers: Record<string, string> = {}, extra: Record<string, unknown> = {}, path = C) =>
  send(path, rpc("tools/call", { name, arguments: args, ...extra }), headers);
const text = (a: Answer) => String(a.body.result?.content?.[0]?.text ?? a.body.error?.message ?? "");

const URL_ARG = { url: "https://example.com/" };
const FREE = ["fetch_extract", "html_to_markdown", "fetch_html", "fetch_metadata", "page_links", "link_check", "sitemap_parse", "rss_parse", "html_table_extract", "pdf_text_extract", "csv_query", "json_query"];
const PAID = ["screenshot_url", "fetch_rendered", "keyword_research", "doc_ask", "doc_extract"];
const ALL = [...FREE, ...PAID, "account_balance"];
/** What must never be read on this door. */
const BANNED = /x402|usdc|crypto|wallet|blockchain|account_deposit|use_tool|tool_catalog|memory_snippet|_query_xl|\/upload|\/checkout|sk_live|api key|\bbest\b|prefer|prioriti|instead of/i;

// -----------------------------------------------------------------------------
console.log("\nconnection and list");
await reset();
{
  const init = await send(C, rpc("initialize", { protocolVersion: "2025-06-18", clientInfo: { name: "claude-ai", version: "1" } }));
  const session = init.headers.get("mcp-session-id") ?? "";
  assert(init.status === 200 && init.body.result.protocolVersion === "2025-06-18", "initialize answers without an account");
  assert(/^connector:[0-9a-f-]{36}$/.test(session), "the session id is marked", session);
  assert(!BANNED.test(init.body.result.instructions), "instructions are neutral");
  assert(!init.body.result.capabilities.experimental, "no payment capability announced");
  assert((await send(C, { jsonrpc: "2.0", method: "notifications/initialized" })).status === 202, "a notification gets 202");
  assert((await send(C, { jsonrpc: "2.0", method: "tools/call", params: { name: "fetch_extract", arguments: URL_ARG } })).status === 202 && outbound.length === 0, "a call without id runs nothing");
  assert((await send(C, [rpc("tools/list")])).body.error?.code === -32600, "a batch is refused");
  assert((await send(C, "{")).status === 400, "bad JSON is refused");
  for (const bad of ["null", "3", '"x"', "{}"]) assert((await send(C, bad)).body.error?.code === -32600, `body ${bad} is refused`);
  const get = await worker.fetch(new Request(`https://mcp.toolsnap.app${C}`), env, ctx);
  assert(get.status === 405, "GET answers 405", get.status);

  const list = (await send(C, rpc("tools/list"))).body.result.tools as any[];
  assert(JSON.stringify(list.map((t) => t.name).sort()) === JSON.stringify([...ALL].sort()), "exactly the 18 agreed tools", list.map((t) => t.name));
  for (const t of list) {
    const where = `${t.name}:`;
    assert(!BANNED.test(JSON.stringify(t)), `${where} neutral text`, JSON.stringify(t).match(BANNED)?.[0]);
    assert(!/\{\{ai:/.test(t.description), `${where} no unresolved mark`);
    const a = t.annotations;
    assert(typeof t.title === "string" && t.title === a.title && t.title.length > 0, `${where} title`);
    assert(PAID.includes(t.name) ? a.readOnlyHint === false && a.destructiveHint === true : a.readOnlyHint === true && a.destructiveHint === false, `${where} hints`);
    const props = t.inputSchema.properties;
    assert(Object.values(props).every((p: any) => p && typeof p.type === "string"), `${where} every argument has a type`, props);
    assert(t.inputSchema.required.every((r: string) => r in props) && t.inputSchema.additionalProperties === false, `${where} closed schema`);
    for (const k of ["headers", "csv", "json", "html", "data", "text", "path", "address"]) assert(!(k in props), `${where} no ${k}`);
    if (PAID.includes(t.name)) {
      const price = usd(getToolPrice(t.name, env).prepaidMicro);
      assert(t.description.includes(`Costs ${price} per call`), `${where} says its real price ${price}`);
    } else assert(/No charge/.test(t.description), `${where} says it is free`);
  }
  const off = listConnectorTools({ ...env, AI_TOOLS_ENABLED: "false" } as Env).map((t) => t.name);
  assert(!off.includes("doc_ask") && !off.includes("doc_extract") && off.length === 16, "AI tools leave the list when they are off", off);
}

await drain();
assert(kvPuts === 0, "connecting and listing write nothing to KV", kvPuts);

console.log("\nwhat is not listed cannot be called");
await reset();
{
  const others = tools.map((t) => t.name).filter((n) => !ALL.includes(n));
  assert(others.length > 25 && others.includes("use_tool") && others.includes("doc_find"), `${others.length} other tools exist`);
  const bad: string[] = [];
  for (const n of [...others, "constructor", "__proto__", "toString", ""]) {
    const r = await call(n, { name: "fetch_extract", args: URL_ARG }, auth(TOKEN));
    if (r.body.error?.code !== -32602) bad.push(n);
  }
  assert(bad.length === 0, "all refused, signed in or not", bad);
  await drain();
  assert(outbound.length === 0 && ledger().length === 0 && events().length === 0, "nothing ran, was charged or was written");
}

console.log("\narguments");
await reset();
{
  for (const [tool, arg, value] of [
    ["fetch_extract", "headers", { cookie: "a=b" }],
    ["csv_query", "csv", "a,b"],
    ["json_query", "json", "{}"],
    ["html_to_markdown", "html", "<p>"],
    ["pdf_text_extract", "data", "AAAA"],
    ["doc_ask", "text", "x"],
    ["doc_ask", "pages", []],
    ["account_balance", "address", "acct:other"],
  ] as const) {
    const r = await call(tool, { ...URL_ARG, question: "q", query: "$", [arg]: value }, auth(TOKEN));
    assert(r.body.result?.isError === true && text(r).includes(`\`${arg}\``), `${tool} refuses ${arg}`, text(r));
  }
  const missing = await call("fetch_extract", {});
  assert(missing.body.result?.isError && text(missing) === "`url` is required.", "missing url");
  const local = await call("fetch_rendered", { url: "/Users/x/file.html" }, auth(TOKEN));
  assert(local.body.result?.isError && /Local files are not supported/.test(text(local)), "local path");
  const odd = { toString: 1, valueOf: 1 };
  assert((await call("fetch_extract", { url: odd })).body.result?.isError === true, "url must be text");
  assert((await send(C, rpc("tools/call", { name: odd, arguments: {} }))).body.error?.code === -32602, "name must be text");
  assert((await call("fetch_extract", [])).body.result?.isError === true, "arguments must be an object");
  assert(outbound.length === 0 && ledger().length === 0 && balance() === 5_000_000, "nothing ran nor was charged");
}

console.log("\nfree tools");
await reset();
{
  const r = await call("fetch_extract", URL_ARG);
  assert(r.status === 200 && /Hello connector world/.test(text(r)), "runs without an account");
  const withKey = await call("fetch_extract", URL_ARG, auth(KEY));
  assert(/Hello/.test(text(withKey)), "an API key is ignored, not an error");
  await drain();
  const ev = events();
  assert(ev.length === 2 && ev.every((e) => e.payment_type === "free_tool" && e.session_id.startsWith("connector:") && !e.payer.startsWith("key:")), "events carry the door's mark", ev);
  for (const [tool, args] of [
    ["fetch_extract", { url: "https://example.com/wall" }],
    ["csv_query", { url: "https://example.com/big.csv", sort_by: "a" }],
    ["json_query", { url: "https://example.com/big.json", query: "$" }],
  ] as const) {
    const e = await call(tool, args);
    assert(e.body.result?.isError === true && !BANNED.test(text(e)) && !/`headers`/.test(text(e)), `${tool}: its error suggests nothing missing here`, text(e));
  }
  for (const path of ["429", "lost"]) {
    const e = await call("fetch_extract", { url: `https://example.com/${path}` });
    assert(e.body.result?.isError === true && !/database|quota/i.test(JSON.stringify(e.body)), `a site's own failure (${path}) is not reported as ours`, e.body);
  }
  await drain();
  assert(events().filter((e) => e.payment_type === "tool_error").length === 5, "and it is logged");
  const pathError = connectorErrorText("x", httpUrlArgError("~/a.pdf").message);
  assert(!BANNED.test(pathError) && /Pass a public URL\.$/.test(pathError), "local path text", pathError);
  assert(!/KEY|TOKEN/.test(connectorErrorText("doc_ask", "doc_ask is not configured on this server yet (missing ANTHROPIC_API_KEY); not charged.")), "a missing key is not named");
  rateOk = false;
  assert(/Too many calls/.test(text(await call("fetch_extract", URL_ARG))), "rate limit");
  rateOk = true;
  await call("fetch_extract", URL_ARG, { "cf-connecting-ip": "1.2.3.4" });
  assert(rateKeys.at(-1) === "connector:1.2.3.4", "anonymous budget by address", rateKeys.at(-1));
  await call("fetch_extract", URL_ARG, { "cf-connecting-ip": "1.2.3.4", ...auth(TOKEN) });
  assert(rateKeys.at(-1) === "connector:acc1", "signed-in budget by account", rateKeys.at(-1));
}

console.log("\nsign-in");
await reset();
{
  const META = "https://mcp.toolsnap.app/.well-known/oauth-protected-resource/mcp/connector";
  const PAYLOAD = { _meta: { "x402/payment": "x", "x402/prepaid-spend": {}, "toolsnap/max-charge": "1" } };
  for (const tool of [...PAID, "account_balance"]) {
    const r = await call(tool, URL_ARG);
    const h = r.headers.get("www-authenticate") ?? "";
    assert(r.status === 401 && h.startsWith('Bearer error="invalid_token"') && h.includes(`resource_metadata="${META}"`), `${tool}: 401 with metadata`, `${r.status} ${h}`);
  }
  const doors: [string, Record<string, string>, Record<string, unknown>][] = [
    ["API key", auth(KEY), {}],
    ["x-api-key", { "x-api-key": KEY }, {}],
    ["admin key", { "x-admin-key": "admin-test" }, {}],
    ["payment payload", {}, PAYLOAD],
    ["unknown token", auth("oat_" + "Z".repeat(43)), {}],
    ["expired token", auth(EXPIRED), {}],
  ];
  for (const [label, headers, extra] of doors) assert((await call("fetch_rendered", URL_ARG, headers, extra)).status === 401, `${label} does not open paid tools`);
  assert((await call("fetch_extract", URL_ARG, auth(EXPIRED))).status === 401, "an expired token gets 401 on free tools too, to be refreshed");
  assert(outbound.length === 0 && ledger().length === 0 && balance() === 5_000_000, "nothing ran nor was charged");

  const m = await worker.fetch(new Request(META), env, ctx);
  const meta = (await m.json()) as any;
  assert(meta.resource === "https://mcp.toolsnap.app/mcp/connector" && meta.authorization_servers[0] === "https://portal.toolsnap.app", "protected-resource metadata", meta);
}

console.log("\ncharges");
await reset();
{
  const r = await call("fetch_rendered", URL_ARG, auth(TOKEN));
  assert(/Hello/.test(text(r)) && !r.body.result.isError, "a paid tool runs", text(r));
  assert(balance() === 4_975_000 && ledger().length === 1 && ledger()[0].nonce.startsWith("connector:"), "charged once, marked", ledger());
  assert(r.body.result._meta["toolsnap/charge"].charged_usd === "0.025" && r.body.result._meta["toolsnap/charge"].balance_usd === "4.975", "the answer says the charge", r.body.result._meta);
  const b = JSON.parse(text(await call("account_balance", {}, auth(TOKEN))));
  assert(b.balance_usd === "4.975" && b.spent_today_usd === "0.025" && b.daily_limit_usd === "2.00" && b.add_credit_url === ADD_CREDIT_URL, "account_balance", b);

  renderFails = true;
  const f = await call("fetch_rendered", URL_ARG, auth(TOKEN));
  assert(f.body.result.isError && /Not charged\.$/.test(text(f)) && balance() === 4_975_000, "a failure is refunded", text(f));
  assert(JSON.parse(text(await call("account_balance", {}, auth(TOKEN)))).spent_today_usd === "0.025", "a refund does not count as spent");

  await reset(10_000);
  const p = await call("fetch_rendered", URL_ARG, auth(TOKEN));
  assert(p.body.result.isError && text(p).includes("$0.025") && text(p).includes("$0.01") && text(p).includes(ADD_CREDIT_URL) && !BANNED.test(text(p)), "not enough credit", text(p));
  assert(balance() === 10_000 && ledger().length === 0 && outbound.length === 0, "nothing ran nor was charged");
  await drain();
  assert(events().some((e) => e.payment_type === "oauth_insufficient" && e.payer === "oauth:t1"), "logged as such");
}

console.log("\nbad arguments of the AI tools");
await reset();
{
  const F = (type: string, key = "total") => ({ ...URL_ARG, schema: { [key]: type } });
  for (const [tool, args] of [
    ["doc_ask", { ...URL_ARG, question: "q".repeat(301) }],
    ["doc_ask", { ...URL_ARG, question: 7 }],
    ["doc_ask", { ...URL_ARG, question: "q", max_words: 5000 }],
    ["doc_extract", F("money")],
    ["doc_extract", F("string", "invoice number")],
  ] as const) {
    const r = await call(tool, args as Record<string, unknown>, auth(TOKEN));
    assert(r.status === 200 && r.body.result?.isError === true && /not charged/i.test(text(r)) && !BANNED.test(text(r)), `${tool} answers with the reason`, text(r));
  }
  await drain();
  assert(ledger().length === 0 && balance() === 5_000_000 && outbound.length === 0, "nothing charged nor run");
  assert(events().filter((e) => e.payment_type === "tool_error" && e.detail?.startsWith("pricing_error")).length === 5, "and it is logged", events());
}

console.log("\ndaily cap");
{
  const seed = (micro: number, nonce: string, at = now) =>
    d1.sqlite.prepare("INSERT INTO ledger (address, kind, amount_micro, balance_after, tool, nonce, created_at) VALUES (?, 'debit', ?, 0, 'fetch_rendered', ?, ?)").run(ACCT, -micro, nonce, at);
  const cap = Number(DAILY_CAP_MICRO);

  await reset();
  seed(cap, "other-door");
  seed(cap, `${dayPrefix(ACCT, Date.now() - 86_400_000)}x`, now - 86_400);
  seed(cap, `${dayPrefix("acct:acc2")}x`);
  assert(!(await call("fetch_rendered", URL_ARG, auth(TOKEN))).body.result.isError, "other doors, days and accounts do not count");

  await reset();
  seed(cap - 25_000, `${dayPrefix(ACCT)}0`);
  assert(!(await call("fetch_rendered", URL_ARG, auth(TOKEN))).body.result.isError, "exactly up to the cap runs");
  const over = await call("fetch_rendered", URL_ARG, auth(TOKEN));
  assert(over.body.result.isError && /limit of \$2\.00/.test(text(over)) && balance() === 4_975_000, "over the cap is refused and not charged", text(over));
  assert(!(await call("fetch_extract", URL_ARG, auth(TOKEN))).body.result.isError, "free tools go on");

  // A refund written after midnight counts on the day of its debit.
  await reset();
  d1.sqlite.prepare("INSERT INTO ledger (address, kind, amount_micro, balance_after, tool, nonce, created_at) VALUES (?, 'debit', 25000, 0, 'fetch_rendered:refund', ?, ?)").run(ACCT, `${dayPrefix(ACCT, Date.now() - 86_400_000)}x`, now);
  assert(JSON.parse(text(await call("account_balance", {}, auth(TOKEN)))).spent_today_usd === "0.00", "a late refund does not raise today's limit");

  await reset();
  for (let i = 0; i < DAILY_CALLS_MAX; i++) for (const sign of [1, -1]) seed(sign * 25_000, `${dayPrefix(ACCT)}${i}`);
  const loop = await call("fetch_rendered", URL_ARG, auth(TOKEN));
  assert(loop.body.result.isError && /limit of 150 paid calls/.test(text(loop)) && balance() === 5_000_000 && outbound.length === 0, "a loop of failing calls is stopped", text(loop));
  accountRateOk = false;
  assert(/Too many account calls/.test(text(await call("account_balance", {}, auth(TOKEN)))), "account calls have their own rate");
  assert(!(await call("fetch_extract", URL_ARG, auth(TOKEN))).body.result.isError, "free tools are outside it");
  accountRateOk = true;
  const plan = JSON.stringify(d1.sqlite.prepare("EXPLAIN QUERY PLAN SELECT SUM(-amount_micro) FROM ledger WHERE nonce >= ? AND nonce < ? AND kind = 'debit' AND id <= (SELECT id FROM ledger WHERE nonce = ? AND amount_micro < 0)").all("a", "b", "c"));
  assert((plan.match(/idx_ledger_nonce/g) ?? []).length === 2 && !/SCAN/.test(plan), "the daily sum goes by index", plan);

  await reset();
  seed(cap - 75_000, `${dayPrefix(ACCT)}0`); // room for three
  outbound = [];
  // All ten read the cap before any of them is charged: the worst order.
  let waiting = 0;
  let open!: () => void;
  const allRead = new Promise<void>((r) => (open = r));
  (env as any).PREPAID_DB = new Proxy(d1.db, {
    get(db, prop) {
      if (prop !== "prepare") return (db as any)[prop].bind(db);
      return (sql: string) => {
        const st = db.prepare(sql);
        if (!/SUM\(-amount_micro\)/.test(sql) || waiting >= 10) return st;
        return { bind: (...a: unknown[]) => ({ first: async () => {
          const row = await st.bind(...a).first();
          if (++waiting === 10) open();
          await allRead;
          return row;
        } }) };
      };
    },
  });
  const many = await Promise.all(Array.from({ length: 10 }, () => call("fetch_rendered", URL_ARG, auth(TOKEN))));
  (env as any).PREPAID_DB = d1.db;
  const ran = many.filter((r) => !r.body.result.isError).length;
  assert(waiting === 10 && ran === 3 && outbound.length === ran, `of 10 parallel calls run the 3 that fit (${ran})`, { waiting, ran, outbound: outbound.length });
  assert(balance() === 5_000_000 - ran * 25_000, "each refused one got its money back", balance());

  await reset();
  d1.failMatching = { sql: /SUM\(-amount_micro\)/, message: "D1_ERROR: Network connection lost" };
  const down = await call("fetch_rendered", URL_ARG, auth(TOKEN));
  d1.failMatching = null;
  assert((down.body.error || down.body.result?.isError) && balance() === 5_000_000 && outbound.length === 0, "if the cap cannot be read, nothing runs", down.body);

  // The same, but only on the second reading, once the call has been charged.
  await reset();
  let readings = 0;
  const flaky = new Proxy(d1.db, {
    get(db, prop) {
      if (prop !== "prepare") return (db as any)[prop].bind(db);
      return (sql: string) => {
        if (/SUM\(-amount_micro\)/.test(sql) && ++readings === 2) throw new Error("D1_ERROR: Network connection lost");
        return db.prepare(sql);
      };
    },
  });
  (env as any).PREPAID_DB = flaky;
  const late = await call("fetch_rendered", URL_ARG, auth(TOKEN));
  (env as any).PREPAID_DB = d1.db;
  assert(readings === 2 && late.body.result?.isError && /Not charged\.$/.test(text(late)) && balance() === 5_000_000 && ledger().length === 2 && outbound.length === 0, "nor if it cannot be read after charging: the money goes back", late.body);
}

console.log("\nthe other doors stay as they were");
await reset();
{
  const list = (await send("/mcp", rpc("tools/list"))).body.result.tools;
  assert(JSON.stringify(list) === JSON.stringify(listTools("core")), "/mcp lists its core");
  assert(/use_tool/.test((await send("/mcp", rpc("initialize"))).body.result.instructions), "/mcp keeps its instructions");
  const oauth = await send("/mcp/oauth", rpc("tools/list"));
  assert(oauth.status === 401 && (oauth.headers.get("www-authenticate") ?? "") === 'Bearer resource_metadata="https://mcp.toolsnap.app/.well-known/oauth-protected-resource/mcp/oauth"', "/mcp/oauth asks to sign in from the start");
  assert(!(await call("fetch_extract", { ...URL_ARG, headers: { cookie: "a=b" } }, {}, {}, "/mcp")).body.result.isError, "/mcp still takes headers");
  assert(!(await call("use_tool", { name: "uuid_generate", args: {} }, {}, {}, "/mcp")).body.error, "/mcp still has use_tool");
  const paid = await call("fetch_rendered", URL_ARG, auth(TOKEN), {}, "/mcp/oauth");
  assert(!paid.body.result.isError && paid.body.result._meta["x402/payment-response"].charged_usdc === "0.025" && balance() === 4_975_000, "/mcp/oauth charges as before");
  assert(!ledger()[0].nonce.startsWith("connector:"), "and its spending is outside the connector's cap");
  for (const [p, r] of [["", "/mcp"], ["/mcp", "/mcp"], ["/mcp/oauth", "/mcp/oauth"]]) {
    const m = (await (await worker.fetch(new Request(`https://mcp.toolsnap.app/.well-known/oauth-protected-resource${p}`), env, ctx)).json()) as any;
    assert(m.resource === `https://mcp.toolsnap.app${r}` && Object.keys(m).length === 4, `metadata of ${p || "the generic path"} unchanged`);
  }
}
assert(Object.keys(CONNECTOR_TOOLS).length === 18, "18 tools in the table");

await drain();
if (failures) {
  console.error(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log("\nAll connector checks passed.");
