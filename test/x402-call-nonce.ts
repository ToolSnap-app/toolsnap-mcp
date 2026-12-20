/**
 * One x402 authorization buys one execution, and no paid result goes out
 * unpaid (security reviews 2026-12-20: PR #180 finding 2, PR #181 findings
 * 1 to 7).
 *
 * Before the fix, the nonce of a pay-per-call authorization was only written
 * (to KV) after settlement, and the pre-check only saw settled nonces: the
 * same authorization sent N times in parallel ran the tool N times and
 * settled once; three parallel deposits credited three times; a settlement
 * failure (provoked at will with a short validBefore) still handed the result
 * over.
 *
 * Everything goes through the real dispatch() gate (and use_tool and the HTTP
 * door) with real EIP-712 signatures. Only the network is simulated, as a
 * small chain: USDC authorizationState, AuthorizationUsed events, receipts,
 * relayer transactions decoded from their raw bytes, and a CDP facilitator
 * that settles on that same chain. D1 is a real in-memory SQLite with the
 * repo's migrations applied (test/_support/sqlite-d1.ts).
 *
 * Run:  npx tsx test/x402-call-nonce.ts
 */
import { webcrypto, generateKeyPairSync } from "node:crypto";
import { privateKeyToAccount, generatePrivateKey, type PrivateKeyAccount } from "viem/accounts";
import {
  getAddress,
  keccak256,
  parseTransaction,
  decodeFunctionData,
  decodeAbiParameters,
  toFunctionSelector,
  encodeEventTopics,
  type Address,
  type Hex,
} from "viem";
import { dispatch } from "../src/mcp/server.js";
import { handleX402HttpTool } from "../src/x402/http-door.js";
import { getToolPrice, USDC_ADDRESS, USDC_EIP712_NAME, USDC_EIP712_VERSION } from "../src/x402/middleware.js";
import { setChainPollDelaysForTest, AUTHORIZATION_USED_EVENT, TRANSFER_EVENT } from "../src/x402/onchain.js";
import { resetPaymentAlertThrottle } from "../src/x402/nonce-alert.js";
import { creditDepositOnce } from "../src/x402/prepaid.js";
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

