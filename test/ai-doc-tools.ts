/**
 * Fase 4 — the paid AI document tools (doc_find, doc_ask, doc_extract):
 * charging on the three rails, the AI_TOOLS_ENABLED switch, price before any
 * provider call, the 90,000-token cap, the 40-subrequest ceiling, and the
 * "not in the document" path that never calls the model.
 *
 * Everything runs through the real dispatch() gate (and the real HTTP x402
 * door / REST route for the switch), with real EIP-712 signatures and the real
 * debit/refund code against an in-memory D1. Only the network is mocked
 * (global fetch): the document URL, TypeSafe (Jev), Anthropic, the Base RPC
 * and the CDP facilitator. No keys, no money.
 *
 * Run:  npx tsx test/ai-doc-tools.ts
 */
import { generateKeyPairSync, webcrypto } from "node:crypto";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { getAddress, type Address, type Hex } from "viem";
import { dispatch } from "../src/mcp/server.js";
import { handleX402HttpTool } from "../src/x402/http-door.js";
import { handleRestTool, REST_ALLOWED } from "../src/rest-tools.js";
import { callTool, listTools } from "../src/tools/index.js";
import { getToolPrice, DYNAMIC_PRICERS, requiresPayment, USDC_ADDRESS, USDC_EIP712_NAME, USDC_EIP712_VERSION } from "../src/x402/middleware.js";
import { hashKey } from "../src/fiat/keys.js";
import { priceFromCogsMicro } from "../src/fal/pricing.js";
import { MAX_SUBREQUESTS } from "../src/ai/config.js";
import { docAskCogsUsd, docExtractCogsUsd, docFindCogsUsd } from "../src/ai/pricing.js";
import type { Env } from "../src/index.js";

let failures = 0;
function assert(cond: boolean, msg: string): void {
  if (cond) console.log(`  OK   ${msg}`);
  else {
    console.error(`  FAIL ${msg}`);
    failures++;
  }
}

// ---------------------------------------------------------------------------
// Network mock
// ---------------------------------------------------------------------------
const PAY_TO: Address = "0xd5F96b537A05f196091502bCde038C572f88efba";
const RPC_URL = "https://rpc.test.invalid/";
const CDP = "https://api.cdp.coinbase.com/platform/v2/x402";
const DOC_URL = "https://docs.example.com/terms.txt";
const JEV = "https://api.typesafe.ai/v1/systemone";
const MSGS = "https://api.anthropic.com/v1/messages";
const COUNT = "https://api.anthropic.com/v1/messages/count_tokens";

// A public-style document, invented for the test: 12 pseudo-pages, one about refunds.
const FILLER = (i: number) =>
  `Section ${i}. This part describes general obligations of the parties, delivery schedules and the governing law. `.repeat(26);
const DOC_TEXT = Array.from({ length: 12 }, (_, i) =>
  i === 7 ? `Refund policy. A customer may request a refund within 30 days of purchase. Refunds are paid to the original payment method within 10 business days. ${FILLER(i).slice(0, 2500)}` : FILLER(i)
).join("\n\n");

type Mode = {
  jev: "relevant" | "none" | "429" | "500";
  claude: "ok" | "extract" | "refusal" | "500" | "max_tokens";
  count: number;
};
let mode: Mode = { jev: "relevant", claude: "ok", count: 1000 };
const calls: { url: string; body: any; at: number }[] = [];
let tick = 0;
const order: string[] = [];

