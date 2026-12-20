/**
 * One x402 authorization buys one execution (revisión 20-12-2026, hallazgo 2).
 *
 * Before the fix, the nonce of a pay-per-call authorization was only written
 * (to KV) after settlement, and the pre-check only saw settled nonces: the
 * same authorization sent N times in parallel ran the tool N times and
 * settled once. A settlement failure still handed the result over.
 *
 * Everything goes through the real dispatch() gate with real EIP-712
 * signatures. Only the network is simulated (global fetch: Base RPC, the CDP
 * facilitator, the data file, fal.ai) and D1 is a real in-memory SQLite with
 * the repo's migrations applied (test/_support/sqlite-d1.ts).
 *
 * The facilitator mock behaves like the chain: an EIP-3009 nonce settles once;
 * a second settle (or verify) of the same nonce is refused.
 *
 * Run:  npx tsx test/x402-call-nonce.ts
 */
import { webcrypto } from "node:crypto";
import { privateKeyToAccount, generatePrivateKey, type PrivateKeyAccount } from "viem/accounts";
import { getAddress, type Address, type Hex } from "viem";
import { generateKeyPairSync } from "node:crypto";
import { dispatch } from "../src/mcp/server.js";
import { getToolPrice, USDC_ADDRESS, USDC_EIP712_NAME, USDC_EIP712_VERSION } from "../src/x402/middleware.js";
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

// ---------------------------------------------------------------------------
// Constants and keys (generated, test-only)
// ---------------------------------------------------------------------------
const PAY_TO: Address = "0xd5F96b537A05f196091502bCde038C572f88efba";
const TOOL = "json_query_xl";
const DATA_URL = "https://example.com/data.json";
const BAD_DATA_URL = "https://example.com/broken.json";
const RPC_URL = "https://rpc.test.invalid/";
const CDP = "https://api.cdp.coinbase.com/platform/v2/x402";
const FAL_IMAGE = "https://v3.fal.media/files/test/out.png";
const R2_PUBLIC = "https://cdn.test.invalid";

const { privateKey: edPriv } = generateKeyPairSync("ed25519");
const jwk = edPriv.export({ format: "jwk" }) as { d: string; x: string };
const CDP_SECRET = Buffer.concat([Buffer.from(jwk.d, "base64url"), Buffer.from(jwk.x, "base64url")]).toString("base64");