setChainPollDelaysForTest([0, 5, 5]);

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
// Simulated chain
// ---------------------------------------------------------------------------
const TWA_ABI = [
  {
    name: "transferWithAuthorization",
    type: "function",
    stateMutability: "nonpayable",
    outputs: [],
    inputs: [
      { name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" },
      { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
      { name: "v", type: "uint8" }, { name: "r", type: "bytes32" }, { name: "s", type: "bytes32" },
    ],
  },
] as const;
const SEL_BALANCE = toFunctionSelector("balanceOf(address)");
const SEL_AUTH_STATE = toFunctionSelector("authorizationState(address,bytes32)");
const BLOCK = 0x100000n;

/** A mined transferWithAuthorization: who signed, where the USDC went, how much. */
type Receipt = { status: "0x1" | "0x0"; from: string; to: string; value: bigint; nonce: string };
const chain = {
  used: new Map<string, string>(), // payer:nonce -> tx hash that used it
  canceled: new Set<string>(),
  receipts: new Map<string, Receipt>(),
};
/** What the relayer's raw transaction does once broadcast. */
let relayerTx: "mine" | "revert" | "stuck" = "mine";
/** A load-balanced RPC lagging behind: this many receipt/log reads come back empty. */
let rpcLag = 0;
/** Called when the relayer starts preparing its transaction (before broadcasting). */
let onRelayerPrepare: (() => void) | null = null;
/** Called when fal.ai is hit (the tool is running, settlement not started). */
let onFal: (() => void) | null = null;
const key = (from: string, nonce: string) => `${from.toLowerCase()}:${nonce.toLowerCase()}`;
function useAuth(from: string, nonce: string, txHash: string, to: string = PAY_TO, value = 1n): boolean {
  const k = key(from, nonce);
  if (chain.used.has(k) || chain.canceled.has(k)) return false;
  chain.used.set(k, txHash);
  chain.receipts.set(txHash, { status: "0x1", from, to, value, nonce });
  return true;
}
/** The attack of finding N1: the payer spends the nonce on a transfer to itself. */
function selfTransfer(from: string, nonce: string): string {
  const hash = keccak256(("0x" + Buffer.from(`self:${nonce}`).toString("hex")) as Hex);
  useAuth(from, nonce, hash, from, 1n);
  return hash;
}

function receiptJson(hash: string, r: Receipt) {
  const base = { blockNumber: "0x" + BLOCK.toString(16), transactionHash: hash, transactionIndex: "0x0", blockHash: "0x" + "22".repeat(32), removed: false };
  const usedTopics = encodeEventTopics({ abi: [AUTHORIZATION_USED_EVENT], eventName: "AuthorizationUsed", args: { authorizer: getAddress(r.from), nonce: r.nonce as Hex } });
  const transferTopics = encodeEventTopics({ abi: [TRANSFER_EVENT], eventName: "Transfer", args: { from: getAddress(r.from), to: getAddress(r.to) } });
  return {
    transactionHash: hash, transactionIndex: "0x0", blockHash: "0x" + "22".repeat(32), blockNumber: "0x" + BLOCK.toString(16),
    from: PAY_TO, to: USDC_ADDRESS, cumulativeGasUsed: "0x1", gasUsed: "0x1", effectiveGasPrice: "0x1", contractAddress: null,
    logsBloom: "0x" + "00".repeat(256), type: "0x2", status: r.status,
    logs: r.status === "0x1"
      ? [
          { ...base, address: USDC_ADDRESS, topics: usedTopics, data: "0x", logIndex: "0x0" },
          { ...base, address: USDC_ADDRESS, topics: transferTopics, data: "0x" + r.value.toString(16).padStart(64, "0"), logIndex: "0x1" },
        ]
      : [],
  };
}

function rpcResult(method: string, params: any[]): unknown {
  switch (method) {
    case "eth_call": {
      const data = String(params[0]?.data ?? params[0]?.input ?? "");
      if (data.startsWith(SEL_BALANCE)) return "0x" + (10n ** 12n).toString(16).padStart(64, "0");
      if (data.startsWith(SEL_AUTH_STATE)) {
        const [from, nonce] = decodeAbiParameters([{ type: "address" }, { type: "bytes32" }], ("0x" + data.slice(10)) as Hex);
        const k = key(from, nonce);
        return "0x" + (chain.used.has(k) || chain.canceled.has(k) ? "1" : "0").padStart(64, "0");
      }
      throw new Error("unmocked eth_call");
    }
    case "eth_chainId": return "0x2105";
    case "eth_blockNumber": return "0x" + BLOCK.toString(16);
    case "eth_getTransactionCount": onRelayerPrepare?.(); return "0x0";
    case "eth_estimateGas": {
      const { args } = decodeFunctionData({ abi: TWA_ABI, data: params[0].data ?? params[0].input });
      const k = key(args[0], args[5]);
      if (chain.used.has(k) || chain.canceled.has(k)) throw new Error("execution reverted: FiatTokenV2: authorization is used or canceled");
      return "0x186a0";
    }
    case "eth_maxPriorityFeePerGas": return "0x1";
    case "eth_gasPrice": return "0x2";
    case "eth_getBlockByNumber": return { number: "0x" + BLOCK.toString(16), baseFeePerGas: "0x1", hash: "0x" + "11".repeat(32), timestamp: "0x1" };
    case "eth_sendRawTransaction": {
      rawTxSent++;
      const raw = params[0] as Hex;
      const hash = keccak256(raw);
      const { args } = decodeFunctionData({ abi: TWA_ABI, data: parseTransaction(raw).data! });
      const r: Receipt = { status: "0x0", from: args[0], to: args[1], value: args[2], nonce: args[5] };
      if (relayerTx === "mine") {
        if (!useAuth(args[0], args[5], hash, args[1], args[2])) chain.receipts.set(hash, r);
      } else if (relayerTx === "revert") chain.receipts.set(hash, r);
      return hash;
    }
    case "eth_getTransactionReceipt": {
      if (rpcLag > 0) { rpcLag--; return null; }
      const r = chain.receipts.get(String(params[0]));
      return r ? receiptJson(String(params[0]), r) : null;
    }
    case "eth_getLogs": {
      if (rpcLag > 0) { rpcLag--; return []; }
      const t = params[0].topics as string[];
      const out = [];
      for (const hash of chain.used.values()) {
        for (const log of receiptJson(hash, chain.receipts.get(hash)!).logs) {
          if (t.every((x, i) => x === null || String(x).toLowerCase() === String(log.topics[i]).toLowerCase())) out.push(log);
        }
      }
      return out;
    }
    default: throw new Error(`unmocked RPC ${method}`);
  }
}

// ---------------------------------------------------------------------------
// Network mock
// ---------------------------------------------------------------------------
type SettleMode = "chain" | "fail" | "pending_then_nonce_used" | "cdp_502_after_submit" | "pending_forever" | "unreachable";
let settleMode: SettleMode = "chain";
let dataFetches = 0;
let falCalls = 0;
let cdpSettleCalls = 0;
let cdpSettleOk = 0;
let rawTxSent = 0;
/** Telegram messages sent (alerts). */
const pages: string[] = [];
const unresolvedPages = () => pages.filter((t) => /depósito sin abonar|pago sin resolver/.test(t));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** Every outgoing fetch: each one is a Worker subrequest (50 per invocation on Workers Free). */
let subrequests = 0;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  subrequests++;
  const req = new Request(input as RequestInfo, init);
  const url = req.url;
  const text = req.method === "GET" ? "" : await req.text();
  const body = text && (text.startsWith("{") || text.startsWith("[")) ? JSON.parse(text) : null;

  if (url === RPC_URL) {
    const one = (m: { id: number; method: string; params: any[] }) => {
      try {
        return { jsonrpc: "2.0", id: m.id, result: rpcResult(m.method, m.params ?? []) };
      } catch (e) {
        const msg = (e as Error).message;
        // Unknown methods answer "method not found" like a real node (viem then falls back).
        return { jsonrpc: "2.0", id: m.id, error: { code: msg.startsWith("unmocked RPC") ? -32601 : 3, message: msg } };
      }
    };
    return json(Array.isArray(body) ? body.map(one) : one(body));
  }
  if (url === `${CDP}/verify`) {
    const a = body?.paymentPayload?.payload?.authorization;
    const k = key(a.from, a.nonce);
    if (chain.used.has(k) || chain.canceled.has(k)) return json({ isValid: false, invalidReason: "invalid_exact_evm_payload_authorization_nonce_used" }, 400);
    return json({ isValid: true, payer: a.from });
  }
  if (url === `${CDP}/settle`) {
    cdpSettleCalls++;
    const a = body?.paymentPayload?.payload?.authorization;
    await sleep(5);
    const cdpTx = keccak256(("0x" + Buffer.from(`cdp:${a.nonce}:${cdpSettleCalls}`).toString("hex")) as Hex);
    if (settleMode === "unreachable") throw new TypeError("fetch failed");
    if (settleMode === "fail") return json({ success: false, errorReason: "insufficient_funds", transaction: "", network: "eip155:8453" }, 400);
    if (settleMode === "pending_then_nonce_used") {
      if (!chain.used.has(key(a.from, a.nonce)) && useAuth(a.from, a.nonce, cdpTx, a.to, BigInt(a.value))) {
        return json({ success: false, errorReason: "settlement_pending", transaction: cdpTx, network: "eip155:8453" }, 500);
      }
      return json({ success: false, errorReason: "invalid_exact_evm_payload_authorization_nonce_used", transaction: "", network: "eip155:8453" }, 400);
    }
    if (settleMode === "pending_forever") {
      // Submitted, never mined within our polling: no receipt, state unused.
      return json({ success: false, errorReason: "settlement_pending", transaction: "0x" + "ee".repeat(32), network: "eip155:8453" }, 500);
    }
    if (settleMode === "cdp_502_after_submit") {
      useAuth(a.from, a.nonce, cdpTx, a.to, BigInt(a.value));
      return new Response("<html>502 Bad Gateway</html>", { status: 502 });
    }
    if (!useAuth(a.from, a.nonce, cdpTx, a.to, BigInt(a.value))) {
      return json({ success: false, errorReason: "invalid_exact_evm_payload_authorization_nonce_used", transaction: "", network: "eip155:8453" }, 400);
    }
    cdpSettleOk++;
    return json({ success: true, transaction: cdpTx, network: "eip155:8453" });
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
    onFal?.();
    await sleep(30);
    return json({ images: [{ url: FAL_IMAGE, width: 1024, height: 768, content_type: "image/png" }], seed: 1 });
  }
  if (url === FAL_IMAGE) return new Response(new Uint8Array([137, 80, 78, 71]), { headers: { "content-type": "image/png" } });
  if (url.startsWith("https://api.telegram.org/")) {
    pages.push(String(body?.text ?? ""));
    return json({ ok: true, result: { message_id: 1 } });
  }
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
function makeHarness(opts: { kvWritesFail?: boolean; kvGetThrowsFor?: string; kvGetAlwaysNull?: boolean; settler?: "cdp" | "relayer" } = {}): Harness {
  const kv = new Map<string, string>();
  const kvPuts: string[] = [];
  const d1 = makeSqliteD1();
  const env = {
    X402_PAY_TO_ADDRESS: PAY_TO,
    X402_NETWORK: "base",
    X402_PRICE_USDC: "0.02",
    X402_PREPAID_PRICE_USDC: "0.01",
    X402_MIN_DEPOSIT_USDC: "0.50",
    BASE_RPC_URL: RPC_URL,
    RELAYER_PRIVATE_KEY: generatePrivateKey(),
    ANALYTICS_HASH_SALT: "salt",
    X402_SETTLER: opts.settler === "relayer" ? undefined : "cdp",
    CDP_API_KEY_ID: "00000000-1111-2222-3333-444444444444",
    CDP_API_KEY_SECRET: CDP_SECRET,
    FAL_API_KEY: "test-fal-key",
    TELEGRAM_BOT_TOKEN: "test-token",
    TELEGRAM_CHAT_ID: "1",
    FAL_DAILY_BUDGET_USD: "5",
    R2_PUBLIC_URL: R2_PUBLIC,
    SCREENSHOTS_BUCKET: { put: async () => ({}) },
    X402_NONCES: {
      get: async (k: string) => {
        if (opts.kvGetThrowsFor && k.startsWith(opts.kvGetThrowsFor)) throw new Error("KV get() failed");
        if (opts.kvGetAlwaysNull) return null; // a colo that has not seen the write yet
        return kv.get(k) ?? null;
      },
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
const background: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => void background.push(p), passThroughOnException() {} } as unknown as ExecutionContext;
const flushBackground = async () => {
  while (background.length) await Promise.allSettled(background.splice(0));
};

function reset(mode: SettleMode = "chain") {
  settleMode = mode;
  relayerTx = "mine";
  rpcLag = 0;
  onRelayerPrepare = null;
  onFal = null;
  pages.length = 0;
  resetPaymentAlertThrottle();
  dataFetches = 0;
  falCalls = 0;
  cdpSettleCalls = 0;
  cdpSettleOk = 0;
  rawTxSent = 0;
}

async function signedPayload(value: bigint, account: PrivateKeyAccount = privateKeyToAccount(generatePrivateKey()), validFor = 300): Promise<Record<string, any>> {
  const now = Math.floor(Date.now() / 1000);
  const nonce = ("0x" + Buffer.from(webcrypto.getRandomValues(new Uint8Array(32))).toString("hex")) as Hex;
  const authorization = { from: account.address, to: getAddress(PAY_TO), value, validAfter: BigInt(now - 60), validBefore: BigInt(now + validFor), nonce };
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

/** Signatures are made before measuring (signing makes no request); see S. */
const presigned = new Map<bigint, Record<string, any>[]>();
async function presign(value: bigint, n: number) {
  presigned.set(value, [...(presigned.get(value) ?? []), ...(await Promise.all(Array.from({ length: n }, () => signedPayload(value))))]);
}
function signedPayloadSync(value: bigint): Record<string, any> {
  const p = presigned.get(value)?.shift();
  if (!p) throw new Error("presign more payloads");
  return p;
}

async function call(env: Env, name: string, args: Record<string, unknown>, payload: Record<string, unknown>, viaUseTool = false): Promise<Record<string, any>> {
  const params = viaUseTool
    ? { name: "use_tool", arguments: { name, args }, _meta: { "x402/payment": payload } }
    : { name, arguments: args, _meta: { "x402/payment": payload } };
  return (await dispatch({ jsonrpc: "2.0", id: 1, method: "tools/call", params }, env, false, ctx, "test", "", false, null, null, "127.0.0.1")) as Record<string, any>;
}
const QUERY_ARGS = { url: DATA_URL, query: "$.items[*].name" };
const queryCall = (env: Env, payload: Record<string, unknown>, url = DATA_URL) => call(env, TOOL, { ...QUERY_ARGS, url }, payload);

const text = (r: Record<string, any>) => String(r.result?.content?.map((c: { text: string }) => c.text).join("\n") ?? "");
const hasData = (r: Record<string, any>) => !r.result?.isError && /"a"/.test(text(r));
const hasImage = (r: Record<string, any>) => !r.result?.isError && text(r).includes(R2_PUBLIC);
const meta = (r: Record<string, any>) => r.result?._meta?.["x402/payment-response"];
const isPaymentRequired = (r: Record<string, any>) => r.result?.isError && r.result?.structuredContent?.x402Version === 2;

const QUERY_PRICE = getToolPrice(TOOL, {}).payPerCallMicro;
const IMAGE_ARGS = { prompt: "a lighthouse at dusk" };
const IMAGE_PRICE = getToolPrice("image_generate", {}, IMAGE_ARGS).payPerCallMicro;
const imageCall = (env: Env, payload: Record<string, unknown>) => call(env, "image_generate", IMAGE_ARGS, payload);

// ---------------------------------------------------------------------------
console.log("A. Same authorization x5 in parallel -> one execution, one settlement");
{
  reset();
  const h = makeHarness();
  const p = await signedPayload(QUERY_PRICE);
  const rs = await Promise.all(Array.from({ length: 5 }, () => queryCall(h.env, p)));
  assert(dataFetches === 1, "the tool runs once", `ran ${dataFetches} times`);
  assert(cdpSettleOk === 1, "settles once", `settled ${cdpSettleOk}`);
  assert(rs.filter(hasData).length === 1, "exactly one caller gets the result", `${rs.filter(hasData).length} results handed out`);
  assert(meta(rs.find(hasData) ?? {})?.success === true, "the result that goes out is a paid one");
  const losers = rs.filter((r) => !hasData(r));
  assert(losers.length === 4 && losers.every(isPaymentRequired), "the other four get a payment-required answer (re-sign and retry), not a result");
}

console.log("A2. Same authorization x5 in parallel through the relayer");
{
  reset();
  const h = makeHarness({ settler: "relayer" });
  const p = await signedPayload(QUERY_PRICE);
  const rs = await Promise.all(Array.from({ length: 5 }, () => queryCall(h.env, p)));
  assert(dataFetches === 1 && rawTxSent === 1, "one execution, one transaction", `ran ${dataFetches}, sent ${rawTxSent}`);
  assert(rs.filter(hasData).length === 1 && meta(rs.find(hasData)!)?.success === true && !meta(rs.find(hasData)!)?.pending, "one result, confirmed on-chain by its receipt");
}

console.log("A3. Same authorization x5 through use_tool, and x5 through the HTTP door");
{
  reset();
  const h = makeHarness();
  const p = await signedPayload(QUERY_PRICE);
  await Promise.all(Array.from({ length: 5 }, () => call(h.env, TOOL, QUERY_ARGS, p, true)));
  assert(dataFetches === 1 && cdpSettleOk === 1, "use_tool: one execution, one settlement", `ran ${dataFetches}, settled ${cdpSettleOk}`);
  reset();
  const p2 = await signedPayload(QUERY_PRICE);
  const hdr = Buffer.from(JSON.stringify(p2)).toString("base64");
  const rs = await Promise.all(
    Array.from({ length: 5 }, () =>
      handleX402HttpTool(
        new Request(`https://mcp.toolsnap.app/x402/tools/${TOOL}`, { method: "POST", headers: { "PAYMENT-SIGNATURE": hdr, "content-type": "application/json" }, body: JSON.stringify(QUERY_ARGS) }),
        h.env,
        ctx
      )
    )
  );
  const statuses = rs.map((r) => r.status).sort().join(",");
  assert(dataFetches === 1 && cdpSettleOk === 1 && statuses === "200,402,402,402,402", "HTTP door: one execution, one 200 and four 402", `ran ${dataFetches}, statuses ${statuses}`);
}

console.log("A4. Same authorization with the nonce and the payer in different case");
{
  reset();
  const h = makeHarness();
  const p = await signedPayload(QUERY_PRICE);
  const q = JSON.parse(JSON.stringify(p));
  q.payload.authorization.nonce = "0x" + q.payload.authorization.nonce.slice(2).toUpperCase();
  q.payload.authorization.from = q.payload.authorization.from.toLowerCase();
  await Promise.all([p, q, p, q].map((x) => queryCall(h.env, x)));
  assert(dataFetches === 1 && cdpSettleOk === 1, "one row, one execution", `ran ${dataFetches}`);
}

console.log("A5. Five different authorizations from one wallet in parallel");
{
  reset();
  const h = makeHarness();
  const acct = privateKeyToAccount(generatePrivateKey());
  let ps = await Promise.all(Array.from({ length: 5 }, () => signedPayload(QUERY_PRICE, acct)));
  let rs = await Promise.all(ps.map((p) => queryCall(h.env, p)));
  assert(dataFetches === 5 && cdpSettleOk === 5 && rs.every(hasData), "json_query_xl (near-zero cost): all five run and settle (no false positives)");

  reset();
  ps = await Promise.all(Array.from({ length: 5 }, () => signedPayload(IMAGE_PRICE, acct)));
  rs = await Promise.all(ps.map((p) => imageCall(h.env, p)));
  const busy = rs.filter((r) => r.result?.isError && /Payment in progress/.test(text(r)));
  assert(falCalls === 1 && cdpSettleOk === 1 && rs.filter(hasImage).length === 1, "image_generate (own cost): one fal.ai call, one settlement", `fal ${falCalls}, settled ${cdpSettleOk}`);
  assert(busy.length === 4, "the other four are told a payment is in progress, without running", `${busy.length}`);
  const again = await imageCall(h.env, ps[busy.length ? rs.indexOf(busy[0]) : 1]);
  assert(hasImage(again) && falCalls === 2, "once the first is settled, the same wallet's next call (with an unused authorization) runs");
}

console.log("B. Serial: a failing tool does not spend the authorization (relayer, KV lost)");
{
  reset();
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

console.log("C. Settlement fails and nothing landed -> result withheld, for every paid tool");
{
  reset("fail");
  const h = makeHarness();
  let r = await imageCall(h.env, await signedPayload(IMAGE_PRICE));
  assert(falCalls === 1 && r.result?.isError === true && !text(r).includes(R2_PUBLIC) && meta(r)?.result_withheld === true, "image_generate: no image URL, result_withheld", text(r).slice(0, 160));
  r = await queryCall(h.env, await signedPayload(QUERY_PRICE));
  assert(!hasData(r) && meta(r)?.success === false && meta(r)?.result_withheld === true, "json_query_xl (flat price): withheld too (was delivered before)");
}

console.log("C2. CDP says pending, its resend says nonce used (its own tx landed) -> delivered");
{
  reset("pending_then_nonce_used");
  const h = makeHarness();
  const r = await imageCall(h.env, await signedPayload(IMAGE_PRICE));
  assert(hasImage(r) && meta(r)?.success === true && !!meta(r)?.transaction, "the payer paid: image delivered, with the tx found on-chain", text(r).slice(0, 160));
}

console.log("C3. CDP 502 after submitting, relayer then reverts at estimateGas -> delivered");
{
  reset("cdp_502_after_submit");
  const h = makeHarness();
  const r = await imageCall(h.env, await signedPayload(IMAGE_PRICE));
  assert(hasImage(r) && meta(r)?.success === true, "the chain shows the authorization used: image delivered", text(r).slice(0, 160));
  assert(rawTxSent === 0, "the relayer never broadcast a second transfer");
}

console.log("C4. Payer cancels the authorization on-chain before settlement -> withheld");
{
  reset("chain");
  const h = makeHarness({ settler: "relayer" });
  const p = await signedPayload(IMAGE_PRICE);
  const a = p.payload.authorization;
  const orig = globalThis.fetch;
  // Cancel as soon as fal.ai starts (the tool is running, settlement not yet).
  globalThis.fetch = (async (i: RequestInfo | URL, init?: RequestInit) => {
    if (String(i instanceof Request ? i.url : i).startsWith("https://fal.run/")) chain.canceled.add(key(a.from, a.nonce));
    return orig(i, init);
  }) as typeof fetch;
  const r = await imageCall(h.env, p);
  globalThis.fetch = orig;
  await flushBackground();
  assert(!hasImage(r) && meta(r)?.result_withheld === true, "used-or-canceled with no AuthorizationUsed event: withheld (unresolved, not paid)", text(r).slice(0, 200));
  assert(unresolvedPages().length === 1, "and a human is paged", `${unresolvedPages().length} pages`);
}

console.log("C5. Relayer transfer reverts (payer moved its USDC) -> withheld");
{
  reset();
  relayerTx = "revert";
  const h = makeHarness({ settler: "relayer" });
  const r = await queryCall(h.env, await signedPayload(QUERY_PRICE));
  assert(!hasData(r) && meta(r)?.result_withheld === true, "reverted receipt, authorization unused: withheld");
}

console.log("C6. A transaction we know of is not mined yet -> delivered as pending (as before)");
{
  reset("pending_forever");
  const h = makeHarness();
  let r = await queryCall(h.env, await signedPayload(QUERY_PRICE));
  assert(hasData(r) && meta(r)?.success === true && meta(r)?.pending === true, "CDP pending, no receipt yet: result + pending: true");
  reset();
  relayerTx = "stuck";
  const h2 = makeHarness({ settler: "relayer" });
  r = await queryCall(h2.env, await signedPayload(QUERY_PRICE));
  assert(hasData(r) && meta(r)?.pending === true, "relayer tx not mined yet: result + pending: true");
}

console.log("F. validBefore window");
{
  reset();
  const h = makeHarness();
  let r = await queryCall(h.env, await signedPayload(QUERY_PRICE, undefined, 7));
  assert(isPaymentRequired(r) && /need at least 120s/.test(r.result.structuredContent.error) && dataFetches === 0, "now + 7 s: refused before running (no more expiring-on-purpose)");
  r = await queryCall(h.env, await signedPayload(QUERY_PRICE, undefined, 7_200));
  assert(isPaymentRequired(r) && /at most 3600s/.test(r.result.structuredContent.error) && dataFetches === 0, "now + 2 h: refused (validity capped at one hour)");
  r = await queryCall(h.env, await signedPayload(QUERY_PRICE, undefined, 299));
  assert(hasData(r), "now + 299 s (a standard x402 client a second later): accepted");
}

console.log("D. D1 unavailable, or the table missing -> nothing runs, nothing settles");
{
  reset();
  const h = makeHarness();
  h.d1.failWith = "D1_ERROR: D1 DB reached its daily read limit: SQLITE_ERROR (code 7500)";
  let r = await queryCall(h.env, await signedPayload(QUERY_PRICE));
  assert(r.result?.isError === true && dataFetches === 0 && cdpSettleCalls === 0, "D1 down: fails closed with a readable error", text(r).slice(0, 120));
  const h2 = makeHarness();
  h2.d1.sqlite.exec("DROP TABLE x402_call_nonces");
  r = await queryCall(h2.env, await signedPayload(QUERY_PRICE));
  assert(r.result?.isError === true && dataFetches === 0 && cdpSettleCalls === 0 && /nothing was charged/.test(text(r)), "migration not applied: fails closed");
}

console.log("G. first_free read failing in KV after the reservation");
{
  reset();
  const h = makeHarness({ kvGetThrowsFor: "first_free:" });
  let threw = "";
  let r: Record<string, any> = {};
  try {
    r = await queryCall(h.env, await signedPayload(QUERY_PRICE));
  } catch (e) {
    threw = (e as Error).message;
  }
  assert(!threw && hasData(r), "no 500: the read is skipped for tools without a free first call", threw);
}

console.log("H. account_deposit");
{
  reset();
  let h = makeHarness({ settler: "relayer", kvGetAlwaysNull: true }); // KV not yet visible from this colo
  const acct = privateKeyToAccount(generatePrivateKey());
  const addr = acct.address.toLowerCase();
  const p = await signedPayload(500_000n, acct);
  const rs = await Promise.all([0, 1, 2].map(() => call(h.env, "account_deposit", {}, p)));
  const bal = h.d1.sqlite.prepare("SELECT balance_micro AS b FROM balances WHERE address = ?").get(addr) as { b: number } | undefined;
  const ok = rs.filter((r) => r.result && !r.result.isError);
  const refused = rs.filter((r) => r.error?.code === 402 && /already in use/.test(r.error.message));
  assert(rawTxSent === 1 && ok.length === 1 && refused.length === 2, "same authorization x3 in parallel: one transfer, one success, two 402", `tx ${rawTxSent}`);
  assert(bal?.b === 500_000, "credited once", `balance ${bal?.b}`);
  const again = await call(h.env, "account_deposit", {}, p);
  const bal2 = h.d1.sqlite.prepare("SELECT balance_micro AS b FROM balances WHERE address = ?").get(addr) as { b: number };
  assert(again.error?.code === 402 && bal2.b === 500_000, "a later replay credits nothing");

  reset();
  relayerTx = "revert";
  h = makeHarness({ settler: "relayer" });
  const acct2 = privateKeyToAccount(generatePrivateKey());
  let r = await call(h.env, "account_deposit", {}, await signedPayload(500_000n, acct2));
  let row = h.d1.sqlite.prepare("SELECT balance_micro AS b FROM balances WHERE address = ?").get(acct2.address.toLowerCase());
  assert(r.result?.isError === true && !row && /nothing was credited/.test(text(r)), "transfer reverted: nothing credited", text(r).slice(0, 160));

  reset();
  relayerTx = "stuck";
  h = makeHarness({ settler: "relayer" });
  const acct3 = privateKeyToAccount(generatePrivateKey());
  r = await call(h.env, "account_deposit", {}, await signedPayload(500_000n, acct3));
  row = h.d1.sqlite.prepare("SELECT balance_micro AS b FROM balances WHERE address = ?").get(acct3.address.toLowerCase());
  assert(r.result?.isError === true && !row && meta(r)?.errorReason === "deposit_unconfirmed", "transfer not mined yet: nothing credited blind, flagged for a manual check", text(r).slice(0, 160));
}

console.log("N1. Same nonce spent first on a transfer to the payer itself");
{
  // Before the call: verifyPayment sees authorizationState = true and refuses.
  reset();
  let h = makeHarness({ settler: "relayer" });
  let acct = privateKeyToAccount(generatePrivateKey());
  let p = await signedPayload(100_000_000n, acct);
  selfTransfer(acct.address, p.payload.authorization.nonce);
  let r = await call(h.env, "account_deposit", {}, p);
  let row = h.d1.sqlite.prepare("SELECT balance_micro AS b FROM balances WHERE address = ?").get(acct.address.toLowerCase());
  assert(r.error?.code === 402 && /already used or canceled on-chain/.test(r.error.message) && !row && rawTxSent === 0, "deposit of 100 USDC, nonce pre-spent: refused at verification, nothing credited", JSON.stringify(r).slice(0, 200));

  reset();
  p = await signedPayload(QUERY_PRICE, acct);
  selfTransfer(acct.address, p.payload.authorization.nonce);
  r = await queryCall(h.env, p);
  assert(isPaymentRequired(r) && dataFetches === 0, "pay-per-call, nonce pre-spent: refused at verification, the tool does not run");

  // During the deposit: the payer mines its self-transfer while our relayer
  // prepares the transfer. Ours reverts; the nonce is used, with an
  // AuthorizationUsed event, but the Transfer went to the payer.
  reset();
  h = makeHarness({ settler: "relayer" });
  acct = privateKeyToAccount(generatePrivateKey());
  p = await signedPayload(100_000_000n, acct);
  onRelayerPrepare = () => { selfTransfer(acct.address, p.payload.authorization.nonce); onRelayerPrepare = null; };
  r = await call(h.env, "account_deposit", {}, p);
  await flushBackground();
  row = h.d1.sqlite.prepare("SELECT balance_micro AS b FROM balances WHERE address = ?").get(acct.address.toLowerCase());
  assert(!row && r.result?.isError === true && meta(r)?.errorReason === "deposit_not_paid", "deposit, nonce spent mid-way on a self-transfer: nothing credited", text(r).slice(0, 200));

  // During a paid call (CDP settler): the payer spends the nonce while fal.ai runs.
  reset();
  h = makeHarness();
  acct = privateKeyToAccount(generatePrivateKey());
  p = await signedPayload(IMAGE_PRICE, acct);
  onFal = () => { selfTransfer(acct.address, p.payload.authorization.nonce); onFal = null; };
  r = await imageCall(h.env, p);
  assert(falCalls === 1 && !hasImage(r) && meta(r)?.result_withheld === true, "image_generate, nonce spent mid-way on a self-transfer: image withheld", text(r).slice(0, 200));

  // Same, relayer settler.
  reset();
  h = makeHarness({ settler: "relayer" });
  acct = privateKeyToAccount(generatePrivateKey());
  p = await signedPayload(IMAGE_PRICE, acct);
  onFal = () => { selfTransfer(acct.address, p.payload.authorization.nonce); onFal = null; };
  r = await imageCall(h.env, p);
  assert(!hasImage(r) && meta(r)?.result_withheld === true && rawTxSent === 0, "same through the relayer: withheld, no transfer of ours broadcast");
}

console.log("N2. Honest deposit, our tx mined, RPC lagging on receipts and logs");
{
  reset();
  rpcLag = 1_000; // never catches up within our polling
  let h = makeHarness({ settler: "relayer" });
  let acct = privateKeyToAccount(generatePrivateKey());
  let r = await call(h.env, "account_deposit", {}, await signedPayload(500_000n, acct));
  await flushBackground();
  let row = h.d1.sqlite.prepare("SELECT balance_micro AS b FROM balances WHERE address = ?").get(acct.address.toLowerCase());
  assert(!row && meta(r)?.errorReason === "deposit_unconfirmed", "not credited blind, and not told 'not charged' either", text(r).slice(0, 200));
  assert(unresolvedPages().length === 1 && /depósito sin abonar/.test(unresolvedPages()[0]), "a human is paged with payer, amount, tx and nonce");

  reset();
  rpcLag = 2; // catches up on the second poll
  h = makeHarness({ settler: "relayer" });
  acct = privateKeyToAccount(generatePrivateKey());
  r = await call(h.env, "account_deposit", {}, await signedPayload(500_000n, acct));
  row = h.d1.sqlite.prepare("SELECT balance_micro AS b FROM balances WHERE address = ?").get(acct.address.toLowerCase()) as { b: number } | undefined;
  assert(row?.b === 500_000 && r.result && !r.result.isError, "lag that clears within the polling: credited");

  reset();
  rpcLag = 1_000;
  h = makeHarness({ settler: "relayer" });
  r = await queryCall(h.env, await signedPayload(QUERY_PRICE));
  await flushBackground();
  assert(!hasData(r) && meta(r)?.result_withheld === true && unresolvedPages().length === 1, "pay-per-call with a lagging RPC: withheld and paged (never delivered unpaid)");
}

console.log("H2. Every deposit with a transaction sent and no credit pages someone");
{
  reset();
  relayerTx = "revert";
  const h = makeHarness({ settler: "relayer" });
  await call(h.env, "account_deposit", {}, await signedPayload(500_000n));
  await flushBackground();
  assert(unresolvedPages().length === 1, "reverted transfer: paged", `${unresolvedPages().length}`);
}

console.log("H3. Deposit request cancelled mid-way: confirmation and credit keep going");
{
  reset();
  const h = makeHarness({ settler: "relayer" });
  const acct = privateKeyToAccount(generatePrivateKey());
  let registered = -1;
  onRelayerPrepare = () => { registered = background.length; onRelayerPrepare = null; };
  // The client goes away: nobody awaits the response; only ctx.waitUntil work survives.
  const response = call(h.env, "account_deposit", {}, await signedPayload(500_000n, acct));
  for (let i = 0; i < 400 && registered < 0; i++) await sleep(5);
  await flushBackground(); // what the runtime keeps alive after a cancelled request
  const row = h.d1.sqlite.prepare("SELECT balance_micro AS b FROM balances WHERE address = ?").get(acct.address.toLowerCase()) as { b: number } | undefined;
  assert(registered >= 1, "the work is handed to ctx.waitUntil before the transfer is sent", `registered=${registered}`);
  assert(row?.b === 500_000, "awaiting only the waitUntil work credits the deposit", `balance ${row?.b}`);
  await response;
}

console.log("H4. A deposit credit is unique per (payer, nonce)");
{
  const d1 = makeSqliteD1();
  const args = { payer: "0xAbC", nonce: "0x01", creditTo: "0xabc", amountMicro: 500_000n, txHash: "0xtx" };
  const first = await creditDepositOnce(d1.db, args);
  const again = await creditDepositOnce(d1.db, { ...args, payer: "0xabc", nonce: "0X01".toLowerCase() });
  const bal = d1.sqlite.prepare("SELECT balance_micro AS b FROM balances WHERE address = '0xabc'").get() as { b: number };
  const ledger = d1.sqlite.prepare("SELECT count(*) AS n FROM ledger WHERE kind = 'deposit'").get() as { n: number };
  assert(first.kind === "credited" && again.kind === "already_credited" && bal.b === 500_000 && ledger.n === 1, "second credit (a later reconciliation) rolls back: balance and ledger once");
}

console.log("S. Subrequests per invocation, worst cases, production polling (4 attempts)");
{
  await presign(IMAGE_PRICE, 4);
  await presign(500_000n, 1);
  setChainPollDelaysForTest([0, 1, 1, 1]);
  const worst: Array<[string, number]> = [];
  const measure = async (label: string, run: () => Promise<unknown>) => {
    subrequests = 0;
    await run();
    await flushBackground();
    worst.push([label, subrequests]);
  };
  reset("unreachable");
  rpcLag = 1_000;
  let h = makeHarness();
  await measure("image_generate: CDP settle down -> relayer, RPC lagging (unresolved, paged)", () => imageCall(h.env, signedPayloadSync(IMAGE_PRICE)));
  reset("unreachable");
  relayerTx = "stuck";
  h = makeHarness();
  await measure("image_generate: CDP settle down -> relayer, tx not mined (pending)", () => imageCall(h.env, signedPayloadSync(IMAGE_PRICE)));
  reset("fail");
  h = makeHarness();
  await measure("image_generate: CDP settle fails, nothing landed (withheld)", () => imageCall(h.env, signedPayloadSync(IMAGE_PRICE)));
  reset();
  rpcLag = 1_000;
  h = makeHarness({ settler: "relayer" });
  await measure("account_deposit: relayer, RPC lagging (unresolved, paged)", () => call(h.env, "account_deposit", {}, signedPayloadSync(500_000n)));
  reset();
  h = makeHarness();
  await measure("image_generate: happy path via CDP", () => imageCall(h.env, signedPayloadSync(IMAGE_PRICE)));
  for (const [label, n] of worst) console.log(`       ${String(n).padStart(2)}  ${label}`);
  const max = Math.max(...worst.map(([, n]) => n));
  assert(max <= 40, `worst case ${max} subrequests, under the 40 ceiling (Workers Free allows 50)`);
  setChainPollDelaysForTest([0, 5, 5]);
}

console.log("E. Normal paid call: storage writes per payment");
{
  reset();
  const h = makeHarness();
  let r = await queryCall(h.env, await signedPayload(QUERY_PRICE));
  assert(hasData(r) && meta(r)?.success === true, "result + settled");
  // alert:* keys are the alert throttles (first-paid-payer page), not payment state.
  const paymentPuts = h.kvPuts.filter((k) => !k.startsWith("alert:"));
  assert(paymentPuts.length === 1, "one KV write per payment (the settled nonce), same as before", `writes: ${JSON.stringify(h.kvPuts)}`);
  const writes = () => h.d1.log.filter((s) => /x402_call_nonces/.test(s) && /^\s*(INSERT|UPDATE|DELETE)/i.test(s)).length;
  assert(writes() === 1, "json_query_xl: one D1 statement on x402_call_nonces (the INSERT)", `${writes()}`);
  h.d1.log.length = 0;
  r = await imageCall(h.env, await signedPayload(IMAGE_PRICE));
  assert(hasImage(r) && writes() === 2, "image_generate (own cost): INSERT + the UPDATE that ends its in-flight block", `${writes()}`);
}

if (failures > 0) {
  console.error(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log("\nAll x402 call-nonce tests passed.");