function rpcResult(method: string): unknown {
  switch (method) {
    case "eth_call": return "0x" + (10n ** 12n).toString(16).padStart(64, "0");
    case "eth_chainId": return "0x2105";
    default: throw new Error(`unmocked RPC ${method}`);
  }
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const req = new Request(input as RequestInfo, init);
  const url = req.url;
  const text = req.method === "GET" ? "" : await req.text();
  const body = text ? JSON.parse(text) : null;
  calls.push({ url, body, at: tick++ });
  order.push(url);

  if (url === RPC_URL) {
    const one = (m: { id: number; method: string }) => ({ jsonrpc: "2.0", id: m.id, result: rpcResult(m.method) });
    return json(Array.isArray(body) ? body.map(one) : one(body));
  }
  if (url === `${CDP}/verify`) return json({ isValid: true, payer: "0xabc" });
  if (url === `${CDP}/settle`) return json({ success: true, transaction: "0x" + "aa".repeat(32), network: "eip155:8453" });
  if (url === DOC_URL) return new Response(DOC_TEXT, { headers: { "content-type": "text/plain" } });
  if (url === JEV) {
    if (mode.jev === "429") return json({ error: "rate" }, 429);
    if (mode.jev === "500") return json({ error: "boom" }, 500);
    const relevant = mode.jev === "relevant" && /refund/i.test(body.state);
    return json({ answers: { relevant: { noul: relevant ? 0.96 : 0.04 } }, usage: { input_tokens: 800 }, model: "jev-1.16.0" });
  }
  if (url === COUNT) return json({ input_tokens: mode.count });
  if (url === MSGS) {
    if (mode.claude === "500") return json({ type: "error", error: { type: "api_error", message: "secret prompt echo" } }, 500);
    const base = { id: "msg_1", type: "message", role: "assistant", model: "claude-haiku-5-5", usage: { input_tokens: 4000, output_tokens: 120 } };
    if (mode.claude === "refusal") return json({ ...base, stop_reason: "refusal", content: [] });
    if (mode.claude === "max_tokens") return json({ ...base, stop_reason: "max_tokens", content: [{ type: "text", text: "cut" }] });
    if (mode.claude === "extract") {
      return json({ ...base, stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify({ values: { refund_days: 30, method: null }, pages: { refund_days: 8, method: null } }) }] });
    }
    return json({
      ...base,
      stop_reason: "end_turn",
      content: [
        { type: "text", text: "Within 30 days of purchase", citations: [{ type: "char_location", cited_text: "A customer may request a refund within 30 days of purchase.", document_index: 0, document_title: "page 8", start_char_index: 15, end_char_index: 74 }] },
        { type: "text", text: "." },
      ],
    });
  }
  throw new Error(`unmocked fetch ${url}`);
}) as typeof fetch;

const providerCalls = () => calls.filter((c) => c.url === JEV || c.url === MSGS || c.url === COUNT);
const modelCalls = () => calls.filter((c) => c.url === MSGS);
const outbound = () => calls.filter((c) => c.url !== RPC_URL && !c.url.startsWith(CDP));
const settles = () => calls.filter((c) => c.url === `${CDP}/settle`);
function reset(m: Partial<Mode> = {}) {
  calls.length = 0;
  order.length = 0;
  mode = { jev: "relevant", claude: "ok", count: 1000, ...m };
}

// ---------------------------------------------------------------------------
// In-memory D1: api_keys, balances, spend_nonces, ledger, analytics
// ---------------------------------------------------------------------------
const API_KEY = "sk_test_" + "A".repeat(32);
const API_KEY_HASH = await hashKey(API_KEY);
const balances = new Map<string, number>();
const spendNonces = new Set<string>();
const ledger: { kind: string; amount: number; tool: string }[] = [];

const fakeDb = {
  prepare(sql: string) {
    return {
      bind(...args: unknown[]) {
        return {
          async first() {
            if (sql.startsWith("SELECT key_id, account_id FROM api_keys")) return args[0] === API_KEY_HASH ? { key_id: "k1", account_id: "acc1" } : null;
            if (sql.startsWith("SELECT balance_micro FROM balances")) {
              const b = balances.get(String(args[0]));
              return b === undefined ? null : { balance_micro: b };
            }
            if (sql.startsWith("SELECT 1 FROM spend_nonces")) return spendNonces.has(String(args[0])) ? { 1: 1 } : null;
            return null;
          },
          async run() {
            if (sql.startsWith("UPDATE balances SET balance_micro = balance_micro - ?")) {
              const [price, , , addr, min] = args as [number, number, number, string, number];
              const b = balances.get(addr) ?? 0;
              if (b < min) return { meta: { changes: 0 } };
              balances.set(addr, b - price);
              return { meta: { changes: 1 } };
            }
            if (sql.startsWith("UPDATE balances SET balance_micro = balance_micro + ?")) {
              const [price, , , addr] = args as [number, number, number, string];
              balances.set(addr, (balances.get(addr) ?? 0) + price);
              return { meta: { changes: 1 } };
            }
            if (sql.startsWith("INSERT INTO spend_nonces")) {
              spendNonces.add(String(args[0]));
              return { meta: { changes: 1 } };
            }
            if (sql.startsWith("INSERT INTO ledger")) {
              ledger.push({ kind: sql.includes("'debit'") ? "debit" : "other", amount: Number(args[1]), tool: String(args[sql.includes("tool") ? 3 : 0]) });
            }
            return { meta: { changes: 1 } };
          },
        };
      },
    };
  },
};