// ---------------------------------------------------------------------------
// Network mock
// ---------------------------------------------------------------------------
type SettleMode = "chain" | "fail" | "pending_then_unreachable";
let settleMode: SettleMode = "chain";
const settledNonces = new Set<string>(); // what the chain has consumed
let dataFetches = 0;
let falCalls = 0;
let cdpSettleCalls = 0;
let cdpSettleOk = 0;
let rawTxSent = 0;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function rpcResult(method: string): unknown {
  switch (method) {
    case "eth_call": return "0x" + (10n ** 12n).toString(16).padStart(64, "0"); // balanceOf: plenty
    case "eth_chainId": return "0x2105";
    case "eth_getTransactionCount": return "0x0";
    case "eth_estimateGas": return "0x186a0";
    case "eth_maxPriorityFeePerGas": return "0x1";
    case "eth_gasPrice": return "0x2";
    case "eth_getBlockByNumber": return { number: "0x1", baseFeePerGas: "0x1", hash: "0x" + "11".repeat(32), timestamp: "0x1" };
    case "eth_sendRawTransaction": rawTxSent++; return "0x" + "cd".repeat(32);
    default: throw new Error(`unmocked RPC ${method}`);
  }
}

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const req = new Request(input as RequestInfo, init);
  const url = req.url;
  const text = req.method === "GET" ? "" : await req.text();
  const body = text ? JSON.parse(text) : null;

  if (url === RPC_URL) {
    const one = (m: { id: number; method: string }) => ({ jsonrpc: "2.0", id: m.id, result: rpcResult(m.method) });
    return json(Array.isArray(body) ? body.map(one) : one(body));
  }
  if (url === `${CDP}/verify`) {
    const nonce = String(body?.paymentPayload?.payload?.authorization?.nonce ?? "").toLowerCase();
    if (settledNonces.has(nonce)) return json({ isValid: false, invalidReason: "invalid_exact_evm_payload_authorization_nonce_used" }, 400);
    return json({ isValid: true, payer: body?.paymentPayload?.payload?.authorization?.from });
  }
  if (url === `${CDP}/settle`) {
    cdpSettleCalls++;
    const nonce = String(body?.paymentPayload?.payload?.authorization?.nonce ?? "").toLowerCase();
    await sleep(5);
    if (settleMode === "fail") return json({ success: false, errorReason: "insufficient_funds", transaction: "", network: "eip155:8453" }, 400);
    if (settleMode === "pending_then_unreachable") {
      if (cdpSettleCalls % 2 === 1) return json({ success: false, errorReason: "settlement_pending", transaction: "0x" + "bb".repeat(32), network: "eip155:8453" }, 500);
      throw new TypeError("fetch failed");
    }
    if (settledNonces.has(nonce)) {
      return json({ success: false, errorReason: "invalid_exact_evm_payload_authorization_nonce_used", transaction: "", network: "eip155:8453" }, 400);
    }
    settledNonces.add(nonce);
    cdpSettleOk++;
    return json({ success: true, transaction: "0x" + "aa".repeat(32), network: "eip155:8453" });
  }
  if (url === DATA_URL) {
    dataFetches++;
    await sleep(30); // keep every parallel call inside the tool at the same time
    return json({ items: [{ name: "a" }, { name: "b" }] });
  }
  if (url === BAD_DATA_URL) {
    dataFetches++;
    return json({ error: "boom" }, 500);
  }
  if (url.startsWith("https://fal.run/")) {
    falCalls++;
    await sleep(30);
    return json({ images: [{ url: FAL_IMAGE, width: 1024, height: 768, content_type: "image/png" }], seed: 1 });
  }
  if (url === FAL_IMAGE) return new Response(new Uint8Array([137, 80, 78, 71]), { headers: { "content-type": "image/png" } });
  throw new Error(`unmocked fetch ${url}`);
}) as typeof fetch;

// ---------------------------------------------------------------------------
// Env
// ---------------------------------------------------------------------------
interface Harness {
  env: Env;
  d1: SqliteD1;
  kv: Map<string, string>;
  kvPuts: string[];
}
function makeHarness(opts: { kvWritesFail?: boolean; settler?: "cdp" | "relayer" } = {}): Harness {
  const kv = new Map<string, string>();
  const kvPuts: string[] = [];
  const d1 = makeSqliteD1();
  const env = {
    X402_PAY_TO_ADDRESS: PAY_TO,
    X402_NETWORK: "base",
    X402_PRICE_USDC: "0.02",
    X402_PREPAID_PRICE_USDC: "0.01",
    BASE_RPC_URL: RPC_URL,
    RELAYER_PRIVATE_KEY: generatePrivateKey(),
    ANALYTICS_HASH_SALT: "salt",
    X402_SETTLER: opts.settler === "relayer" ? undefined : "cdp",
    CDP_API_KEY_ID: "00000000-1111-2222-3333-444444444444",
    CDP_API_KEY_SECRET: CDP_SECRET,
    FAL_API_KEY: "test-fal-key",
    R2_PUBLIC_URL: R2_PUBLIC,
    SCREENSHOTS_BUCKET: { put: async () => ({}) },
    X402_NONCES: {
      get: async (k: string) => kv.get(k) ?? null,
      put: async (k: string, v: string) => {
        kvPuts.push(k);
        if (opts.kvWritesFail) throw new Error("KV put() limit exceeded for the day.");
        kv.set(k, v);
      },
      delete: async (k: string) => void kv.delete(k),
      list: async () => ({ keys: [], list_complete: true, cursor: "" }),
    },
    ABUSE_RL: { limit: async () => ({ success: true }) },
    FREE_FETCH_RL: { limit: async () => ({ success: true }) },
    PREPAID_DB: d1.db,
  } as unknown as Env;
  return { env, d1, kv, kvPuts };
}
const ctx = { waitUntil: (_p: Promise<unknown>) => {}, passThroughOnException() {} } as unknown as ExecutionContext;