// ---------------------------------------------------------------------------
// Env
// ---------------------------------------------------------------------------
const { privateKey: edPriv } = generateKeyPairSync("ed25519");
const jwk = edPriv.export({ format: "jwk" }) as { d: string; x: string };
const CDP_SECRET = Buffer.concat([Buffer.from(jwk.d, "base64url"), Buffer.from(jwk.x, "base64url")]).toString("base64");
const kv = new Map<string, string>();

function makeEnv(over: Partial<Record<string, unknown>> = {}): Env {
  return {
    X402_PAY_TO_ADDRESS: PAY_TO,
    X402_NETWORK: "base",
    X402_PRICE_USDC: "0.02",
    X402_PREPAID_PRICE_USDC: "0.01",
    X402_MIN_DEPOSIT_USDC: "0.50",
    BASE_RPC_URL: RPC_URL,
    RELAYER_PRIVATE_KEY: generatePrivateKey(),
    ANALYTICS_HASH_SALT: "salt",
    X402_SETTLER: "cdp",
    CDP_API_KEY_ID: "00000000-1111-2222-3333-444444444444",
    CDP_API_KEY_SECRET: CDP_SECRET,
    AI_TOOLS_ENABLED: "true",
    ANTHROPIC_API_KEY: "test-anthropic",
    TYPESAFE_API_KEY: "test-typesafe",
    REST_API_TOKEN: "rest-token",
    X402_NONCES: {
      get: async (k: string) => kv.get(k) ?? null,
      put: async (k: string, v: string) => void kv.set(k, v),
      delete: async (k: string) => void kv.delete(k),
      list: async () => ({ keys: [], list_complete: true, cursor: "" }),
    },
    ABUSE_RL: { limit: async () => ({ success: true }) },
    FREE_FETCH_RL: { limit: async () => ({ success: true }) },
    PREPAID_DB: fakeDb,
    ...over,
  } as unknown as Env;
}
const ctx = { waitUntil: (_p: Promise<unknown>) => {}, passThroughOnException() {} } as unknown as ExecutionContext;

async function rpc(env: Env, method: string, params: Record<string, unknown>, opts: { apiKey?: string; session?: string } = {}) {
  return (await dispatch({ jsonrpc: "2.0", id: 1, method, params }, env, false, ctx, "test", opts.session ?? "", false, opts.apiKey ?? null, null, "127.0.0.1")) as Record<string, any>;
}
const text = (r: Record<string, any>) => String(r.result?.content?.[0]?.text ?? r.error?.message ?? "");

// --- payment payloads -------------------------------------------------------
const wallet = privateKeyToAccount(generatePrivateKey());
const nonce32 = () => ("0x" + Buffer.from(webcrypto.getRandomValues(new Uint8Array(32))).toString("hex")) as Hex;

async function prepaidProof(tool: string, maxAmount: bigint) {
  const authorization = { address: wallet.address, tool, maxAmount, nonce: nonce32(), validBefore: BigInt(Math.floor(Date.now() / 1000) + 120) };
  const signature = await wallet.signTypedData({
    domain: { name: "ToolSnap Prepaid", version: "1", chainId: 8453 },
    types: {
      SpendAuthorization: [
        { name: "address", type: "address" }, { name: "tool", type: "string" }, { name: "maxAmount", type: "uint256" },
        { name: "nonce", type: "bytes32" }, { name: "validBefore", type: "uint256" },
      ],
    },
    primaryType: "SpendAuthorization",
    message: authorization,
  });
  return { authorization: Object.fromEntries(Object.entries(authorization).map(([k, v]) => [k, String(v)])), signature };
}

async function x402Payload(value: bigint) {
  const account = privateKeyToAccount(generatePrivateKey());
  const now = Math.floor(Date.now() / 1000);
  const authorization = { from: account.address, to: getAddress(PAY_TO), value, validAfter: BigInt(now - 60), validBefore: BigInt(now + 300), nonce: nonce32() };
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
    accepted: { scheme: "exact", network: "eip155:8453", amount: value.toString(), asset: USDC_ADDRESS, payTo: PAY_TO, maxTimeoutSeconds: 300, extra: { name: USDC_EIP712_NAME, version: USDC_EIP712_VERSION } },
    payload: { signature, authorization: Object.fromEntries(Object.entries(authorization).map(([k, v]) => [k, String(v)])) },
  };
}

type Rail = "api_key" | "prepaid" | "x402";
const ACCT = "acct:acc1";
const WALLET = wallet.address.toLowerCase();
const START = 1_000_000; // $1.00 in micro-USDC

/** Runs one paid call on a rail and says whether it was charged. */
async function paid(rail: Rail, tool: string, args: Record<string, unknown>, env = makeEnv()) {
  balances.set(ACCT, START);
  balances.set(WALLET, START);
  const price = (() => {
    try {
      return getToolPrice(tool, env, args);
    } catch {
      return getToolPrice(tool, env);
    }
  })();
  let r: Record<string, any>;
  if (rail === "api_key") {
    r = await rpc(env, "tools/call", { name: tool, arguments: args }, { apiKey: API_KEY });
  } else if (rail === "prepaid") {
    r = await rpc(env, "tools/call", { name: tool, arguments: args, _meta: { "x402/prepaid-spend": await prepaidProof(tool, price.prepaidMicro) } });
  } else {
    r = await rpc(env, "tools/call", { name: tool, arguments: args, _meta: { "x402/payment": await x402Payload(price.payPerCallMicro) } });
  }
  const charged =
    rail === "api_key" ? balances.get(ACCT)! < START : rail === "prepaid" ? balances.get(WALLET)! < START : settles().length > 0;
  const chargedMicro = rail === "api_key" ? START - balances.get(ACCT)! : rail === "prepaid" ? START - balances.get(WALLET)! : null;
  return { r, charged, chargedMicro, price, isError: r.result?.isError === true || !!r.error };
}

const ASK = { url: DOC_URL, question: "How many days does a customer have to ask for a refund?" };
const FIND = { url: DOC_URL, about: "refund deadline" };
const EXTRACT = { url: DOC_URL, schema: { refund_days: "number", method: "string?" } };

// ===========================================================================
console.log("Price: formula, before any provider call, three input sizes");
// ===========================================================================
{
  const env = makeEnv();
  const formula = (cogsUsd: number) => priceFromCogsMicro(BigInt(Math.ceil(cogsUsd * 1e6)));
  const sizes = [1_000, 40_000, 1_500_000];
  for (const n of sizes) {
    const t = "word ".repeat(n / 5);
    for (const [tool, args, cogs] of [
      ["doc_find", { text: t, about: "refund" }, docFindCogsUsd],
      ["doc_ask", { text: t, question: "refund?" }, docAskCogsUsd],
      ["doc_extract", { text: t, schema: { a: "string" } }, docExtractCogsUsd],
    ] as const) {
      const p = getToolPrice(tool, env, args as Record<string, unknown>);
      const f = formula(cogs(args as Record<string, unknown>));
      assert(p.payPerCallMicro === f.payPerCallMicro && p.prepaidMicro === f.prepaidMicro, `${tool} @ ${n} chars: ${p.payPerCallStr}/${p.prepaidStr} = max(2×COGS, 0.02), 75 % prepaid`);
    }
  }
  const worst = getToolPrice("doc_extract", env, EXTRACT);
  assert(worst.payPerCallMicro === 20_000n && worst.prepaidMicro === 15_000n, `worst case (URL, 90k-token cap) stays at the floor: $${worst.payPerCallStr} / $${worst.prepaidStr}`);
  assert(getToolPrice("doc_ask", env).payPerCallMicro === 20_000n, "representative quote (no args) is the floor");

  // Order: the pricer runs before the first outbound provider request.
  reset();
  const original = DYNAMIC_PRICERS.doc_ask;
  DYNAMIC_PRICERS.doc_ask = (a) => {
    order.push("PRICED");
    return original(a);
  };
  await paid("api_key", "doc_ask", ASK);
  DYNAMIC_PRICERS.doc_ask = original;
  const priced = order.indexOf("PRICED");
  const firstProvider = order.findIndex((u) => u === DOC_URL || u === JEV || u === MSGS || u === COUNT);
  assert(priced >= 0 && firstProvider > priced, `price computed before any provider/document request (priced at ${priced}, first provider call at ${firstProvider})`);
}