function resetCounters(mode: SettleMode = "chain") {
  settleMode = mode;
  dataFetches = 0;
  falCalls = 0;
  cdpSettleCalls = 0;
  cdpSettleOk = 0;
  rawTxSent = 0;
}

async function signedPayload(value: bigint, account: PrivateKeyAccount = privateKeyToAccount(generatePrivateKey())): Promise<Record<string, any>> {
  const now = Math.floor(Date.now() / 1000);
  const nonce = ("0x" + Buffer.from(webcrypto.getRandomValues(new Uint8Array(32))).toString("hex")) as Hex;
  const authorization = { from: account.address, to: getAddress(PAY_TO), value, validAfter: BigInt(now - 60), validBefore: BigInt(now + 300), nonce };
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

async function call(env: Env, name: string, args: Record<string, unknown>, payload: Record<string, unknown>): Promise<Record<string, any>> {
  return (await dispatch(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args, _meta: { "x402/payment": payload } } },
    env, false, ctx, "test", "", false, null, null, "127.0.0.1"
  )) as Record<string, any>;
}
const queryCall = (env: Env, payload: Record<string, unknown>, url = DATA_URL) =>
  call(env, TOOL, { url, query: "$.items[*].name" }, payload);

const text = (r: Record<string, any>) => String(r.result?.content?.map((c: { text: string }) => c.text).join("\n") ?? "");
const hasData = (r: Record<string, any>) => !r.result?.isError && /"a"/.test(text(r));
const meta = (r: Record<string, any>) => r.result?._meta?.["x402/payment-response"];

const QUERY_PRICE = getToolPrice(TOOL, {}).payPerCallMicro;
const IMAGE_ARGS = { prompt: "a lighthouse at dusk" };
const IMAGE_PRICE = getToolPrice("image_generate", {}, IMAGE_ARGS).payPerCallMicro;

// ---------------------------------------------------------------------------
console.log("A. Same authorization x5 in parallel -> one execution, one settlement");
{
  resetCounters();
  const h = makeHarness();
  const p = await signedPayload(QUERY_PRICE);
  const rs = await Promise.all(Array.from({ length: 5 }, () => queryCall(h.env, p)));
  const delivered = rs.filter(hasData).length;
  assert(dataFetches === 1, "the tool runs once", `ran ${dataFetches} times`);
  assert(cdpSettleOk === 1, "settles once", `settled ${cdpSettleOk}`);
  assert(delivered === 1, "exactly one caller gets the result", `${delivered} results handed out`);
  const winner = rs.find(hasData);
  assert(meta(winner ?? {})?.success === true, "the result that goes out is a paid one");
  const losers = rs.filter((r) => !hasData(r));
  assert(
    losers.length === 4 && losers.every((r) => r.result?.isError && r.result?.structuredContent?.x402Version === 2),
    "the other four get a payment-required answer (re-sign and retry), not a result"
  );
}

console.log("A2. Same authorization x5 in parallel through the relayer");
{
  resetCounters();
  const h = makeHarness({ settler: "relayer" });
  const p = await signedPayload(QUERY_PRICE);
  const rs = await Promise.all(Array.from({ length: 5 }, () => queryCall(h.env, p)));
  assert(dataFetches === 1 && rawTxSent === 1, "one execution, one transaction", `ran ${dataFetches}, sent ${rawTxSent}`);
  assert(rs.filter(hasData).length === 1, "one result handed out");
}