// ===========================================================================
console.log("Charging on the three rails");
// ===========================================================================
for (const rail of ["api_key", "prepaid", "x402"] as Rail[]) {
  console.log(` rail: ${rail}`);

  reset();
  let o = await paid(rail, "doc_ask", ASK);
  let out = JSON.parse(text(o.r) || "{}");
  assert(!o.isError && o.charged && out.found === true && out.sources?.[0]?.page === 8, `${rail}: doc_ask success is charged, answer cites page 8`);
  if (o.chargedMicro !== null) assert(o.chargedMicro === Number(o.price.prepaidMicro), `${rail}: charged exactly the prepaid price (${o.chargedMicro} micro)`);

  reset({ jev: "none" });
  o = await paid(rail, "doc_ask", ASK);
  out = JSON.parse(text(o.r) || "{}");
  assert(!o.isError && o.charged && out.found === false && modelCalls().length === 0, `${rail}: "not in the document" is charged and Haiku is never called`);
  assert(Array.isArray(out.closest_pages) && out.closest_pages.length > 0, `${rail}: not-found answer lists the closest pages`);

  reset({ claude: "500" });
  o = await paid(rail, "doc_ask", ASK);
  assert(o.isError && !o.charged, `${rail}: provider error (Anthropic 500) is not charged`);
  assert(!text(o.r).includes("secret prompt echo"), `${rail}: provider error text is not echoed`);

  reset({ claude: "refusal" });
  o = await paid(rail, "doc_ask", ASK);
  assert(o.isError && !o.charged, `${rail}: model refusal is not charged`);

  reset({ claude: "max_tokens" });
  o = await paid(rail, "doc_ask", ASK);
  assert(o.isError && !o.charged, `${rail}: answer cut by max_tokens is not charged`);

  reset({ jev: "500" });
  o = await paid(rail, "doc_find", FIND);
  assert(o.isError && !o.charged, `${rail}: Jev down is not charged`);

  reset();
  o = await paid(rail, "doc_ask", { ...ASK, text: "both inputs" });
  assert(o.isError && !o.charged && providerCalls().length === 0, `${rail}: invalid input (url and text) is not charged and calls no provider`);

  reset({ claude: "extract", count: 90_001 });
  o = await paid(rail, "doc_extract", { text: "x".repeat(200_000), schema: { a: "string" } });
  assert(o.isError && !o.charged && modelCalls().length === 0 && /too large/i.test(text(o.r)), `${rail}: 90,001 input tokens -> error, no model call, not charged`);

  reset({ claude: "extract", count: 89_999 });
  o = await paid(rail, "doc_extract", { text: "x".repeat(200_000), schema: { a: "string" } });
  assert(!o.isError && o.charged && modelCalls().length === 1, `${rail}: 89,999 input tokens -> runs and is charged`);

  reset();
  o = await paid(rail, "doc_ask", ASK, makeEnv({ ANTHROPIC_API_KEY: undefined }));
  assert(o.isError && !o.charged && /not configured/.test(text(o.r)), `${rail}: switch on without ANTHROPIC_API_KEY -> clear error, not charged`);

  reset();
  o = await paid(rail, "doc_find", FIND, makeEnv({ TYPESAFE_API_KEY: undefined }));
  assert(o.isError && !o.charged && /TYPESAFE_API_KEY/.test(text(o.r)), `${rail}: switch on without TYPESAFE_API_KEY -> clear error, not charged`);
}

// ===========================================================================
console.log("Tool outputs");
// ===========================================================================
{
  reset();
  const f = await paid("api_key", "doc_find", FIND);
  const out = JSON.parse(text(f.r));
  assert(out.results?.[0]?.page === 8 && out.results[0].relevant === true && out.looked_at?.judged > 0, "doc_find ranks the refund page first and says how many passages it judged");
  assert(out.results.every((r: any) => typeof r.snippet === "string" && r.snippet.length <= 240), "doc_find returns a short snippet (<= 240 chars), not the page");

  reset({ claude: "extract" });
  const e = await paid("api_key", "doc_extract", EXTRACT);
  const ex = JSON.parse(text(e.r));
  assert(ex.fields?.refund_days === 30 && ex.pages?.refund_days === 8 && ex.fields?.method === null && !ex.missing, "doc_extract returns values, their page, null for an absent optional field");
  const sent = modelCalls()[0]?.body;
  const schema = sent?.output_config?.format?.schema;
  assert(sent?.model === "claude-haiku-5-5" && sent?.output_config?.effort === "low" && schema?.additionalProperties === false, "doc_extract sends Haiku 5.5, effort low, a closed JSON Schema");
  assert(countTokensSkipped(), "small documents skip count_tokens (no extra subrequest)");

  reset();
  await paid("api_key", "doc_ask", ASK);
  const askBody = modelCalls()[0]?.body;
  const docs = (askBody?.messages?.[0]?.content ?? []).filter((b: any) => b.type === "document");
  assert(docs.length >= 1 && docs.length <= 5 && docs.every((d: any) => d.citations?.enabled === true), `doc_ask sends only the chosen passages (${docs.length}) with citations on`);
}
function countTokensSkipped() {
  return calls.filter((c) => c.url === COUNT).length === 0;
}

// ===========================================================================
console.log("Subrequest ceiling");
// ===========================================================================
{
  for (const [label, m, tool, args] of [
    // A topic every page matches, so BM25 hands Jev the full 20 candidates.
    ["Jev always 429 (every call retried)", { jev: "429" }, "doc_ask", { url: DOC_URL, question: "parties delivery schedules governing law refund" }],
    ["Jev always 500 on doc_find", { jev: "500" }, "doc_find", { url: DOC_URL, about: "parties delivery schedules governing law" }],
    ["20 candidates judged, Haiku reads 5", { jev: "relevant" }, "doc_ask", { url: DOC_URL, question: "parties delivery schedules governing law refund" }],
    ["20 candidates judged, Haiku 500 (SDK retry counted)", { jev: "relevant", claude: "500" }, "doc_ask", { url: DOC_URL, question: "parties delivery schedules governing law refund" }],
    ["extract over the bound (count_tokens + messages)", { claude: "extract", count: 50_000 }, "doc_extract", { url: DOC_URL, schema: { a: "string" } }],
  ] as const) {
    reset(m as Partial<Mode>);
    await paid("api_key", tool, args as Record<string, unknown>);
    const n = outbound().length;
    const jev = calls.filter((c) => c.url === JEV).length;
    assert(n <= MAX_SUBREQUESTS, `${label}: ${n} outbound requests, ${jev} to Jev (max ${MAX_SUBREQUESTS})`);
    if ((m as Partial<Mode>).claude === "500") assert(modelCalls().length === 2, `${label}: the SDK retries the model call exactly once (${modelCalls().length} attempts)`);
  }
}