console.log("A3. Five different authorizations from one wallet in parallel -> all five run");
{
  resetCounters();
  const h = makeHarness();
  const acct = privateKeyToAccount(generatePrivateKey());
  const ps = await Promise.all(Array.from({ length: 5 }, () => signedPayload(QUERY_PRICE, acct)));
  const rs = await Promise.all(ps.map((p) => queryCall(h.env, p)));
  assert(dataFetches === 5 && cdpSettleOk === 5 && rs.every(hasData), "five executions, five settlements, five results (no false positives)");
}

console.log("B. Serial: a failing tool does not spend the authorization");
{
  resetCounters();
  // KV lost and the relayer settling (no facilitator re-checking the chain at
  // verify time): the D1 reservation alone must hold the line.
  const h = makeHarness({ kvWritesFail: true, settler: "relayer" });
  const p = await signedPayload(QUERY_PRICE);
  const r1 = await queryCall(h.env, p, BAD_DATA_URL);
  assert(r1.result?.isError === true && rawTxSent === 0, "tool error -> nothing settled");
  const r2 = await queryCall(h.env, p);
  assert(hasData(r2) && meta(r2)?.success === true && rawTxSent === 1, "the same authorization then pays for one good call");
  const before = dataFetches;
  const r3 = await queryCall(h.env, p);
  assert(!hasData(r3) && dataFetches === before, "a replay after settlement is refused and does not run the tool, even with the KV nonce lost", `ran ${dataFetches - before}`);
}

console.log("C. Dynamic-price tool (image_generate): settlement fails -> result withheld");
{
  resetCounters("fail");
  const h = makeHarness();
  const r = await call(h.env, "image_generate", IMAGE_ARGS, await signedPayload(IMAGE_PRICE));
  assert(falCalls === 1, "fal.ai was called once (cost incurred)");
  assert(r.result?.isError === true && !text(r).includes(R2_PUBLIC), "no image URL in the answer", text(r).slice(0, 200));
  assert(meta(r)?.success === false, "payment-response says not settled");
}

console.log("C2. Dynamic-price tool: settlement possibly in flight -> result delivered");
{
  resetCounters("pending_then_unreachable");
  const h = makeHarness();
  const r = await call(h.env, "image_generate", IMAGE_ARGS, await signedPayload(IMAGE_PRICE));
  assert(text(r).includes(R2_PUBLIC), "a tx may be on its way: the payer is not left paying for nothing", text(r).slice(0, 200));
}

console.log("C3. Flat-price tool: settlement fails -> result still delivered (unchanged)");
{
  resetCounters("fail");
  const h = makeHarness();
  const r = await queryCall(h.env, await signedPayload(QUERY_PRICE));
  assert(hasData(r) && meta(r)?.success === false, "result + success:false, as before");
}

console.log("D. D1 unavailable -> nothing runs, nothing settles");
{
  resetCounters();
  const h = makeHarness();
  h.d1.failWith = "D1_ERROR: D1 DB reached its daily read limit: SQLITE_ERROR (code 7500)";
  const r = await queryCall(h.env, await signedPayload(QUERY_PRICE));
  assert(r.result?.isError === true && dataFetches === 0 && cdpSettleCalls === 0, "fails closed with a readable error", text(r).slice(0, 200));
}

console.log("E. Normal paid call: KV writes per payment");
{
  resetCounters();
  const h = makeHarness();
  const r = await queryCall(h.env, await signedPayload(QUERY_PRICE));
  assert(hasData(r) && meta(r)?.success === true, "result + settled");
  // alert:* keys are the alert throttles (first-paid-payer page), not payment state.
  const paymentPuts = h.kvPuts.filter((k) => !k.startsWith("alert:"));
  assert(paymentPuts.length === 1, "one KV write per payment (the settled nonce), same as before", `writes: ${JSON.stringify(h.kvPuts)}`);
}

if (failures > 0) {
  console.error(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log("\nAll x402 call-nonce tests passed.");