// ===========================================================================
console.log("AI_TOOLS_ENABLED off: hidden everywhere, uncallable by any path");
// ===========================================================================
{
  const off = makeEnv({ AI_TOOLS_ENABLED: undefined });
  const AI = ["doc_find", "doc_ask", "doc_extract"];
  const has = (s: string) => AI.some((n) => s.includes(`"${n}"`));
  reset();

  const list = await rpc(off, "tools/list", {});
  assert(!has(JSON.stringify(list)), "tools/list (core) has none");
  kv.set("expanded_families:sess1", JSON.stringify(["ai", "documents"]));
  const listExpanded = await rpc(off, "tools/list", {}, { session: "sess1" });
  assert(!has(JSON.stringify(listExpanded)), "tools/list after a session expanded the ai family has none");
  assert(!has(JSON.stringify(listTools("full"))) && !has(JSON.stringify(listTools("full", off))), "listTools('full') (well-known, pricing.json, SKILL.md) has none");

  const cat = await rpc(off, "tools/call", { name: "tool_catalog", arguments: {} });
  assert(!text(cat).includes('"ai"') && !has(text(cat)), "tool_catalog() does not list the ai family");
  const fam = await rpc(off, "tools/call", { name: "tool_catalog", arguments: { family: "ai" } });
  assert(/Unknown family/.test(text(fam)) && !has(text(fam)), "tool_catalog(family='ai') is an unknown family");
  const one = await rpc(off, "tools/call", { name: "tool_catalog", arguments: { tool: "doc_ask" } });
  assert(/Unknown tool/.test(text(one)), "tool_catalog(tool='doc_ask') is an unknown tool");

  for (const name of AI) {
    balances.set(ACCT, START);
    const direct = await rpc(off, "tools/call", { name, arguments: ASK }, { apiKey: API_KEY });
    assert(direct.result?.isError === true && /Unknown tool/.test(text(direct)) && balances.get(ACCT) === START, `tools/call ${name}: unknown tool, nothing charged`);
    const viaUse = await rpc(off, "tools/call", { name: "use_tool", arguments: { name, args: ASK } }, { apiKey: API_KEY });
    assert(viaUse.result?.isError === true && /Unknown tool/.test(text(viaUse)) && balances.get(ACCT) === START, `use_tool ${name}: unknown tool, nothing charged`);
    const pp = await rpc(off, "tools/call", { name, arguments: ASK, _meta: { "x402/prepaid-spend": await prepaidProof(name, 15_000n) } });
    assert(/Unknown tool/.test(text(pp)), `prepaid ${name}: unknown tool`);
    const door = await handleX402HttpTool(new Request(`https://mcp.toolsnap.app/x402/tools/${name}`, { method: "POST", body: JSON.stringify(ASK) }), off, ctx);
    assert(door.status === 404, `HTTP x402 door ${name}: 404 (got ${door.status})`);
    const rest = await handleRestTool(new Request(`https://mcp.toolsnap.app/v1/tools/${name}`, { method: "POST", headers: { authorization: "Bearer rest-token" }, body: JSON.stringify(ASK) }), off, ctx);
    assert(rest.status === 404, `REST ${name}: 404 (got ${rest.status})`);
    let threw = "";
    try {
      await callTool(name, ASK, off);
    } catch (e) {
      threw = e instanceof Error ? e.message : String(e);
    }
    assert(/Tool not found/.test(threw), `callTool ${name} (any other caller): Tool not found`);
  }
  assert(providerCalls().length === 0 && !calls.some((c) => c.url === DOC_URL), "no provider or document request was made while off");
  assert(!AI.some((n) => REST_ALLOWED.has(n)) && AI.every((n) => requiresPayment(n)), "none is in REST_ALLOWED; all three are paid");
}

// ===========================================================================
console.log("AI_TOOLS_ENABLED on: catalog family, not core");
// ===========================================================================
{
  const on = makeEnv();
  const list = await rpc(on, "tools/list", {});
  assert(!JSON.stringify(list).includes('"doc_ask"'), "on: still not in the core tools/list (first-connection budget)");
  const fam = JSON.parse(text(await rpc(on, "tools/call", { name: "tool_catalog", arguments: { family: "ai" } })));
  assert(fam.tools?.map((t: any) => t.name).join() === "doc_find,doc_ask,doc_extract", "on: tool_catalog(family='ai') lists the three tools");
  assert(typeof fam.data_handling === "string" && /TypeSafe/.test(fam.data_handling) && /Anthropic/.test(fam.data_handling), "on: the ai family declares data_handling (TypeSafe and Anthropic)");
  assert(fam.tools.every((t: any) => Number(t.price?.payPerCall.slice(1)) === 0.02 && Number(t.price?.prepaid.slice(1)) === 0.015 && /Privacy:/.test(t.description) && t.annotations?.title), "on: each tool has price, title and the privacy line");
}

console.log(failures === 0 ? "\nAll AI document tool tests passed." : `\n${failures} failure(s).`);
process.exit(failures === 0 ? 0 : 1);
